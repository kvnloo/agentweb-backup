/**
 * ENG-3359 (ENG-2912.aa): contract tests for Zoma's LinkedIn Ads and X Ads toolkit seams.
 *
 *  - manifests: valid tool definitions, unique names, object input schemas with `action`/`entity_type`
 *    required, and conservative annotations (reads readOnly, writes never readOnly);
 *  - linkedInAdsToolkitGateway: write refused in read mode before any lookup, Zoma's own throttle,
 *    account resolution errors, credential errors mapped to the injected access error, write metering;
 *  - linkedInAdsCall: failure classification (401/403/429/4xx/5xx/no response), one retry on a fresh
 *    token, reconnect refusal, structured rate-limit results, token redaction.
 * Mock-only: every LinkedIn call is a jest.fn; zero live network. (aw_ key scope enforcement lives in
 * metaToolkitGateway and is covered by zomaLinkedInAdsFlag/eng3142 suites.)
 */
jest.mock('../services/linkedInAdsService', () => ({}));
jest.mock('../services/linkedInAdsCredentials', () => {
  class LinkedInConnectionError extends Error {
    constructor(readonly kind: 'reconnect' | 'temporary', message: string) {
      super(message);
      this.name = 'LinkedInConnectionError';
    }
  }
  return { LinkedInConnectionError, getFreshLinkedInAdsToken: jest.fn() };
});

import { getLinkedInAdsToolkitManifest, LINKEDIN_ADS_READ_TOOL, LINKEDIN_ADS_WRITE_TOOL } from '../mcp/linkedInAdsToolkitManifest';
import { getXAdsToolkitManifest, X_ADS_READ_TOOL, X_ADS_WRITE_TOOL, isXAdsToolkitWrite } from '../mcp/xAdsToolkitManifest';
import { annotateToolkitTools } from '../mcp/toolkitToolAnnotations';
import {
  handleLinkedInAdsToolkitCall, refuseLinkedInWriteWhenNotOffered, type LinkedInAdsToolkitGatewayDeps,
} from '../mcp/linkedInAdsToolkitGateway';
import {
  callLinkedIn, classifyLinkedInFailure, linkedInRateLimitedResult, linkedInThrottledResult, redactLinkedInText,
  LINKEDIN_WRITES_NOT_AVAILABLE, type LinkedInAdsSession,
} from '../mcp/linkedInAdsCall';
import { LinkedInConnectionError } from '../services/linkedInAdsCredentials';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const NOW = Date.parse('2026-12-11T00:00:00Z');
const liAccount = (id = '5001', over: Record<string, unknown> = {}) => ({
  platform: 'linkedin_ads', account_id: id, account_name: 'Acme',
  config: {
    account_type: 'ad_account', currency: 'usd', status: 'ACTIVE', access_token: 'LI-ACCESS-SECRET', refresh_token: 'LI-REFRESH-SECRET',
    token_expires_at: NOW + 40 * 24 * 3600 * 1000, scopes: ['r_ads', 'rw_ads'], ...over,
  },
});

describe('ENG-3359 manifests', () => {
  const tools = [...getLinkedInAdsToolkitManifest(true), ...getXAdsToolkitManifest()];

  it('expose valid, uniquely named tool definitions with object input schemas', () => {
    expect(tools.map((t) => t.name).sort()).toEqual([LINKEDIN_ADS_READ_TOOL, LINKEDIN_ADS_WRITE_TOOL, X_ADS_READ_TOOL, X_ADS_WRITE_TOOL].sort());
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const t of tools) {
      expect(typeof t.description).toBe('string');
      expect(t.description.length).toBeGreaterThan(20);
      const schema: any = t.inputSchema;
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
      expect(Array.isArray(schema.required)).toBe(true);
      for (const r of schema.required) expect(schema.properties).toHaveProperty(r);
    }
  });

  it('LinkedIn read mode advertises only the read tool', () => {
    expect(getLinkedInAdsToolkitManifest(false).map((t) => t.name)).toEqual([LINKEDIN_ADS_READ_TOOL]);
  });

  it('annotations: reads are readOnly and non-destructive; writes are never labelled readOnly', () => {
    for (const t of annotateToolkitTools(tools) as Array<{ name: string; annotations: any }>) {
      const write = t.name === LINKEDIN_ADS_WRITE_TOOL || isXAdsToolkitWrite(t.name);
      if (write) expect([t.name, t.annotations.readOnlyHint]).toEqual([t.name, false]);
      else expect([t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint]).toEqual([t.name, true, false]);
    }
  });
});

describe('ENG-3359 linkedInAdsToolkitGateway', () => {
  const allow = { check: jest.fn(() => ({ allowed: true, resetInMs: 0 })) };
  const deps = (over: Partial<LinkedInAdsToolkitGatewayDeps> = {}): LinkedInAdsToolkitGatewayDeps => ({
    listAccounts: jest.fn().mockResolvedValue([liAccount()]),
    now: () => NOW,
    meter: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined) as any,
    accessError: (m: string) => new Error(`ACCESS:${m}`),
    writesEnabled: () => true,
    throttle: allow,
    getToken: jest.fn().mockResolvedValue({ accessToken: 'fresh-token-123', fresh: false }) as any,
    executeRead: jest.fn().mockResolvedValue({ success: true, data: [] }) as any,
    executeWrite: jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: '9' }),
    ...over,
  });
  const caller = { userId: 'u1', authMethod: 'api_key' as any, apiKeyId: 'k1' };

  it('refuses tools outside the curated surface before any lookup', async () => {
    const d = deps();
    await expect(handleLinkedInAdsToolkitCall(caller, { toolName: 'linkedin_ads_delete', args: {} }, d)).rejects.toThrow();
    expect(d.listAccounts).not.toHaveBeenCalled();
  });

  it('read mode refuses the write tool before any account lookup or LinkedIn call', async () => {
    const d = deps({ writesEnabled: () => false });
    await expect(handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_WRITE_TOOL, args: { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '1' } }, d))
      .rejects.toThrow(LINKEDIN_WRITES_NOT_AVAILABLE);
    expect(d.listAccounts).not.toHaveBeenCalled();
    expect(() => refuseLinkedInWriteWhenNotOffered(LINKEDIN_ADS_WRITE_TOOL, () => false)).toThrow(MetaToolkitRefusal);
    expect(() => refuseLinkedInWriteWhenNotOffered(LINKEDIN_ADS_READ_TOOL, () => false)).not.toThrow();
  });

  it('Zoma throttle answers a structured rate_limited result and never calls LinkedIn', async () => {
    const d = deps({ throttle: { check: () => ({ allowed: false, resetInMs: 12_300 }) } });
    const r: any = await handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_ACCOUNTS' } }, d);
    expect(r).toMatchObject({ success: false, error_type: 'rate_limited', retry_after_seconds: 13 });
    expect(d.listAccounts).not.toHaveBeenCalled();
    expect(d.meter).toHaveBeenCalledWith(r);
  });

  it('an unconnected account_id is a tool error naming the connected ids; no connection is the access error', async () => {
    await expect(handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_CAMPAIGNS', account_id: '7777' } }, deps()))
      .rejects.toThrow(/7777 isn't connected; connected: 5001/);
    await expect(handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_CAMPAIGNS' } }, deps({ listAccounts: jest.fn().mockResolvedValue([]) })))
      .rejects.toThrow(/^ACCESS:/);
  });

  it('expired/revoked credentials map to the injected access error; other errors propagate', async () => {
    const expired = deps({ getToken: jest.fn().mockRejectedValue(new LinkedInConnectionError('reconnect', 'reconnect')) as any });
    await expect(handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_CAMPAIGNS' } }, expired)).rejects.toThrow('ACCESS:reconnect');
    const boom = deps({ getToken: jest.fn().mockRejectedValue(new Error('dynamo down')) as any });
    await expect(handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_CAMPAIGNS' } }, boom)).rejects.toThrow('dynamo down');
  });

  it('a read gets a session with normalized currency and the token never appears in the result', async () => {
    const d = deps();
    const r = await handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_READ_TOOL, args: { action: 'LIST_CAMPAIGNS' } }, d);
    const session = (d.executeRead as jest.Mock).mock.calls[0][1];
    expect(session).toMatchObject({ accountId: '5001', currency: 'USD', accessToken: 'fresh-token-123', connectedAccountIds: ['5001'] });
    expect(JSON.stringify(r)).not.toContain('fresh-token-123');
    expect(d.recordWrite).not.toHaveBeenCalled();
    expect(d.meter).toHaveBeenCalledTimes(1);
  });

  it('a write with a verdict is metered as a linkedin_ads write; a metering failure is surfaced, not thrown', async () => {
    const d = deps({ recordWrite: jest.fn().mockRejectedValue(new Error('x')) as any });
    const args = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '1' };
    const r: any = await handleLinkedInAdsToolkitCall(caller, { toolName: LINKEDIN_ADS_WRITE_TOOL, args }, d);
    expect(d.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ platform: 'linkedin_ads', entityType: 'CAMPAIGN', action: 'PAUSE', verification: 'CONFIRMED', objectId: '9', apiKeyId: 'k1' }));
    expect(r.metering).toMatch(/not recorded/);
  });
});

describe('ENG-3359 linkedInAdsCall', () => {
  const session = (over: Partial<LinkedInAdsSession> = {}): LinkedInAdsSession => ({
    accountId: '5001', accessToken: 'tok-ABCDEFGH', currency: 'USD', sleep: jest.fn().mockResolvedValue(undefined), ...over,
  });

  it('classifies failures deterministically', () => {
    expect(classifyLinkedInFailure({ success: false, status: 403, error: 'App is not configured to access the related advertiser account(s)' })).toBe('not_enabled');
    expect(classifyLinkedInFailure({ success: false, status: 403, error: 'forbidden' })).toBe('rejected');
    expect(classifyLinkedInFailure({ success: false, status: 429 })).toBe('rate_limited');
    expect(classifyLinkedInFailure({ success: false, status: 401 })).toBe('unauthorized');
    expect(classifyLinkedInFailure({ success: false, status: 400 })).toBe('rejected');
    for (const status of [undefined, 0, 408, 500, 503]) expect(classifyLinkedInFailure({ success: false, status })).toBe('outcome_unknown');
  });

  it('retries a 401 on a freshly minted token exactly once', async () => {
    const fn = jest.fn().mockResolvedValueOnce({ success: false, status: 401 }).mockResolvedValueOnce({ success: true, data: 1 });
    const s = session({ freshToken: true });
    await expect(callLinkedIn(s, fn)).resolves.toEqual({ success: true, data: 1 });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(s.sleep).toHaveBeenCalledTimes(1);
  });

  it('a 401 on a non-fresh token is a reconnect refusal, not retried', async () => {
    const fn = jest.fn().mockResolvedValue({ success: false, status: 401 });
    await expect(callLinkedIn(session(), fn, { changedNothing: true })).rejects.toThrow(/reconnected\. Nothing was changed\./);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("unauthorized:'return' hands the 401 back; a read-back 401 (errorType set) is never retried", async () => {
    const fn = jest.fn().mockResolvedValue({ success: false, status: 401 });
    await expect(callLinkedIn(session(), fn, { unauthorized: 'return' })).resolves.toMatchObject({ status: 401 });
    const readBack = jest.fn().mockResolvedValue({ success: false, status: 401, errorType: 'verify' });
    await expect(callLinkedIn(session({ freshToken: true }), readBack)).resolves.toMatchObject({ errorType: 'verify' });
    expect(readBack).toHaveBeenCalledTimes(1);
  });

  it('passes 4xx/5xx/429 results through untouched for the caller to classify', async () => {
    for (const status of [400, 404, 429, 500]) {
      const fn = jest.fn().mockResolvedValue({ success: false, status });
      await expect(callLinkedIn(session({ freshToken: true }), fn)).resolves.toMatchObject({ status });
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it('rate-limit results are structured and say not to loop', () => {
    expect(linkedInRateLimitedResult('the update', true)).toMatchObject({ success: false, error_type: 'rate_limited', retry_after_seconds: 60 });
    expect(linkedInRateLimitedResult('the update', true).message).toMatch(/nothing was changed.*Do not retry in a loop/);
    expect(linkedInThrottledResult(5)).toMatchObject({ error_type: 'rate_limited', retry_after_seconds: 5 });
  });

  it('redacts bearer tokens, token fields and known secrets', () => {
    const out = redactLinkedInText('Bearer abc.def access_token=XYZ refresh_token: "QQQ" saw tok-ABCDEFGH', ['tok-ABCDEFGH']);
    expect(out).not.toMatch(/abc\.def|XYZ|QQQ|tok-ABCDEFGH/);
    expect(redactLinkedInText('x'.repeat(5000)).length).toBe(1200);
  });
});
