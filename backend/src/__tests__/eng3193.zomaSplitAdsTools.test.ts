/**
 * ENG-3193 — Zoma's catch-all Meta and Google ads tools are split so no advertised tool mixes
 * read and write actions (Claude's connector directory rejects one that does).
 *
 *  1. The external manifest advertises meta_ads_read / meta_ads_write / meta_ads_delete and
 *     google_ads_read / google_ads_write / google_ads_remove: read tools are readOnlyHint with
 *     only read actions; the delete tools are destructiveHint.
 *  2. No advertised tool's action enum mixes read and write actions.
 *  3. Split tools delegate to the same dispatcher and write guard; an out-of-scope action is
 *     refused before any account lookup, upstream call or metering.
 *  4. The legacy names still dispatch but are not listed; scopes, metering and annotations
 *     recognise the new names with the right read/write classification.
 * Provider APIs are mocked; nothing reaches Meta or Google.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn().mockResolvedValue({ success: true, budgets: [] }),
  handleCallGoogleAdsReportingApi: jest.fn().mockResolvedValue({ success: true, results: [] }),
}));
jest.mock('../mcp/googleToolkitWrites', () => ({
  executeGoogleToolkitWrite: jest.fn().mockResolvedValue({ success: true, preview: true, preview_token: 'tok' }),
}));

import * as adsCrmApis from '../emma/impl/adsCrmApis';
import { executeGoogleToolkitWrite } from '../mcp/googleToolkitWrites';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { CREATIVE_UPLOAD_ACTIONS, META_TOOLKIT_V1_ACTIONS } from '../mcp/metaToolkitManifest';
import { GUARDED_WRITE_ACTIONS, LIFECYCLE_WRITE_ACTIONS } from '../mcp/metaToolkitWriteSurface';
import { GOOGLE_DIRECT_WRITES, GOOGLE_GUARDED_WRITES, GOOGLE_READ_ACTIONS } from '../mcp/googleToolkitManifest';
import { READ_ONLY_TOOLKIT_TOOLS } from '../mcp/toolkitToolAnnotations';
import { needsDatabricksApproval } from '../mcp/zomaDatabricksApproval';
import { resolveSplitAdsToolCall, ZOMA_SPLIT_ADS_TOOLS } from '../mcp/zomaSplitAdsTools';
import { toolkitManifest } from '../routes/metaToolkit';

const FLAGS = { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_X_ADS_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' } as const;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(FLAGS)) { saved[k] = process.env[k]; process.env[k] = v; }
});
afterAll(() => {
  for (const k of Object.keys(FLAGS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
afterEach(() => jest.clearAllMocks());

type Tool = { name: string; inputSchema: { properties: Record<string, any> }; annotations: Record<string, boolean> };
const manifest = () => toolkitManifest(true) as unknown as Tool[];
const find = (name: string) => manifest().find((t) => t.name === name);

// Action vocabulary across every Zoma tool. An action matching neither list fails the AC2 test,
// so a new verb has to be classified here before it can ship.
const READ_VERB = /^(LIST|GET|SEARCH|PREVIEW|ESTIMATE)(_|$)/;
const WRITE_VERB = /^(CREATE|UPDATE|DELETE|REMOVE|ARCHIVE|COPY|UPLOAD|BULK|ADD|PAUSE|ACTIVATE|RESUME|STOP|SET|EXCLUDE)(_|$)/;
const kindOf = (action: string) => (READ_VERB.test(action) ? 'read' : WRITE_VERB.test(action) ? 'write' : 'unclassified');

/**
 * Mixed tools outside ENG-3193's scope (Meta and Google only). Each still needs its own split
 * before the Claude directory accepts Zoma. Listed so the test fails if one more appears, and
 * shrinks as they are split; never add Meta or Google ads tools here.
 */
const KNOWN_MIXED_OUT_OF_SCOPE: string[] = [];

describe('ENG-3193 AC1: the external manifest advertises split read / write / delete ads tools', () => {
  it.each([
    ['meta_ads_read', 'meta_ads_write', 'meta_ads_delete'],
    ['google_ads_read', 'google_ads_write', 'google_ads_remove'],
  ])('%s / %s / %s', (readName, writeName, deleteName) => {
    const [read, write, del] = [find(readName)!, find(writeName)!, find(deleteName)!];
    expect(read && write && del).toBeTruthy();

    expect(read.annotations.readOnlyHint).toBe(true);
    expect(read.annotations.destructiveHint).toBe(false);
    expect(read.inputSchema.properties.action.enum.every((a: string) => kindOf(a) === 'read')).toBe(true);
    for (const p of ['confirm', 'preview_token', 'confirm_recent_spend']) expect(read.inputSchema.properties[p]).toBeUndefined();

    expect(write.annotations.readOnlyHint).toBe(false);
    expect(write.inputSchema.properties.action.enum.every((a: string) => kindOf(a) === 'write')).toBe(true);
    expect(write.inputSchema.properties.preview_token).toBeDefined();

    expect(del.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(del.inputSchema.properties.action.enum.every((a: string) => /^(ARCHIVE|DELETE|REMOVE)$/.test(a))).toBe(true);
    expect(del.inputSchema.properties.preview_token).toBeDefined();
  });

  it('the Meta delete tool takes ARCHIVE and DELETE of campaigns, ad sets and ads; the Google remove tool takes CAMPAIGN and KEYWORD REMOVE', () => {
    expect(find('meta_ads_delete')!.inputSchema.properties.action.enum).toEqual(['ARCHIVE', 'DELETE']);
    expect(find('meta_ads_delete')!.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'AD_SET', 'AD']);
    expect(find('meta_ads_delete')!.inputSchema.properties.confirm_recent_spend).toBeDefined();
    expect(find('meta_ads_write')!.inputSchema.properties.confirm_recent_spend).toBeUndefined();
    expect(find('google_ads_remove')!.inputSchema.properties.action.enum).toEqual(['REMOVE']);
    expect(find('google_ads_remove')!.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'KEYWORD']); // ENG-3184
  });

  it('together the split tools advertise exactly the surface the legacy tools did (no action gained or lost)', () => {
    const union = (legacy: string) => ZOMA_SPLIT_ADS_TOOLS.filter((t) => t.legacy === legacy).flatMap((t) => [...t.actions]).sort();
    expect(union('call_meta_marketing_api')).toEqual(
      [...META_TOOLKIT_V1_ACTIONS, ...GUARDED_WRITE_ACTIONS, ...LIFECYCLE_WRITE_ACTIONS, ...CREATIVE_UPLOAD_ACTIONS].sort(),
    );
    const googleActions = new Set([GOOGLE_READ_ACTIONS, GOOGLE_GUARDED_WRITES, GOOGLE_DIRECT_WRITES].flatMap((t) => Object.values(t).flat()));
    expect(union('call_google_ads_api')).toEqual([...googleActions].sort());
  });
});

describe('ENG-3193 AC2: no advertised Zoma tool mixes read and write actions', () => {
  it('every action enum in the external manifest is all-read or all-write', () => {
    const mixed: string[] = [];
    for (const tool of manifest()) {
      const actions: unknown = tool.inputSchema?.properties?.action?.enum;
      if (!Array.isArray(actions)) continue;
      const kinds = new Set(actions.map((a: string) => kindOf(a)));
      expect([tool.name, kinds.has('unclassified')]).toEqual([tool.name, false]);
      if (kinds.size > 1) mixed.push(tool.name);
    }
    expect(mixed.sort()).toEqual([...KNOWN_MIXED_OUT_OF_SCOPE].sort());
  });

  it('a mixed tool is never labelled read-only', () => {
    for (const name of KNOWN_MIXED_OUT_OF_SCOPE) expect(find(name)?.annotations.readOnlyHint).toBe(false);
  });
});

describe('ENG-3193 AC4: legacy names are not listed', () => {
  it('call_meta_marketing_api and call_google_ads_api are absent from the external manifest', () => {
    const names = manifest().map((t) => t.name);
    expect(names).not.toContain('call_meta_marketing_api');
    expect(names).not.toContain('call_google_ads_api');
  });

  it('only the read halves are classified read-only; a Databricks write that can raise spend needs approval', () => {
    expect(READ_ONLY_TOOLKIT_TOOLS.has('meta_ads_read')).toBe(true);
    expect(READ_ONLY_TOOLKIT_TOOLS.has('google_ads_read')).toBe(true);
    for (const n of ['meta_ads_write', 'meta_ads_delete', 'google_ads_write', 'google_ads_remove']) {
      expect(READ_ONLY_TOOLKIT_TOOLS.has(n)).toBe(false);
    }
    expect(needsDatabricksApproval('meta_ads_write', { action: 'UPDATE', params: { status: 'ACTIVE' } })).toBe(true);
    expect(needsDatabricksApproval('google_ads_write', { action: 'UPDATE', status: 'ENABLED' })).toBe(true);
    expect(needsDatabricksApproval('meta_ads_delete', { action: 'DELETE' })).toBe(false);
    expect(needsDatabricksApproval('google_ads_remove', { action: 'REMOVE' })).toBe(true); // ENG-3969: it can be a negative keyword
  });
});

// ── Gateway: delegation, refusal, scopes, metering ──────────────────────────────────────────

const CID = '1234567890';
const metaAccount = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'tok', granted_scopes: ['ads_management'] } };
const googleAccount = {
  platform: 'google_ads', account_id: CID,
  config: { account_type: 'google_ads', customer_id: CID, login_customer_id: '999', currency: 'USD', access_token: 't', refresh_token: 'r' },
};

function makeDeps(scopes?: string[]) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', ...(scopes ? { scopes } : {}) }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue([metaAccount, googleAccount]),
    execute: jest.fn().mockResolvedValue({ success: true, rows: [] }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
    now: () => Date.parse('2026-11-28T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    executeWrite: jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: '9' }),
    executeLifecycle: jest.fn().mockResolvedValue({ success: true, preview: true, preview_token: 'tok' }),
    executeCreative: jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', image_hash: 'h' }),
  };
  return { raw, deps: raw as unknown as MetaToolkitGatewayDeps };
}
const call = (deps: MetaToolkitGatewayDeps, toolName: string, args: any) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_fixture', toolName, args }, deps);

describe('ENG-3193 AC3: split tools delegate to the existing dispatcher and guards', () => {
  it('meta_ads_read runs the shared read dispatcher as call_meta_marketing_api, on the resolved account, metered as meta_ads_read', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' });
    expect(raw.execute).toHaveBeenCalledWith('call_meta_marketing_api', expect.objectContaining({ action: 'LIST', account_id: '111' }), expect.anything());
    expect(raw.executeWrite).not.toHaveBeenCalled();
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'meta_ads_read', platform: 'meta' }));
  });

  it('meta_ads_write CREATE goes through the guarded preview → confirm writer; the executed write is metered as meta_ads_write', async () => {
    const { raw, deps } = makeDeps();
    const args = { entity_type: 'CAMPAIGN', action: 'CREATE', params: { name: 'x' }, confirm: true, preview_token: 'tok' };
    await call(deps, 'meta_ads_write', args);
    expect(raw.executeWrite).toHaveBeenCalledWith('u1', expect.objectContaining({ entity_type: 'CAMPAIGN', action: 'CREATE', confirm: true, preview_token: 'tok' }));
    expect(raw.execute).not.toHaveBeenCalled();
    expect(raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'meta_ads_write', entityType: 'CAMPAIGN', action: 'CREATE', verification: 'CONFIRMED' }));
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'meta_ads_write' }));
  });

  it('meta_ads_write creative upload goes through the creative path', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'meta_ads_write', { entity_type: 'AD_CREATIVE', action: 'UPLOAD_IMAGE', params: { image_url: 'https://x/y.png' } });
    expect(raw.executeCreative).toHaveBeenCalledTimes(1);
  });

  it('meta_ads_delete DELETE goes through the guarded lifecycle path (preview first)', async () => {
    const { raw, deps } = makeDeps();
    const result = await call(deps, 'meta_ads_delete', { entity_type: 'AD', action: 'DELETE', ad_id: '5' });
    expect(raw.executeLifecycle).toHaveBeenCalledWith('u1', expect.objectContaining({ entity_type: 'AD', action: 'DELETE' }));
    expect(result).toMatchObject({ preview_token: 'tok' });
    expect(raw.recordWrite).not.toHaveBeenCalled(); // a preview reached nothing
  });

  it.each([
    ['meta_ads_read', { entity_type: 'CAMPAIGN', action: 'CREATE' }, /CREATE is done with meta_ads_write/],
    ['meta_ads_read', { entity_type: 'AD', action: 'DELETE' }, /DELETE is done with meta_ads_delete/],
    ['meta_ads_write', { entity_type: 'AD', action: 'ARCHIVE' }, /ARCHIVE is done with meta_ads_delete/],
    ['meta_ads_delete', { entity_type: 'AD', action: 'UPDATE' }, /UPDATE is done with meta_ads_write/],
    ['meta_ads_write', { entity_type: 'AD', action: 'LIST' }, /LIST is done with meta_ads_read/],
    ['meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST', confirm: true }, /read-only/],
    ['meta_ads_read', {}, /must be one of/],
    ['google_ads_read', { entity_type: 'KEYWORD', action: 'REMOVE' }, /REMOVE is done with google_ads_remove/],
    ['google_ads_read', { entity_type: 'BUDGET', action: 'CREATE' }, /CREATE is done with google_ads_write/],
    ['google_ads_write', { entity_type: 'KEYWORD', action: 'REMOVE' }, /REMOVE is done with google_ads_remove/],
    ['google_ads_remove', { entity_type: 'KEYWORD', action: 'ADD' }, /ADD is done with google_ads_write/],
  ])('%s refuses %o before any account lookup, upstream call or metering', async (tool, args, message) => {
    const { raw, deps } = makeDeps();
    await expect(call(deps, tool, args)).rejects.toThrow(message);
    await expect(call(deps, tool, args)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(raw.listAccounts).not.toHaveBeenCalled();
    for (const upstream of [raw.execute, raw.executeWrite, raw.executeLifecycle, raw.executeCreative, raw.recordUsage, raw.recordWrite]) {
      expect(upstream).not.toHaveBeenCalled();
    }
    expect(adsCrmApis.handleCallGoogleAdsApi).not.toHaveBeenCalled();
    expect(executeGoogleToolkitWrite).not.toHaveBeenCalled();
  });

  it('google_ads_read runs the shared Google read handler, metered as google_ads_read with platform google_ads', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'google_ads_read', { entity_type: 'BUDGET', action: 'LIST' });
    expect(adsCrmApis.handleCallGoogleAdsApi).toHaveBeenCalledWith('u1', expect.objectContaining({ customer_id: CID, entity_type: 'BUDGET', action: 'LIST' }), expect.anything());
    expect(executeGoogleToolkitWrite).not.toHaveBeenCalled();
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'google_ads_read', platform: 'google_ads' }));
  });

  it.each([
    ['google_ads_write', { entity_type: 'BUDGET', action: 'CREATE', name: 'Daily', amount: 20 }],
    ['google_ads_write', { entity_type: 'ASSET', action: 'UPLOAD', asset_type: 'TEXT', data: 'hi', name: 'n' }],
    ['google_ads_remove', { entity_type: 'KEYWORD', action: 'REMOVE', criterion_resource_name: `customers/${CID}/adGroupCriteria/1~2` }],
  ])('%s %o goes through the Google write guard on the resolved customer', async (tool, args) => {
    const { raw, deps } = makeDeps();
    const result = await call(deps, tool, args);
    expect(executeGoogleToolkitWrite).toHaveBeenCalledWith('u1', expect.objectContaining({ ...args, customer_id: CID }), 'USD');
    expect(adsCrmApis.handleCallGoogleAdsApi).not.toHaveBeenCalled();
    expect(result).toMatchObject({ preview_token: 'tok' });
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: tool, platform: 'google_ads' }));
  });
});

describe('ENG-3193 AC4: aw_ key scopes classify the split tools by their side', () => {
  it('a read-only key reads with meta_ads_read and google_ads_read', async () => {
    const { raw, deps } = makeDeps(['tools:read']);
    await call(deps, 'meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' });
    await call(deps, 'google_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' });
    expect(raw.execute).toHaveBeenCalledTimes(1);
    expect(adsCrmApis.handleCallGoogleAdsApi).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['meta_ads_write', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: '1', params: { status: 'PAUSED' } }],
    ['meta_ads_delete', { entity_type: 'CAMPAIGN', action: 'ARCHIVE', campaign_id: '1' }],
    ['google_ads_write', { entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'PAUSED' }],
    ['google_ads_remove', { entity_type: 'KEYWORD', action: 'REMOVE' }],
  ])('a read-only key is denied %s (403 naming the tool and tools:execute), nothing runs', async (tool, args) => {
    const { raw, deps } = makeDeps(['tools:read']);
    await expect(call(deps, tool, args)).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(new RegExp(`tools:execute.*${tool}`)),
    });
    for (const upstream of [raw.executeWrite, raw.executeLifecycle, raw.recordUsage]) expect(upstream).not.toHaveBeenCalled();
    expect(executeGoogleToolkitWrite).not.toHaveBeenCalled();
  });
});

describe('ENG-3193 AC4: legacy names still dispatch for existing clients', () => {
  it('call_meta_marketing_api reads and writes route exactly as before', async () => {
    const { raw, deps } = makeDeps();
    await call(deps, 'call_meta_marketing_api', { entity_type: 'CAMPAIGN', action: 'LIST' });
    expect(raw.execute).toHaveBeenCalledWith('call_meta_marketing_api', expect.objectContaining({ account_id: '111' }), expect.anything());
    await call(deps, 'call_meta_marketing_api', { entity_type: 'CAMPAIGN', action: 'CREATE', params: { name: 'x' } });
    expect(raw.executeWrite).toHaveBeenCalledTimes(1);
    await call(deps, 'call_meta_marketing_api', { entity_type: 'AD', action: 'ARCHIVE', ad_id: '5' });
    expect(raw.executeLifecycle).toHaveBeenCalledTimes(1);
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'call_meta_marketing_api' }));
  });

  it('call_google_ads_api reads and writes route exactly as before', async () => {
    const { deps } = makeDeps();
    await call(deps, 'call_google_ads_api', { entity_type: 'BUDGET', action: 'LIST' });
    expect(adsCrmApis.handleCallGoogleAdsApi).toHaveBeenCalledTimes(1);
    await call(deps, 'call_google_ads_api', { entity_type: 'KEYWORD', action: 'REMOVE', criterion_resource_name: 'x' });
    expect(executeGoogleToolkitWrite).toHaveBeenCalledTimes(1);
  });

  it('resolveSplitAdsToolCall leaves every other name alone', () => {
    for (const n of ['call_meta_marketing_api', 'call_google_ads_api', 'x_ads_read', 'zoma_custom_audiences']) {
      expect(resolveSplitAdsToolCall(n, { action: 'DELETE' })).toBeNull();
    }
  });
});
