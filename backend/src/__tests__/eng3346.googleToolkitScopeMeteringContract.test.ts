// ENG-3346: contract matrix for the Zoma Google Ads toolkit (keywords, negatives, RSA, PMax assets
// and asset groups). Complements eng2928.* (per-handler preview/PAUSED/read-back behaviour) with
// exhaustive checks over the manifest: every write in GOOGLE_GUARDED_WRITES / GOOGLE_DIRECT_WRITES
// needs tools:execute, and the Google gateway meters exactly once per verdict. No live Google calls.
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn(() => { throw new Error('live Google call in a contract test'); }),
  handleCallGoogleAdsReportingApi: jest.fn(() => { throw new Error('live Google call in a contract test'); }),
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import {
  GOOGLE_DIRECT_WRITES, GOOGLE_GUARDED_WRITES, isGoogleGuardedWrite, isGoogleToolkitWrite,
} from '../mcp/googleToolkitManifest';
import { handleGoogleToolkitCall, type GoogleToolkitGatewayDeps } from '../mcp/googleToolkitGateway';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';

const CID = '1234567890';
const NOW = Date.parse('2026-12-10T00:00:00Z');
const account = {
  platform: 'google_ads', account_id: CID, account_name: 'Acme',
  config: { account_type: 'google_ads', customer_id: CID, login_customer_id: '999', currency: 'USD', access_token: 't', refresh_token: 'r' },
};

// The ENG-2928 slice under test: keywords/negatives, RSAs, PMax asset groups, asset uploads.
const SLICE = new Set(['KEYWORD', 'AD', 'ASSET_GROUP', 'ASSET']);
const pairs = (table: Record<string, readonly string[]>) =>
  Object.entries(table).filter(([e]) => SLICE.has(e)).flatMap(([e, actions]) => actions.map((a) => [e, a] as const));
const GUARDED = pairs(GOOGLE_GUARDED_WRITES);
const DIRECT = pairs(GOOGLE_DIRECT_WRITES);

describe('ENG-3346 manifest classification', () => {
  it('covers keywords (incl. negatives), RSAs and PMax asset groups as guarded; asset upload as direct', () => {
    expect(GUARDED).toEqual(expect.arrayContaining([
      ['KEYWORD', 'ADD'], ['KEYWORD', 'ADD_NEGATIVE'], ['KEYWORD', 'REMOVE'], ['AD', 'CREATE'], ['ASSET_GROUP', 'CREATE'], ['ASSET_GROUP', 'UPDATE'],
    ]));
    expect(DIRECT).toEqual([['ASSET', 'UPLOAD']]);
  });

  it.each(GUARDED)('%s %s is a guarded (preview + token) write', (entity_type, action) => {
    expect(isGoogleGuardedWrite('call_google_ads_api', { entity_type, action })).toBe(true);
    expect(isGoogleToolkitWrite('call_google_ads_api', { entity_type, action })).toBe(true);
  });

  it('asset upload is a write but never guarded (non-spending); LIST reads are neither', () => {
    expect(isGoogleGuardedWrite('call_google_ads_api', { entity_type: 'ASSET', action: 'UPLOAD' })).toBe(false);
    expect(isGoogleToolkitWrite('call_google_ads_api', { entity_type: 'ASSET', action: 'UPLOAD' })).toBe(true);
    for (const entity_type of ['KEYWORD', 'AD', 'ASSET_GROUP']) {
      expect(isGoogleToolkitWrite('call_google_ads_api', { entity_type, action: 'LIST' })).toBe(false);
    }
  });
});

describe('ENG-3346 aw_ scope boundary over every slice write', () => {
  function deps(scopes: string[]) {
    return {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes }),
      validateOAuthToken: jest.fn().mockResolvedValue(null),
      listAccounts: jest.fn().mockResolvedValue([account]),
      execute: jest.fn(),
      recordUsage: jest.fn().mockResolvedValue(true),
      recordWrite: jest.fn().mockResolvedValue(true),
      now: () => NOW,
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    } as unknown as MetaToolkitGatewayDeps & Record<string, jest.Mock>;
  }
  const prev = process.env.ZOMA_GOOGLE_ENABLED;
  beforeEach(() => { process.env.ZOMA_GOOGLE_ENABLED = 'true'; });
  afterAll(() => { if (prev === undefined) delete process.env.ZOMA_GOOGLE_ENABLED; else process.env.ZOMA_GOOGLE_ENABLED = prev; });

  it.each([...GUARDED, ...DIRECT])('%s %s: read-only key → 403 tools:execute, no accounts, Google or metering', async (entity_type, action) => {
    const d = deps(['tools:read']);
    await expect(handleMetaToolkitCall({ authorization: 'Bearer aw_x', toolName: 'call_google_ads_api', args: { customer_id: CID, entity_type, action } }, d))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('tools:execute') });
    expect(d.listAccounts).not.toHaveBeenCalled();
    expect(d.recordUsage).not.toHaveBeenCalled();
    expect(d.recordWrite).not.toHaveBeenCalled();
  });
});

describe('ENG-3346 Google gateway metering per verdict', () => {
  function gw(result: any) {
    const raw = {
      listAccounts: jest.fn().mockResolvedValue([account]),
      now: () => NOW,
      meter: jest.fn().mockResolvedValue(undefined),
      recordWrite: jest.fn().mockResolvedValue(undefined),
      executeWrite: jest.fn().mockResolvedValue(result),
      executeRead: jest.fn().mockResolvedValue({ success: true, results: [] }),
      accessError: (m: string) => Object.assign(new Error(m), { status: 403 }),
    };
    return { deps: raw as unknown as GoogleToolkitGatewayDeps, raw };
  }
  const caller = { userId: 'u1', authMethod: 'api_key' as const, apiKeyId: 'k1' };
  const req = (entity_type: string, action: string, extra: any = {}) =>
    ({ toolName: 'call_google_ads_api', args: { customer_id: CID, entity_type, action, ...extra } });

  it.each([...GUARDED, ...DIRECT])('%s %s: a PREVIEW is metered as usage only, never as a write', async (e, a) => {
    const { deps, raw } = gw({ status: 'PREVIEW', confirmation_token: 'tok' });
    await handleGoogleToolkitCall(caller, req(e, a), deps);
    expect(raw.executeWrite).toHaveBeenCalledWith('u1', expect.objectContaining({ entity_type: e, action: a, customer_id: CID }), 'USD');
    expect(raw.recordWrite).not.toHaveBeenCalled();
    expect(raw.meter).toHaveBeenCalledTimes(1);
  });

  it.each(['CONFIRMED', 'MISMATCH', 'UNCONFIRMED'])('a %s verdict is recorded once as a google_ads zoma write', async (verification) => {
    for (const [e, a] of [...GUARDED, ...DIRECT]) {
      const { deps, raw } = gw({ success: verification === 'CONFIRMED', verification, id: 'r1' });
      await handleGoogleToolkitCall(caller, req(e, a), deps);
      expect(raw.recordWrite).toHaveBeenCalledTimes(1);
      expect(raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({
        product: 'zoma', platform: 'google_ads', entityType: e, action: a, verification, objectId: 'r1', apiKeyId: 'k1',
      }));
      expect(raw.meter).toHaveBeenCalledTimes(1);
    }
  });

  it('a write metering failure never makes an executed write look failed', async () => {
    const { deps, raw } = gw({ success: true, verification: 'CONFIRMED', id: 'r1' });
    raw.recordWrite.mockRejectedValueOnce(new Error('ddb down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await handleGoogleToolkitCall(caller, req('KEYWORD', 'ADD'), deps);
    spy.mockRestore();
    expect(out).toMatchObject({ success: true, verification: 'CONFIRMED', metering: expect.stringContaining('not recorded') });
  });

  it('enabling a keyword is an edit; enabling an asset group is a go-live approval', async () => {
    const kw = gw({ verification: 'CONFIRMED' });
    await handleGoogleToolkitCall(caller, req('KEYWORD', 'UPDATE', { status: 'ENABLED' }), kw.deps);
    expect(kw.raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ writeKind: 'edit' }));
    const ag = gw({ verification: 'CONFIRMED' });
    await handleGoogleToolkitCall(caller, req('ASSET_GROUP', 'UPDATE', { status: 'ENABLED' }), ag.deps);
    expect(ag.raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ writeKind: 'approve' }));
  });

  it('a foreign customer is refused 403 before any write runs', async () => {
    const { deps, raw } = gw({ verification: 'CONFIRMED' });
    await expect(handleGoogleToolkitCall(caller, req('KEYWORD', 'ADD', { customer_id: '5555555555' }), deps)).rejects.toMatchObject({ status: 403 });
    expect(raw.executeWrite).not.toHaveBeenCalled();
    expect(raw.meter).not.toHaveBeenCalled();
  });
});
