/**
 * ENG-3331: client-driven first-ad journey through the production Meta toolkit entry points.
 * Provider/DB seams are mocked. This does not exercise live Meta or MCP transport;
 * activation confirmation means configured ACTIVE, not delivery or review approval.
 */
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../zomaOnboarding', () => ({
  ...jest.requireActual('../zomaOnboarding'), assertZomaWriteReady: jest.fn(),
}));

import http from 'http';
import https from 'https';
import net from 'net';
import type { MetaToolkitWriteDeps } from '../metaToolkitWrites';
import type { MetaToolkitCreativeDeps } from '../metaToolkitCreatives';

// Install before loading production modules; assert calls even if the caller catches the throw.
const networkAttempt = jest.fn((): never => { throw new Error('ENG-3331 forbids all network I/O'); });
const networkSpies = [
  jest.spyOn(globalThis, 'fetch').mockImplementation(networkAttempt),
  jest.spyOn(http, 'request').mockImplementation(networkAttempt),
  jest.spyOn(https, 'request').mockImplementation(networkAttempt),
  jest.spyOn(net.Socket.prototype, 'connect').mockImplementation(networkAttempt),
];
const { executeMetaToolkitWrite } = require('../metaToolkitWrites') as typeof import('../metaToolkitWrites');
const { executeMetaToolkitCreative } = require('../metaToolkitCreatives') as typeof import('../metaToolkitCreatives');
const { InMemoryConsumedTokenStore, PREVIEW_TOKEN_TTL_MS } = require('../zomaWriteGuard') as typeof import('../zomaWriteGuard');
const { ZomaNotReadyError } = require('../zomaErrors') as typeof import('../zomaErrors');
const { normalizeMetaMoney } = require('../../services/metaService') as typeof import('../../services/metaService');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const USER = 'eng3331-user';
const ACCOUNT = '111';
const IDS = { CAMPAIGN: '1001', AD_SET: '2001', AD_CREATIVE: '3001', AD: '4001' } as const;
type Entity = keyof typeof IDS;
interface Request {
  entity_type: Entity;
  action: 'CREATE' | 'UPDATE';
  account_id: string;
  campaign_id?: string;
  ad_set_id?: string;
  ad_id?: string;
  params: Record<string, any>;
}
type Outcome = Record<string, any>;
const STAGES = ['campaign', 'ad set', 'creative', 'ad', 'activate campaign', 'activate ad set', 'activate ad'] as const;
type Fault = 'rejected' | 'timeout' | 'server error' | 'missing id' | 'unreadable' | 'missing status' | 'mismatch';
const account = {
  platform: 'meta', account_id: `act_${ACCOUNT}`,
  config: { account_type: 'ad_account', access_token: 'fixture-only', ad_account_id: ACCOUNT,
    granted_scopes: ['ads_management'], has_meta_pages: true },
};

function fixture() {
  let now = NOW;
  let fault: Fault | undefined;
  let afterDispatch = false;
  const state = new Map<string, Record<string, any>>();
  const forbidden = jest.fn((): never => { throw new Error('Unexpected provider dependency'); });
  const dispatch = jest.fn(async (user: string, args: Request) => {
    expect([user, args.account_id]).toEqual([USER, ACCOUNT]);
    afterDispatch = true;
    if (fault === 'rejected') return { result: { success: false, error: 'Invalid targeting: supply geo_locations.countries', code: 400 } };
    if (fault === 'timeout') throw new Error('ETIMEDOUT');
    if (fault === 'server error') return { result: { success: false, error: 'Meta unavailable', code: 503 } };
    if (fault === 'missing id') return { result: { success: true, message: 'created successfully' } };
    const id = IDS[args.entity_type];
    if (args.action === 'CREATE') {
      // Relationships must come from earlier creates, not independent success stubs.
      if (args.entity_type === 'AD_SET') expect(state.get(args.campaign_id!)).toMatchObject({ id: IDS.CAMPAIGN });
      if (args.entity_type === 'AD') {
        expect(state.get(args.ad_set_id!)).toMatchObject({ id: IDS.AD_SET });
        expect(state.get(args.params.creative_id)).toMatchObject({ id: IDS.AD_CREATIVE });
      }
      state.set(id, args.entity_type === 'AD_CREATIVE'
        ? { id, name: args.params.name, object_story_spec: { page_id: '555', link_data: { child_attachments: args.params.carousel_cards } } }
        : { id, ...args.params, ...(args.params.daily_budget === undefined ? {} : { daily_budget: '5000' }), effective_status: 'PAUSED' });
    } else {
      expect(args.campaign_id ?? args.ad_set_id ?? args.ad_id).toBe(id);
      expect(state.has(id)).toBe(true);
      state.set(id, { ...state.get(id), ...args.params, effective_status: 'PENDING_REVIEW' });
    }
    return { result: { success: true, message: 'provider accepted' }, createdId: args.action === 'CREATE' ? id : undefined };
  });
  const readBack = jest.fn(async (user: string, accountId: string, _entity: string, id: string) => {
    expect([user, accountId]).toEqual([USER, ACCOUNT]);
    if (afterDispatch && fault === 'unreadable') throw new Error('read-back unavailable');
    const stored = state.get(id);
    if (!stored) return null;
    if (afterDispatch && fault === 'missing status') return { ...stored, status: undefined };
    if (afterDispatch && fault === 'mismatch') return { ...stored, status: stored.status === 'PAUSED' ? 'ACTIVE' : 'PAUSED' };
    return { ...stored };
  });
  const deps: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account]),
    previewMoney: jest.fn(async (_u, _a, params) => {
      const money = normalizeMetaMoney(params.daily_budget, 'USD');
      return { params: { ...params, daily_budget: money.minorUnits }, currency: 'USD', confirmation: money.description };
    }),
    preview: jest.fn(async (_u, entity, action, accountId, campaignId, adSetId, adId, params) => ({
      awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId,
        campaign_id: campaignId, ad_set_id: adSetId, ad_id: adId, params },
    })),
    dispatch, readBack, assertCreativeOwned: forbidden,
    spendCeilingPolicy: () => null, secret: () => 'eng3331-fixture-secret', now: () => now,
    consumedTokens: new InMemoryConsumedTokenStore(), tokenOutcomes: new Map(), shadowClassify: jest.fn(),
    connectLink: forbidden, conversionLookup: forbidden,
  };
  const creativeDeps: MetaToolkitCreativeDeps = {
    assertReady: deps.assertReady, listAccounts: deps.listAccounts, dispatch,
    previewCreative: jest.fn(async (_u, accountId, params) => ({
      awaitingUserConfirmation: true,
      metaWriteDispatch: { entity_type: 'AD_CREATIVE', action: 'CREATE', account_id: accountId, params },
    })),
    readCreative: jest.fn(async (user, accountId, id) => {
      expect([user, accountId]).toEqual([USER, ACCOUNT]);
      if (fault === 'unreadable') throw new Error('creative read-back unavailable');
      const creative = state.get(id);
      return { success: true, creative: fault === 'mismatch'
        ? { ...creative, object_story_spec: { link_data: { child_attachments: [] } } } : creative };
    }),
    bucket: forbidden, presignPut: forbidden, presignGet: forbidden, headObject: forbidden,
    resolveHost: forbidden, probeUrl: forbidden, uploadImage: forbidden, uploadVideo: forbidden,
    videoStatus: forbidden, sleep: forbidden, connectLink: forbidden,
    now: () => now, videoWaitMs: 0, shadowClassify: jest.fn(),
  };
  return { deps, creativeDeps, state, dispatch, forbidden,
    setFault(value: Fault) { fault = value; afterDispatch = false; },
    advance(ms: number) { now += ms; },
  };
}
type Fixture = ReturnType<typeof fixture>;

function request(stage: number, prior: Outcome[]): Request {
  const base = { account_id: ACCOUNT };
  switch (stage) {
    case 0: return { ...base, entity_type: 'CAMPAIGN', action: 'CREATE', params: { name: 'First ad', objective: 'OUTCOME_TRAFFIC', daily_budget: 50 } };
    case 1: return { ...base, entity_type: 'AD_SET', action: 'CREATE', campaign_id: prior[0].id,
      params: { name: 'First audience', billing_event: 'IMPRESSIONS', optimization_goal: 'LINK_CLICKS', targeting: { geo_locations: { countries: ['US'] } } } };
    case 2: return { ...base, entity_type: 'AD_CREATIVE', action: 'CREATE', params: {
      name: 'First creative', page_id: '555', link_url: 'https://example.test/product',
      carousel_cards: [{ image_hash: 'fixture-image-a', link_url: 'https://example.test/a' }, { image_hash: 'fixture-image-b', link_url: 'https://example.test/b' }],
    } };
    case 3: return { ...base, entity_type: 'AD', action: 'CREATE', ad_set_id: prior[1].id,
      params: { name: 'First ad', creative_id: prior[2].creative_id } };
    case 4: return { ...base, entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: prior[0].id, params: { status: 'ACTIVE' } };
    case 5: return { ...base, entity_type: 'AD_SET', action: 'UPDATE', ad_set_id: prior[1].id, params: { status: 'ACTIVE' } };
    case 6: return { ...base, entity_type: 'AD', action: 'UPDATE', ad_id: prior[3].id, params: { status: 'ACTIVE' } };
    default: throw new Error(`Unknown stage ${stage}`);
  }
}

async function confirmed(f: Fixture, args: Request): Promise<Outcome> {
  if (args.entity_type === 'AD_CREATIVE') return executeMetaToolkitCreative(USER, args, f.creativeDeps);
  const count = f.dispatch.mock.calls.length;
  const preview = await executeMetaToolkitWrite(USER, args, f.deps) as Outcome;
  expect(preview).toMatchObject({ success: false, status: 'PREVIEW', preview_token: expect.any(String) });
  expect(f.dispatch).toHaveBeenCalledTimes(count);
  return executeMetaToolkitWrite(USER, { ...args, confirm: true, preview_token: preview.preview_token }, f.deps);
}

// The test client drives the sequence; there is no new production orchestration or classifier.
async function prefix(f: Fixture, count: number): Promise<Outcome[]> {
  const prior: Outcome[] = [];
  for (let i = 0; i < count; i++) {
    const args = request(i, prior);
    const result = await confirmed(f, args);
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED', id: IDS[args.entity_type] });
    prior.push(result);
  }
  expect(f.forbidden).not.toHaveBeenCalled();
  return prior;
}

beforeAll(() => expect(networkAttempt).not.toHaveBeenCalled());
afterEach(() => expect(networkAttempt).not.toHaveBeenCalled());
afterAll(() => networkSpies.forEach((spy) => spy.mockRestore()));

describe('ENG-3331 first-ad creation and launch contract', () => {
  it('creates linked PAUSED objects, then separately previews and confirms every activation', async () => {
    const f = fixture();
    const prior = await prefix(f, 4);
    for (const entity of ['CAMPAIGN', 'AD_SET', 'AD'] as const) {
      expect(f.state.get(IDS[entity])).toMatchObject({ status: 'PAUSED' });
      expect(f.dispatch.mock.calls.find(([, d]) => d.entity_type === entity)?.[1].params.status).toBe('PAUSED');
    }
    expect(prior[2].creative_id).toBe(IDS.AD_CREATIVE);
    for (let stage = 4; stage < STAGES.length; stage++) {
      const result = await confirmed(f, request(stage, prior));
      expect(result).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ACTIVE', effective_status: 'PENDING_REVIEW' });
      expect(result.message).toMatch(/confirmed by read-back/);
      prior.push(result);
    }
    expect(f.dispatch.mock.calls.map(([, d]) => `${d.entity_type} ${d.action}`)).toEqual([
      'CAMPAIGN CREATE', 'AD_SET CREATE', 'AD_CREATIVE CREATE', 'AD CREATE',
      'CAMPAIGN UPDATE', 'AD_SET UPDATE', 'AD UPDATE',
    ]);
    expect(f.deps.readBack).toHaveBeenLastCalledWith(USER, ACCOUNT, 'AD', IDS.AD);
    expect(f.creativeDeps.readCreative).toHaveBeenCalledWith(USER, ACCOUNT, IDS.AD_CREATIVE);
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it.each([0, 1, 3])('refuses ACTIVE during creation at stage %i', async (stage) => {
    const f = fixture();
    const prior = await prefix(f, stage);
    const args = request(stage, prior);
    await expect(executeMetaToolkitWrite(USER, { ...args, params: { ...args.params, status: 'ACTIVE' } }, f.deps))
      .rejects.toThrow(/always created PAUSED/);
    expect(f.dispatch).toHaveBeenCalledTimes(stage);
  });

  it.each([4, 5, 6])('requires a matching preview AND explicit confirm at launch stage %i', async (stage) => {
    const f = fixture();
    const prior = await prefix(f, stage);
    const args = request(stage, prior);
    const missing = await executeMetaToolkitWrite(USER, { ...args, confirm: true }, f.deps) as Outcome;
    expect(missing).toMatchObject({ status: 'PREVIEW_MISMATCH', success: false, note: expect.stringContaining('Nothing was sent') });
    for (const confirm of [undefined, false, 'true']) {
      expect(await executeMetaToolkitWrite(USER, { ...args, confirm, preview_token: missing.preview_token }, f.deps))
        .toMatchObject({ status: 'PREVIEW', success: false });
    }
    expect(f.dispatch).toHaveBeenCalledTimes(stage);
    expect(await executeMetaToolkitWrite(USER, { ...args, confirm: true, preview_token: missing.preview_token }, f.deps))
      .toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ACTIVE' });
    expect(f.dispatch).toHaveBeenCalledTimes(stage + 1);
  });

  it.each(['expired', 'other user', 'other target', 'changed status', 'changed provider state', 'tampered token'] as const)
  ('rejects %s approval on the final ad activation', async (change) => {
    const f = fixture();
    const prior = await prefix(f, 6);
    const args = request(6, prior);
    const preview = await executeMetaToolkitWrite(USER, args, f.deps) as Outcome;
    let user = USER;
    let token = preview.preview_token;
    if (change === 'expired') f.advance(PREVIEW_TOKEN_TTL_MS);
    if (change === 'other user') user = 'other-user';
    if (change === 'other target') {
      args.ad_id = '9999';
      f.state.set('9999', { ...f.state.get(IDS.AD)!, id: '9999' }); // readable, so the token binding is what refuses it
    }
    if (change === 'changed status') args.params.status = 'PAUSED';
    if (change === 'changed provider state') f.state.get(IDS.AD)!.name = 'changed since preview';
    if (change === 'tampered token') token += 'tampered';
    // Allow the read for this user so the production token binding is what refuses it.
    if (change === 'other user') (f.deps.readBack as jest.Mock).mockResolvedValue({ ...f.state.get(IDS.AD) });
    expect(await executeMetaToolkitWrite(user, { ...args, confirm: true, preview_token: token }, f.deps))
      .toMatchObject({ success: false, status: 'PREVIEW_MISMATCH', note: expect.stringContaining('Nothing was sent') });
    expect(f.dispatch).toHaveBeenCalledTimes(6);
  });

  it('cannot reuse a PAUSED creation approval to launch the ad', async () => {
    const f = fixture();
    const prior = await prefix(f, 3);
    const create = request(3, prior);
    const preview = await executeMetaToolkitWrite(USER, create, f.deps) as Outcome;
    prior.push(await executeMetaToolkitWrite(USER, { ...create, confirm: true, preview_token: preview.preview_token }, f.deps));
    expect(await executeMetaToolkitWrite(USER, { ...request(6, prior), confirm: true, preview_token: preview.preview_token }, f.deps))
      .toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
    expect(f.state.get(IDS.AD)).toMatchObject({ status: 'PAUSED' });
    expect(f.dispatch).toHaveBeenCalledTimes(4);
  });

  it('replays an outcome-unknown launch without dispatching a second write', async () => {
    const f = fixture();
    const prior = await prefix(f, 6);
    const args = request(6, prior);
    const preview = await executeMetaToolkitWrite(USER, args, f.deps) as Outcome;
    f.setFault('timeout');
    const confirm = { ...args, confirm: true, preview_token: preview.preview_token };
    const first = await executeMetaToolkitWrite(USER, confirm, f.deps);
    expect(first).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: IDS.AD });
    expect(await executeMetaToolkitWrite(USER, confirm, f.deps)).toEqual({
      ...first, replayed: true, note: expect.stringContaining('Nothing new was sent'),
    });
    expect(f.dispatch).toHaveBeenCalledTimes(7);
  });

  const failures = STAGES.flatMap((stage, index) => {
    const faults: Fault[] = ['rejected', 'timeout', 'server error', 'unreadable', 'mismatch'];
    if (index < 4) faults.push('missing id');
    if (index !== 2) faults.push('missing status');
    return faults.map((fault) => ({ stage, index, fault }));
  });
  it.each(failures)('$stage: $fault never reports success and provides recovery information', async ({ index, fault }) => {
    const f = fixture();
    const prior = await prefix(f, index);
    f.setFault(fault);
    const result = await confirmed(f, request(index, prior));
    expect(result.success).toBe(false);
    expect(result.verification).not.toBe('CONFIRMED');
    expect(result.message).not.toMatch(/confirmed by read-back|created and read back|successfully/i);
    if (fault === 'rejected') {
      expect(result).toMatchObject({
        status: 'FAILED', message: expect.stringContaining('supply geo_locations.countries'),
        failed_step: `${request(index, prior).action} ${request(index, prior).entity_type}`,
      });
    } else if (fault === 'mismatch') {
      expect(result).toMatchObject({ verification: 'MISMATCH', id: IDS[request(index, prior).entity_type] });
      expect(result.message).toMatch(/Review|check/);
    } else {
      expect(result).toMatchObject({ verification: 'UNCONFIRMED' });
      expect(result.message).toMatch(/check|List/i);
      if (index >= 4) expect(result.id).toBe(IDS[request(index, prior).entity_type]);
    }
    expect(f.dispatch).toHaveBeenCalledTimes(index + 1);
    expect(f.forbidden).not.toHaveBeenCalled();
  });

  it('surfaces throttling backoff on launch without claiming success', async () => {
    const f = fixture();
    const prior = await prefix(f, 6);
    (f.deps.dispatch as jest.Mock).mockResolvedValueOnce({ result: {
      success: false, throttled: true, retryAfterMs: 2000, message: 'Rate limited; wait before retrying',
    } });
    expect(await confirmed(f, request(6, prior))).toMatchObject({
      success: false, status: 'FAILED', retry_after_ms: 2000, message: expect.stringContaining('wait'),
    });
  });

  it('rechecks readiness on confirmation if billing becomes unavailable after preview', async () => {
    const f = fixture();
    const prior = await prefix(f, 6);
    const args = request(6, prior);
    const preview = await executeMetaToolkitWrite(USER, args, f.deps) as Outcome;
    (f.deps.assertReady as jest.Mock).mockRejectedValueOnce(new ZomaNotReadyError('Add a payment method before launching.'));
    await expect(executeMetaToolkitWrite(USER, { ...args, confirm: true, preview_token: preview.preview_token }, f.deps))
      .rejects.toMatchObject({ name: 'MetaToolkitRefusal', message: 'Add a payment method before launching.' });
    expect(f.dispatch).toHaveBeenCalledTimes(6);
  });
});
