// ENG-3368: cross-principal/account/currency preview isolation at both write boundaries.
// Entirely mocked; no platform credentials, network, storage, or runtime changes.
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(), ZomaNotReadyError: class extends Error {},
}));
import { executeLinkedInAdsWrite, type LinkedInAdsWriteDeps } from '../mcp/linkedInAdsToolkitWrites';
import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { XAdsApiError } from '../services/xAdsClient';

const NOW = Date.parse('2026-12-11T00:00:00Z');
const liArgs = { entity_type: 'CAMPAIGN_GROUP', action: 'CREATE', name: 'Contract', start_time: '2027-01-01T00:00:00Z' };
const xArgs = { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Contract', funding_instrument_id: 'fi1' };
function linkedin() {
  let fields: any;
  const api = {
    createCampaignGroup: jest.fn(async (_t: string, _a: string, p: any) => { fields = p; return { success: true, status: 201, data: { id: '900' } }; }),
    getCampaignGroup: jest.fn(async () => ({ success: true, status: 200, data: { id: 900, name: fields.name, status: fields.status, runSchedule: { start: fields.run_schedule_start } } })),
  };
  const d: LinkedInAdsWriteDeps = { api: api as any, assertReady: jest.fn(), spendCeiling: () => null, secret: () => 'contract-secret', now: () => NOW, consumedTokens: new Map(), writesEnabled: () => true };
  const s = { accountId: '5001', accessToken: 'fake', currency: 'USD', freshToken: false, scopes: ['rw_ads'], sleep: async () => undefined };
  return { api, d, s };
}
function xads() {
  let fields: any;
  const request = jest.fn(async (o: any) => {
    if (o.method === 'POST') { fields = o.query; return { data: { id: 'new1' } }; }
    return { data: { id: 'new1', ...fields } };
  });
  const d: XAdsWriteDeps = {
    request: request as any, listAll: jest.fn().mockResolvedValue([{ id: 'fi1', entity_status: 'ACTIVE', currency: 'USD' }]),
    assertReady: jest.fn(), spendCeilingPolicy: () => null, secret: () => 'contract-secret', now: () => NOW, consumedTokens: new Map(),
  };
  const s = { accountId: 'acc1', credentials: { consumerKey: 'fake', consumerSecret: 'fake', token: 'fake', tokenSecret: 'fake' } };
  return { request, d, s, writes: () => request.mock.calls.filter(([o]) => o.method === 'POST') };
}

describe('ENG-3368 LinkedIn write boundary', () => {
  it.each(['user', 'account', 'currency', 'arguments', 'expiry', 'secret'])('refuses a token replay across %s without dispatch', async (change) => {
    const { api, d, s } = linkedin();
    const p: any = await executeLinkedInAdsWrite('u1', liArgs, s, d);
    expect(p.status).toBe('PREVIEW');
    expect(api.createCampaignGroup).not.toHaveBeenCalled();
    const args = { ...liArgs, confirm: true, preview_token: p.preview_token, ...(change === 'arguments' ? { name: 'Changed' } : {}) };
    await expect(executeLinkedInAdsWrite(change === 'user' ? 'u2' : 'u1', args,
      { ...s, ...(change === 'account' ? { accountId: '5002' } : {}), ...(change === 'currency' ? { currency: 'EUR' } : {}) },
      { ...d, ...(change === 'expiry' ? { now: () => NOW + 86400000 } : {}), ...(change === 'secret' ? { secret: () => 'rotated' } : {}) },
    )).rejects.toThrow(/preview_token/);
    expect(api.createCampaignGroup).not.toHaveBeenCalled();
  });
  it('valid confirm creates DRAFT, reads back, and cannot be reused', async () => {
    const { api, d, s } = linkedin();
    const p: any = await executeLinkedInAdsWrite('u1', liArgs, s, d);
    const args = { ...liArgs, confirm: true, preview_token: p.preview_token };
    await expect(executeLinkedInAdsWrite('u1', args, s, d)).resolves.toMatchObject({ success: true, verification: 'CONFIRMED', status: 'DRAFT' });
    expect(api.createCampaignGroup.mock.calls[0][2].status).toBe('DRAFT');
    await expect(executeLinkedInAdsWrite('u1', args, s, d)).rejects.toThrow(/already used/);
    expect(api.createCampaignGroup).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, 'forged'])('confirm without valid preview token %s never dispatches', async (preview_token) => {
    const { api, d, s } = linkedin();
    await expect(executeLinkedInAdsWrite('u1', { ...liArgs, confirm: true, preview_token }, s, d)).rejects.toThrow(/preview_token/);
    expect(api.createCampaignGroup).not.toHaveBeenCalled();
  });
  it.each([null, {}, { status: 'ACTIVE' }])('invalid LinkedIn input %p never dispatches', async (args) => {
    const { api, d, s } = linkedin();
    await expect(executeLinkedInAdsWrite('u1', args, s, d)).rejects.toThrow();
    expect(api.createCampaignGroup).not.toHaveBeenCalled();
  });
  it('a thrown upstream write failure is outcome-unknown, not success', async () => {
    const { api, d, s } = linkedin();
    const p: any = await executeLinkedInAdsWrite('u1', liArgs, s, d);
    api.createCampaignGroup.mockRejectedValueOnce(new Error('mock transport loss'));
    await expect(executeLinkedInAdsWrite('u1', { ...liArgs, confirm: true, preview_token: p.preview_token }, s, d)).resolves.toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(api.getCampaignGroup).not.toHaveBeenCalled();
  });
  it.each([null, [], 'bad'])('malformed read-back %p never claims success', async (data) => {
    const { api, d, s } = linkedin();
    api.getCampaignGroup.mockResolvedValue({ success: true, status: 200, data } as any);
    const p: any = await executeLinkedInAdsWrite('u1', liArgs, s, d);
    await expect(executeLinkedInAdsWrite('u1', { ...liArgs, confirm: true, preview_token: p.preview_token }, s, d)).resolves.toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });
});

describe('ENG-3368 X write boundary', () => {
  it.each(['user', 'account', 'arguments', 'expiry', 'secret'])('refuses a token replay across %s without dispatch', async (change) => {
    const { d, s, writes } = xads();
    const p: any = await executeXAdsWrite('u1', xArgs, s, 'USD', d);
    expect(p.status).toBe('PREVIEW');
    expect(writes()).toHaveLength(0);
    await expect(executeXAdsWrite(change === 'user' ? 'u2' : 'u1',
      { ...xArgs, confirm: true, preview_token: p.preview_token, ...(change === 'arguments' ? { name: 'Changed' } : {}) },
      { ...s, ...(change === 'account' ? { accountId: 'acc2' } : {}) }, 'USD',
      { ...d, ...(change === 'expiry' ? { now: () => NOW + 86400000 } : {}), ...(change === 'secret' ? { secret: () => 'rotated' } : {}) },
    )).rejects.toThrow(/preview_token/);
    expect(writes()).toHaveLength(0);
  });
  it('valid confirm creates PAUSED, reads back, and cannot be reused', async () => {
    const { d, s, writes } = xads();
    const p: any = await executeXAdsWrite('u1', xArgs, s, 'USD', d);
    const args = { ...xArgs, confirm: true, preview_token: p.preview_token };
    await expect(executeXAdsWrite('u1', args, s, 'USD', d)).resolves.toMatchObject({ success: true, verification: 'CONFIRMED', entity_status: 'PAUSED' });
    expect(writes()[0][0].query.entity_status).toBe('PAUSED');
    await expect(executeXAdsWrite('u1', args, s, 'USD', d)).rejects.toThrow(/already used/);
    expect(writes()).toHaveLength(1);
  });
  it.each([0, 408, 500, 503])('upstream %s leaves outcome unconfirmed, never safe to retry blindly', async (status) => {
    const { d, s, request } = xads();
    const p: any = await executeXAdsWrite('u1', xArgs, s, 'USD', d);
    request.mockRejectedValueOnce(new XAdsApiError('mock upstream failure', status));
    await expect(executeXAdsWrite('u1', { ...xArgs, confirm: true, preview_token: p.preview_token }, s, 'USD', d)).resolves.toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });
  it.each([400, 403, 429])('definite upstream rejection %s is a refusal, not success', async (status) => {
    const { d, s, request } = xads();
    const p: any = await executeXAdsWrite('u1', xArgs, s, 'USD', d);
    request.mockRejectedValueOnce(new XAdsApiError('mock rejection', status));
    await expect(executeXAdsWrite('u1', { ...xArgs, confirm: true, preview_token: p.preview_token }, s, 'USD', d)).rejects.toThrow(/X rejected/);
  });
  it.each([null, {}, { status: 'ACTIVE' }])('invalid create input %p is refused before API access', async (args) => {
    const { d, s, request } = xads();
    await expect(executeXAdsWrite('u1', args, s, 'USD', d)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect(d.listAll).not.toHaveBeenCalled();
  });
});
