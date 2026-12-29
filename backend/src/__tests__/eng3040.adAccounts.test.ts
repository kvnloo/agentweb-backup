import { zomaNextStep } from '../mcp/zomaNextStep';
/**
 * ENG-3040 acceptance contract (ads_get_ad_accounts half):
 *  - Meta's tool returns name, status, currency and timezone; zoma_status has no status or
 *    timezone, so this is a read tool, not a mapping.
 *  - Lists only accounts connected to this user or shared with their org (the gateway's own
 *    account list), usable connections only, with one read of each account's own node.
 *  - tools:read on aw_ keys (a key without it gets 403 before any read), no arguments,
 *    metered once per call that read Meta (an empty list is free), advertised read-only, matrix row covered.
 *  - ads_get_field_context is NOT resolved here: it stays a gap owned by ENG-3040.
 */
jest.mock('../services/agentModeService', () => ({
  agentModeService: {
    listMetaAdsCampaignsNew: jest.fn(),
    getMetaAdsMetrics: jest.fn(),
    callMetaAdsInsightsApiWrapper: jest.fn(),
    callMetaMarketingApi: jest.fn(),
    launchTargetedAudienceCampaign: jest.fn(),
    launchRetargetingCampaign: jest.fn(),
    readToolkitMetaPagesGraph: jest.fn(),
  },
}));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));

import { agentModeService } from '../services/agentModeService';
import {
  AD_ACCOUNT_LIST_FIELDS, AD_ACCOUNTS_TOOL_DEFINITION, MAX_AD_ACCOUNTS, runMetaAdAccountsTool,
} from '../mcp/metaToolkitAdAccounts';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { isBillableResult } from '../mcp/zomaBilling';
import { getMetaToolkitManifest, assertMetaToolkitV1Call } from '../mcp/metaToolkitManifest';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';
import { toolkitMetaFetch } from '../utils/metaToolkitBackoff';
import { READ_ONLY_TOOLKIT_TOOLS } from '../mcp/toolkitToolAnnotations';
import { ZOMA_USE_WHEN } from '../mcp/zomaUseWhen';
import { ZOMA_META_PARITY_MATRIX, summarizeParity } from '../mcp/zomaMetaParityMatrix';

const NOW = Date.parse('2026-11-15T00:00:00Z');
const GRAPH = { name: 'Acme US', account_status: 1, currency: 'USD', timezone_name: 'America/Los_Angeles' };

function metaAccount(adAccountId: string, extra: Record<string, unknown> = {}, name = 'stored name') {
  return {
    platform: 'meta', account_id: adAccountId, account_name: name,
    config: { account_type: 'ad_account', ad_account_id: adAccountId, access_token: 'SECRET_TOKEN', currency: 'EUR', token_expires_at: NOW + 86_400_000, ...extra },
    created_at: '', updated_at: '',
  } as any;
}

function makeDeps(overrides: Partial<MetaToolkitGatewayDeps> = {}): MetaToolkitGatewayDeps {
  return {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'key-1' }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue([metaAccount('111'), metaAccount('222')]),
    execute: jest.fn() as any,
    recordUsage: jest.fn().mockResolvedValue(true) as any,
    now: () => NOW,
    ...overrides,
  };
}

const call = (deps: MetaToolkitGatewayDeps, args: any = {}) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName: 'ads_get_ad_accounts', args }, deps);

const readGraph = agentModeService.readToolkitMetaPagesGraph as jest.Mock;

describe('ENG-3040 ads_get_ad_accounts', () => {
  beforeEach(() => { readGraph.mockReset(); });

  describe('handler', () => {
    it('reads each connected account own node once and returns name, status, currency, timezone', async () => {
      const readAccount = jest.fn().mockResolvedValue(GRAPH);
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '111' }], {}, { readAccount });
      expect(readAccount).toHaveBeenCalledTimes(1);
      expect(readAccount).toHaveBeenCalledWith('u', '111', AD_ACCOUNT_LIST_FIELDS);
      expect(AD_ACCOUNT_LIST_FIELDS.split(',')).toEqual(expect.arrayContaining(['name', 'account_status', 'currency', 'timezone_name']));
      expect(out).toEqual({
        accounts: [{ account_id: '111', name: 'Acme US', status: 'ACTIVE', currency: 'USD', timezone: 'America/Los_Angeles' }],
        count: 1,
      });
    });

    it('labels a disabled account and an unmapped status code', async () => {
      const readAccount = jest.fn()
        .mockResolvedValueOnce({ ...GRAPH, account_status: 2 })
        .mockResolvedValueOnce({ ...GRAPH, account_status: 999 });
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1' }, { accountId: '2' }], {}, { readAccount });
      expect(out.accounts.map((a: any) => a.status)).toEqual(['DISABLED', 'UNKNOWN_999']);
    });

    it('still lists a connection Meta refused to read, from what Zoma stored, and does not hide the others', async () => {
      const readAccount = jest.fn().mockImplementation(async (_u: string, id: string) => {
        if (id === '2') throw Object.assign(new Error('x'), { metaError: { message: 'Permissions error' } });
        return GRAPH;
      });
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1' }, { accountId: '2', name: 'Stored', currency: 'EUR' }], {}, { readAccount });
      expect(out.accounts[0].status).toBe('ACTIVE');
      expect(out.accounts[1]).toEqual({ account_id: '2', name: 'Stored', status: 'UNREADABLE', currency: 'EUR', read_error: 'Permissions error' });
    });

    it.each([[''], ['  '], [true], [false], [[]], [{}], ['abc'], [NaN]])('a status of %p is UNREADABLE, not a status code', async (bad) => {
      const readAccount = jest.fn().mockResolvedValueOnce(GRAPH).mockResolvedValueOnce({ ...GRAPH, account_status: bad });
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1' }, { accountId: '2' }], {}, { readAccount });
      expect(out.accounts.map((x: any) => x.status)).toEqual(['ACTIVE', 'UNREADABLE']);
    });

    it('every reply a blank status: unbilled failure that still lists the rows', async () => {
      const readAccount = jest.fn().mockResolvedValue({ ...GRAPH, account_status: '' });
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1' }, { accountId: '2' }], {}, { readAccount });
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/Could not read from Meta/);
      expect(out.accounts.map((x: any) => x.status)).toEqual(['UNREADABLE', 'UNREADABLE']);
      expect(isBillableResult(out)).toBe(false);
    });

    it('a numeric status sent as text still lists', async () => {
      const readAccount = jest.fn().mockResolvedValueOnce({ ...GRAPH, account_status: '2' }).mockResolvedValueOnce({ ...GRAPH, account_status: '999' });
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1' }, { accountId: '2' }], {}, { readAccount });
      expect(out.accounts.map((x: any) => x.status)).toEqual(['DISABLED', 'UNKNOWN_999']);
    });

    it('a single connected account Meta refused still lists, unbilled', async () => {
      const readAccount = jest.fn().mockRejectedValue(new Error('Meta request failed.'));
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1', name: 'Mine' }], {}, { readAccount });
      expect(out).toMatchObject({ success: false, count: 1, accounts: [{ account_id: '1', name: 'Mine', status: 'UNREADABLE' }] });
      expect(isBillableResult(out)).toBe(false);
    });

    it('returns an empty list and no Graph read when nothing is connected', async () => {
      const readAccount = jest.fn();
      const out: any = await runMetaAdAccountsTool('u', [], {}, { readAccount });
      expect(out).toMatchObject({ accounts: [], count: 0 });
      // Opslane run 3218 P2: the empty reply must not get the generic zoma_ads_report follow-up.
      expect(zomaNextStep('ads_get_ad_accounts', {}, out)).toBeNull();
      expect(String((out as any).next_step)).toContain('zoma_status');
      expect(out.note).toContain('zoma_status');
      expect(readAccount).not.toHaveBeenCalled();
    });

    it('takes no arguments: an account_id (or anything else) is refused before any read', async () => {
      const readAccount = jest.fn();
      await expect(runMetaAdAccountsTool('u', [{ accountId: '1' }], { account_id: '999' }, { readAccount })).rejects.toThrow(/takes no arguments/);
      expect(readAccount).not.toHaveBeenCalled();
    });

    it('reads a duplicate connection once, skips a non-numeric id, and caps the number of reads', async () => {
      const readAccount = jest.fn().mockResolvedValue(GRAPH);
      const many = Array.from({ length: MAX_AD_ACCOUNTS + 3 }, (_, i) => ({ accountId: String(1000 + i) }));
      const out: any = await runMetaAdAccountsTool('u', [{ accountId: '1000' }, { accountId: 'me' }, ...many], {}, { readAccount });
      expect(readAccount).toHaveBeenCalledTimes(MAX_AD_ACCOUNTS);
      expect(out.count).toBe(MAX_AD_ACCOUNTS);
      expect(out.truncated).toBe(true);
    });

    it('says the list was cut short even when every account that was read failed', async () => {
      const readAccount = jest.fn().mockRejectedValue(new Error('Permissions error'));
      const many = Array.from({ length: MAX_AD_ACCOUNTS + 1 }, (_, i) => ({ accountId: String(1000 + i) }));
      const out: any = await runMetaAdAccountsTool('u', many, {}, { readAccount });
      expect(out).toMatchObject({ success: false, count: MAX_AD_ACCOUNTS, truncated: true });
      expect(out.note).toContain(`first ${MAX_AD_ACCOUNTS} of ${MAX_AD_ACCOUNTS + 1}`);
      expect(out.error).toContain('Permissions error');
    });
  });

  describe('through the toolkit gateway', () => {
    // Each listed connection is read with its own token (like zoma_ads_report), straight from Graph.
    let fetchSpy: jest.SpyInstance;
    const graphReads = () => fetchSpy.mock.calls.map((c) => new URL(String(c[0])));
    beforeEach(() => {
      fetchSpy = jest.spyOn(global, 'fetch' as any).mockImplementation(async () => ({ ok: true, status: 200, json: async () => GRAPH }) as any);
    });
    afterEach(() => fetchSpy.mockRestore());

    it('lists both connected accounts when several are connected, and meters once', async () => {
      const deps = makeDeps();
      const out: any = await call(deps);
      expect(out.accounts.map((a: any) => a.account_id)).toEqual(['111', '222']);
      expect(graphReads().map((u) => u.pathname.split('/').pop())).toEqual(['act_111', 'act_222']);
      expect(graphReads()[0].searchParams.get('fields')).toBe(AD_ACCOUNT_LIST_FIELDS);
      expect(readGraph).not.toHaveBeenCalled();
      expect(deps.recordUsage).toHaveBeenCalledTimes(1);
      expect((deps.recordUsage as jest.Mock).mock.calls[0][0]).toMatchObject({ toolName: 'ads_get_ad_accounts', platform: 'meta', userId: 'user-1' });
      expect(deps.execute).not.toHaveBeenCalled();
      expect(JSON.stringify(out)).not.toContain('SECRET_TOKEN');
    });

    it('a 200 with malformed JSON is UNREADABLE for that account, not an account with an unknown status', async () => {
      fetchSpy.mockImplementation(async (url: any) => (String(url).includes('act_222')
        ? { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }
        : { ok: true, status: 200, json: async () => GRAPH }) as any);
      const out: any = await call(makeDeps());
      expect(out.accounts[0]).toMatchObject({ account_id: '111', status: 'ACTIVE' });
      expect(out.accounts[1]).toMatchObject({ account_id: '222', status: 'UNREADABLE', read_error: 'Meta returned an unreadable response' });
    });

    it('a 200 whose JSON is not an object (null) is UNREADABLE too', async () => {
      fetchSpy.mockImplementation(async (url: any) => ({ ok: true, status: 200, json: async () => (String(url).includes('act_222') ? null : GRAPH) }) as any);
      const out: any = await call(makeDeps());
      expect(out.accounts.map((a: any) => a.status)).toEqual(['ACTIVE', 'UNREADABLE']);
    });

    it('every read a malformed 200: listed as an in-band failure and not metered as a success', async () => {
      fetchSpy.mockImplementation(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }) as any);
      const deps = makeDeps();
      const out: any = await call(deps);
      expect(out).toMatchObject({ success: false, count: 2 });
      expect(out.accounts.every((x: any) => x.status === 'UNREADABLE')).toBe(true);
      expect(deps.recordUsage).not.toHaveBeenCalled();
    });

    it('an error status with no JSON body still reports the HTTP status', async () => {
      fetchSpy.mockImplementation(async (url: any) => (String(url).includes('act_222')
        ? { ok: false, status: 502, json: async () => { throw new SyntaxError('bad'); } }
        : { ok: true, status: 200, json: async () => GRAPH }) as any);
      const out: any = await call(makeDeps());
      expect(out.accounts[1]).toMatchObject({ status: 'UNREADABLE', read_error: 'HTTP 502' });
    });

    it('an access token in the Meta error text of one unreadable account is not returned', async () => {
      const token = 'EAASECRETabcdefghijklmnop22';
      fetchSpy.mockImplementation(async (url: any) => (String(url).includes('act_222')
        ? { ok: false, status: 400, json: async () => ({ error: { code: 190, message: `Malformed access token ${token}` } }) }
        : { ok: true, status: 200, json: async () => GRAPH }) as any);
      const out: any = await call(makeDeps());
      expect(out.accounts.map((a: any) => a.status)).toEqual(['ACTIVE', 'UNREADABLE']);
      expect(out.accounts[1].read_error).toBe('Malformed access token [redacted]');
      expect(JSON.stringify(out)).not.toContain(token);
    });

    it('a rate limit the runner swallowed on one account returns the rate-limit result and is not charged', async () => {
      // Graph answers 429 on every read; the runner catches the per-account throw and returns normally.
      fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: { code: 17, message: 'limit' } }), { status: 429 }));
      const recordFailure = jest.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        sleep: jest.fn().mockResolvedValue(undefined),
        recordFailure: recordFailure as any,
        runAdAccountsTool: (async () => {
          await toolkitMetaFetch('https://graph.facebook.com/v25.0/act_222?fields=name').catch(() => undefined);
          return { accounts: [{ account_id: '111', status: 'ACTIVE' }, { account_id: '222', status: 'UNREADABLE' }], count: 2 };
        }) as any,
      });
      const out: any = await call(deps);
      expect(out).toMatchObject({ success: false, rate_limited: true });
      expect(out.accounts).toBeUndefined();
      expect(deps.recordUsage).not.toHaveBeenCalled();
      await new Promise((r) => setImmediate(r));
      expect(recordFailure).toHaveBeenCalledTimes(1);
      expect(recordFailure.mock.calls[0][0]).toMatchObject({ toolName: 'ads_get_ad_accounts', platform: 'meta' });
    });

    it('a Meta 429 on one account through the real runner returns the rate-limit result, retried once, not charged', async () => {
      fetchSpy.mockImplementation(async (url: any) => (String(url).includes('act_222')
        ? new Response(JSON.stringify({ error: { code: 17, message: 'limit' } }), { status: 429 })
        : new Response(JSON.stringify(GRAPH), { status: 200 })));
      const sleep = jest.fn().mockResolvedValue(undefined);
      const deps = makeDeps({ sleep, recordFailure: jest.fn().mockResolvedValue(undefined) as any });
      const out: any = await call(deps);
      expect(out).toMatchObject({ success: false, rate_limited: true });
      expect(out.accounts).toBeUndefined();
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(graphReads().filter((u) => u.pathname.endsWith('act_222'))).toHaveLength(2);
      expect(deps.recordUsage).not.toHaveBeenCalled();
    });

    it('a Meta 429 that clears on the one retry lists the account normally and meters once', async () => {
      let hits = 0;
      fetchSpy.mockImplementation(async (url: any) => (String(url).includes('act_222') && hits++ === 0
        ? new Response(JSON.stringify({ error: { code: 17, message: 'limit' } }), { status: 429 })
        : new Response(JSON.stringify(GRAPH), { status: 200 })));
      const deps = makeDeps({ sleep: jest.fn().mockResolvedValue(undefined) });
      const out: any = await call(deps);
      expect(out.accounts.map((a: any) => a.status)).toEqual(['ACTIVE', 'ACTIVE']);
      expect(deps.recordUsage).toHaveBeenCalledTimes(1);
    });

    it('a 200 object with no account status ({}) is UNREADABLE, not UNKNOWN_undefined', async () => {
      fetchSpy.mockImplementation(async (url: any) => ({ ok: true, status: 200, json: async () => (String(url).includes('act_222') ? {} : GRAPH) }) as any);
      const out: any = await call(makeDeps());
      expect(out.accounts[1]).toMatchObject({ account_id: '222', status: 'UNREADABLE', read_error: 'Meta returned an unreadable response' });
    });

    it('every read an empty object: listed as an in-band failure and not metered as a success', async () => {
      fetchSpy.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({}) }) as any);
      const deps = makeDeps();
      const out: any = await call(deps);
      expect(out).toMatchObject({ success: false, count: 2 });
      expect(out.accounts.every((x: any) => x.status === 'UNREADABLE')).toBe(true);
      expect(deps.recordUsage).not.toHaveBeenCalled();
    });

    it('leaves out a revoked or expired connection, says so, and leaves out anything that is not a Meta ad account', async () => {
      const deps = makeDeps({
        listAccounts: jest.fn().mockResolvedValue([
          metaAccount('111'),
          metaAccount('222', { ads_scope_revoked_at: '2026-11-01' }),
          metaAccount('333', { token_expires_at: NOW - 1 }),
          { platform: 'google_ads', account_id: '444', config: { customer_id: '444', refresh_token: 'r' } },
        ]),
      });
      const out: any = await call(deps);
      expect(out.accounts.map((a: any) => a.account_id)).toEqual(['111']);
      expect(out.not_usable).toEqual(['222', '333']);
      expect(out.note).toContain('not listed, because the Meta login or its ads permission is gone: 222, 333.');
      expect(out.note).not.toContain('444');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('names the expired accounts when none is usable', async () => {
      const deps = makeDeps({ listAccounts: jest.fn().mockResolvedValue([metaAccount('222', { token_expires_at: NOW - 1 }), metaAccount('333', { token_expires_at: NOW - 1 })]) });
      const out: any = await call(deps);
      expect(out).toMatchObject({ accounts: [], count: 0, not_usable: ['222', '333'] });
      expect(out.note).toContain('222, 333');
      expect(out.note).toContain('zoma_status');
    });

    it('an account that is usable through another connection is not called unusable', async () => {
      const deps = makeDeps({ listAccounts: jest.fn().mockResolvedValue([metaAccount('111'), metaAccount('111', { token_expires_at: NOW - 1 })]) });
      const out: any = await call(deps);
      expect(out.count).toBe(1);
      expect(out).not.toHaveProperty('not_usable');
      expect(out).not.toHaveProperty('note');
    });

    it('a lone account that never granted this person access says who can fix it, not to reconnect', async () => {
      const deps = makeDeps({
        listAccounts: jest.fn().mockResolvedValue([metaAccount('222', { ads_scope_revoked_at: 1, ads_scope_tier: 'asset' })]),
      });
      const out: any = await call(deps);
      expect(out).toMatchObject({ accounts: [], count: 0, note: META_ADS_ASSET_ACCESS_MESSAGE });
      expect(JSON.stringify(out)).not.toContain('connect link');
      expect(zomaNextStep('ads_get_ad_accounts', {}, out)).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('an empty list read nothing from Meta, so it is not metered', async () => {
      const deps = makeDeps({ listAccounts: jest.fn().mockResolvedValue([]) });
      const out: any = await call(deps);
      expect(out).toMatchObject({ accounts: [], count: 0 });
      expect(out.note).toContain('zoma_status');
      expect(deps.recordUsage).not.toHaveBeenCalled();
    });

    it('an aw_ key without tools:read gets 403 before any account list or Graph read, unmetered', async () => {
      const deps = makeDeps({ validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'key-1', scopes: ['resources:read'] }) });
      await expect(call(deps)).rejects.toMatchObject({ status: 403 });
      expect(deps.listAccounts).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(deps.recordUsage).not.toHaveBeenCalled();
    });

    it('a read-only aw_ key (tools:read) may call it', async () => {
      const deps = makeDeps({ validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'key-1', scopes: ['tools:read'] }) });
      await expect(call(deps)).resolves.toMatchObject({ count: 2 });
    });

    it('an account_id argument is refused and not metered: the tool cannot be pointed at another account', async () => {
      const deps = makeDeps();
      await expect(call(deps, { account_id: '999' })).rejects.toThrow(/takes no arguments/);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(deps.recordUsage).not.toHaveBeenCalled();
    });

    it('no token is 401', async () => {
      const deps = makeDeps();
      await expect(handleMetaToolkitCall({ authorization: undefined, toolName: 'ads_get_ad_accounts', args: {} }, deps)).rejects.toMatchObject({ status: 401 });
      expect(deps.listAccounts).not.toHaveBeenCalled();
    });
  });

  describe('manifest, annotations and parity matrix', () => {
    const row = (name: string) => ZOMA_META_PARITY_MATRIX.find((r) => r.metaTool === name)!;

    it('is advertised once with no arguments and accepted by the v1 surface check', () => {
      const defs = getMetaToolkitManifest().filter((d: any) => d.name === 'ads_get_ad_accounts');
      expect(defs).toHaveLength(1);
      expect(defs[0].inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
      expect(defs[0].description).toBe(`Use when the user ${ZOMA_USE_WHEN.ads_get_ad_accounts}. ${AD_ACCOUNTS_TOOL_DEFINITION.description}`);
      expect(() => assertMetaToolkitV1Call('ads_get_ad_accounts', {})).not.toThrow();
    });

    it('is classified read-only', () => {
      expect(READ_ONLY_TOOLKIT_TOOLS.has('ads_get_ad_accounts')).toBe(true);
    });

    it('matrix: ads_get_ad_accounts is covered by the tool of the same name', () => {
      expect(row('ads_get_ad_accounts')).toMatchObject({ status: 'covered', zoma: { tool: 'ads_get_ad_accounts' } });
    });

    it('matrix: ads_get_field_context is still a gap owned by ENG-3040, and no tool is advertised under that name', () => {
      expect(row('ads_get_field_context')).toMatchObject({ status: 'gap', owner: 'ENG-3040' });
      expect(getMetaToolkitManifest().some((d: any) => d.name === 'ads_get_field_context')).toBe(false);
    });

    it('Campaign management totals: 7 covered, 1 gap', () => {
      const cm = summarizeParity().find((r: any) => r.category === 'Campaign management');
      expect(cm).toMatchObject({ covered: 7, gap: 1 });
    });
  });
});
