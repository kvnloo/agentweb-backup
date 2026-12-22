/**
 * ENG-3349 (child of ENG-2912) — Zoma gateway dispatch / write-surface / error-mapping contract.
 * Pure + mocked: no network, no ad account, no database.
 *  - Google gateway refuses unknown tools and malformed payloads with MetaToolkitRefusal
 *    BEFORE any account lookup or upstream call.
 *  - Write-surface routing predicates are exact (spend-affecting writes go to the guarded path).
 *  - Upstream failures propagate as errors / failed results, never fabricated success, and
 *    never record an executed write; credentials are scrubbed from returned payloads.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn(),
  handleCallGoogleAdsReportingApi: jest.fn(),
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { handleGoogleToolkitCall, type GoogleToolkitGatewayDeps } from '../mcp/googleToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import {
  GUARDED_WRITE_ACTIONS, GUARDED_WRITE_ENTITIES, isGuardedWriteRequest, isLifecycleWriteRequest, LIFECYCLE_WRITE_ACTIONS,
} from '../mcp/metaToolkitWriteSurface';
import { stripCredentials } from '../mcp/metaToolkitGateway';
import { ZomaNotReadyError } from '../mcp/zomaErrors';

const CID = '1234567890';
const caller = { userId: 'u1', authMethod: 'api_key' as const, apiKeyId: 'k1' };
const googleAccount = () => ({
  platform: 'google_ads',
  account_id: CID,
  account_name: 'Acme',
  config: { account_type: 'google_ads', customer_id: CID, currency: 'USD', access_token: 't', refresh_token: 'r' },
}) as any;

function deps(over: Partial<GoogleToolkitGatewayDeps> = {}) {
  return {
    listAccounts: jest.fn().mockResolvedValue([googleAccount()]),
    now: () => Date.parse('2026-12-10T00:00:00Z'),
    meter: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined) as any,
    executeRead: jest.fn().mockResolvedValue({ success: true, results: [] }) as any,
    executeWrite: jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: 'x' }),
    accessError: (m: string) => Object.assign(new Error(m), { name: 'AccessError' }),
    ...over,
  } satisfies GoogleToolkitGatewayDeps;
}

describe('Google gateway dispatch refusals (before any I/O)', () => {
  it.each([
    ['unknown tool', 'delete_everything', { entity_type: 'CAMPAIGN', action: 'LIST' }],
    ['Meta tool name on Google', 'call_meta_marketing_api', { entity_type: 'CAMPAIGN', action: 'LIST' }],
    ['client_id smuggling', 'call_google_ads_api', { entity_type: 'CAMPAIGN', action: 'LIST', client_id: 'other' }],
    ['tracking override', 'call_google_ads_api', { entity_type: 'CAMPAIGN', action: 'LIST', override_tracking_check: true }],
    ['unknown entity/action', 'call_google_ads_api', { entity_type: 'NOPE', action: 'EXPLODE' }],
    ['missing args', 'call_google_ads_api', undefined],
  ])('%s → deterministic MetaToolkitRefusal, no account lookup or upstream call', async (_label, toolName, args) => {
    const d = deps();
    const run = () => handleGoogleToolkitCall(caller, { toolName, args }, d);
    await expect(run()).rejects.toBeInstanceOf(MetaToolkitRefusal);
    const first = await run().catch((e) => e.message);
    const second = await run().catch((e) => e.message);
    expect(first).toBe(second);
    expect(d.listAccounts).not.toHaveBeenCalled();
    expect(d.executeRead).not.toHaveBeenCalled();
    expect(d.executeWrite).not.toHaveBeenCalled();
    expect(d.meter).not.toHaveBeenCalled();
    expect(d.recordWrite).not.toHaveBeenCalled();
  });

  it('foreign customer id maps to the injected access error, never an upstream call', async () => {
    const d = deps();
    await expect(handleGoogleToolkitCall(caller, {
      toolName: 'call_google_ads_api', args: { entity_type: 'CAMPAIGN', action: 'LIST', customer_id: '9999999999' },
    }, d)).rejects.toMatchObject({ name: 'AccessError' });
    expect(d.executeRead).not.toHaveBeenCalled();
  });
});

describe('Upstream failure normalization (no fabricated success)', () => {
  const read = { toolName: 'call_google_ads_api', args: { entity_type: 'CAMPAIGN', action: 'LIST' } };

  it.each([
    ['4xx', Object.assign(new Error('Request failed with status code 400'), { status: 400 })],
    ['5xx', Object.assign(new Error('Request failed with status code 503'), { status: 503 })],
    ['malformed JSON', new SyntaxError('Unexpected token < in JSON at position 0')],
  ])('upstream %s throw propagates and is never metered as success', async (_l, err) => {
    const d = deps({ executeRead: jest.fn().mockRejectedValue(err) as any });
    await expect(handleGoogleToolkitCall(caller, read, d)).rejects.toBe(err);
    expect(d.meter).not.toHaveBeenCalled();
  });

  it('a failed upstream result is returned as-is (not rewritten to success)', async () => {
    const failed = { success: false, error: 'PERMISSION_DENIED' };
    const d = deps({ executeRead: jest.fn().mockResolvedValue(failed) as any });
    await expect(handleGoogleToolkitCall(caller, read, d)).resolves.toEqual(failed);
    expect(d.meter).toHaveBeenCalledWith(failed);
  });

  it('a write that failed upstream (no read-back verdict) records no executed write', async () => {
    const d = deps({ executeWrite: jest.fn().mockRejectedValue(Object.assign(new Error('500'), { status: 500 })) });
    await expect(handleGoogleToolkitCall(caller, {
      toolName: 'call_google_ads_api',
      args: { entity_type: 'CAMPAIGN', action: 'UPDATE', resource_name: `customers/${CID}/campaigns/1`, status: 'PAUSED' },
    }, d)).rejects.toThrow('500');
    expect(d.recordWrite).not.toHaveBeenCalled();
  });

  it('write metering failure never turns an executed write into a failure', async () => {
    const d = deps({ recordWrite: jest.fn().mockRejectedValue(new Error('ddb down')) as any });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await handleGoogleToolkitCall(caller, {
      toolName: 'call_google_ads_api',
      args: { entity_type: 'CAMPAIGN', action: 'UPDATE', resource_name: `customers/${CID}/campaigns/1`, status: 'PAUSED' },
    }, d);
    expect(d.executeWrite).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ verification: 'CONFIRMED', metering: expect.stringContaining('not recorded') });
  });
});

describe('Meta write-surface routing (pure)', () => {
  it('every spend-affecting CREATE/UPDATE on CAMPAIGN/AD_SET/AD routes to the guarded path', () => {
    for (const e of GUARDED_WRITE_ENTITIES) for (const a of GUARDED_WRITE_ACTIONS) {
      expect(isGuardedWriteRequest('call_meta_marketing_api', { entity_type: e, action: a })).toBe(true);
      expect(isLifecycleWriteRequest('call_meta_marketing_api', { entity_type: e, action: a })).toBe(false);
    }
  });

  it('ARCHIVE/DELETE/COPY route to lifecycle, never the create/update guard', () => {
    for (const e of GUARDED_WRITE_ENTITIES) for (const a of LIFECYCLE_WRITE_ACTIONS) {
      expect(isLifecycleWriteRequest('call_meta_marketing_api', { entity_type: e, action: a })).toBe(true);
      expect(isGuardedWriteRequest('call_meta_marketing_api', { entity_type: e, action: a })).toBe(false);
    }
  });

  it.each([
    ['other tool', 'call_google_ads_api', { entity_type: 'CAMPAIGN', action: 'CREATE' }],
    ['lowercase action', 'call_meta_marketing_api', { entity_type: 'CAMPAIGN', action: 'create' }],
    ['read action', 'call_meta_marketing_api', { entity_type: 'CAMPAIGN', action: 'LIST' }],
    ['unknown entity', 'call_meta_marketing_api', { entity_type: 'PAGE', action: 'CREATE' }],
    ['null args', 'call_meta_marketing_api', null],
  ])('%s is neither guarded nor lifecycle', (_l, tool, args) => {
    expect(isGuardedWriteRequest(tool, args)).toBe(false);
    expect(isLifecycleWriteRequest(tool, args)).toBe(false);
  });
});

describe('Error payload hygiene', () => {
  it('stripCredentials removes tokens from nested payloads and paging URLs', () => {
    const out = stripCredentials({
      data: [{ id: '1', access_token: 'SECRET' }],
      paging: { next: 'https://graph.facebook.com/v1/x?after=a&access_token=SECRET&limit=2' },
    }) as any;
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(out.paging.next).toContain('access_token=[redacted]');
    expect(out.data[0].id).toBe('1');
  });

  it('ZomaNotReadyError is a named Error carrying its message', () => {
    const e = new ZomaNotReadyError('Connect an ad account first.');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('ZomaNotReadyError');
    expect(e.message).toBe('Connect an ad account first.');
  });
});
