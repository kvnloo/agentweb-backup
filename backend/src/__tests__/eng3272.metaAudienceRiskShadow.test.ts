// ENG-3272: shadow-only risk classification of zoma_custom_audiences write previews.
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import crypto from 'crypto';
import { executeMetaToolkitAudience, metaAudienceToCampaignChange, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';
import {
  AUDIENCE_SOURCES, buildAudienceSpec, hashIdentifiers, normalizeEmail, normalizePhone, batches,
} from '../mcp/metaToolkitAudienceSources';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { ZomaNotReadyError } from '../mcp/zomaOnboarding';

const NOW = 1_800_000_000_000;
const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const account = (scopes: string[] = ['ads_read', 'ads_management']) => ({
  platform: 'meta',
  account_id: 'act_111',
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: scopes },
});

/** Tiny in-memory Meta: audiences + ad sets keyed by id, owned by account 111 unless stated. */
function fakeMeta() {
  const audiences: Record<string, any> = {
    '501': { id: '501', name: 'Buyers', subtype: 'CUSTOM', account_id: '111', description: 'old' },
    '502': { id: '502', name: 'Site visitors', subtype: 'WEBSITE', account_id: '111', rule: '{"inclusions":{}}' },
    '900': { id: '900', name: 'Foreign', subtype: 'CUSTOM', account_id: '222' },
  };
  const adSets: Record<string, any> = {
    '701': { id: '701', name: 'Prospecting', account_id: '111', status: 'ACTIVE', effective_status: 'ACTIVE', targeting: { geo_locations: { countries: ['US'] }, excluded_custom_audiences: [{ id: '333', name: 'Old' }] } },
    '702': { id: '702', name: 'Retargeting', account_id: '111', status: 'PAUSED', effective_status: 'PAUSED', targeting: { custom_audiences: [{ id: '501' }] } },
    '799': { id: '799', name: 'Foreign set', account_id: '222', status: 'ACTIVE', targeting: {} },
  };
  let nextId = 600;
  const notFound = () => Object.assign(new Error('Unsupported get request'), { metaError: { code: 100, error_subcode: 33, message: 'Unsupported get request' } });
  const graph = jest.fn(async (_u: string, _a: string, method: string, path: string, params: any = {}) => {
    if (method === 'GET' && path === '{account}/customaudiences') return { data: Object.values(audiences).filter((a) => a.account_id === '111') };
    if (method === 'GET' && path === '{account}/adsets') return { data: Object.values(adSets).filter((a) => a.account_id === '111') };
    if (method === 'POST' && path === '{account}/customaudiences') {
      const id = String(nextId++);
      audiences[id] = { id, account_id: '111', name: params.name, description: params.description, subtype: params.subtype ?? (params.rule ? 'WEBSITE' : 'CUSTOM'), ...(params.rule ? { rule: params.rule } : {}) };
      return { id };
    }
    if (method === 'GET') {
      const node = audiences[path] ?? adSets[path];
      if (!node) throw notFound();
      return JSON.parse(JSON.stringify(node));
    }
    if (method === 'POST' && audiences[path]) {
      Object.assign(audiences[path], params);
      return { success: true };
    }
    if (method === 'DELETE' && audiences[path]) {
      delete audiences[path];
      return { success: true };
    }
    throw new Error(`unexpected graph ${method} ${path}`);
  });
  return { audiences, adSets, graph };
}

function makeDeps(over: Partial<MetaToolkitAudienceDeps> = {}) {
  const meta = fakeMeta();
  const deps: MetaToolkitAudienceDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account()]),
    graph: meta.graph as any,
    users: jest.fn(async (_u, _a, _id, _schema, hashes) => ({ success: true, received: hashes.length })),
    previewAdSetUpdate: jest.fn(async (_u, accountId, adSetId, params) => ({
      success: true, awaitingUserConfirmation: true, summary: `UPDATE AD_SET ${adSetId}`,
      metaWriteDispatch: { entity_type: 'AD_SET', action: 'UPDATE', account_id: accountId, ad_set_id: adSetId, params },
    })),
    dispatch: jest.fn(async (_u, d) => {
      meta.adSets[d.ad_set_id].targeting = d.params.targeting;
      return { result: { success: true } };
    }),
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    ...over,
  };
  return { deps, meta };
}

const base = { account_id: '111' };
async function previewThenConfirm(args: any, deps: MetaToolkitAudienceDeps) {
  const preview: any = await executeMetaToolkitAudience('u1', args, deps);
  expect(preview.status).toBe('PREVIEW');
  return { preview, result: await executeMetaToolkitAudience('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps) };
}
const writesSent = (graph: jest.Mock) => graph.mock.calls.filter((c) => c[2] !== 'GET');

const exec = (a: any, deps: MetaToolkitAudienceDeps) => executeMetaToolkitAudience('u1', { ...base, ...a }, deps) as Promise<any>;
const strip = (r: any) => JSON.parse(JSON.stringify(r));

describe('ENG-3272 audience preview shadow risk', () => {
  it('maps DELETE to irreversible delete and other writes to reversible targeting, no audience data', () => {
    expect(metaAudienceToCampaignChange('u1', 'act_111', 'DELETE', '502')).toEqual(
      { orgId: 'u1', provider: 'meta_ads', objectId: '111:audience:502', kind: 'delete', field: 'audience', value: null, reversible: false });
    expect(metaAudienceToCampaignChange('u1', '111', 'CREATE', undefined)).toEqual(
      { orgId: 'u1', provider: 'meta_ads', objectId: '111:audience:new', kind: 'targeting', field: 'audience', value: null, reversible: true });
  });

  it('classifies UPDATE / DELETE previews as high / reject and leaves the response unchanged', async () => {
    const seen: any[] = [];
    const shadow = (ch: any, cl: any) => { seen.push([ch.kind, ch.objectId, cl.risk, cl.decision]); };
    const upd = { action: 'UPDATE', audience_id: '501', params: { name: 'Buyers 2026' } };
    const withShadow = await exec(upd, makeDeps({ shadowClassify: shadow }).deps);
    const without = await exec(upd, makeDeps({ shadowClassify: () => undefined }).deps);
    expect(strip(withShadow)).toEqual(strip(without));
    await exec({ action: 'DELETE', audience_id: '502' }, makeDeps({ shadowClassify: shadow }).deps);
    expect(seen).toEqual([
      ['targeting', '111:audience:501', 'high', 'reject'],
      ['delete', '111:audience:502', 'high', 'reject'],
    ]);
  });

  it('swallows a throwing or rejecting classifier', async () => {
    const a = await exec({ action: 'DELETE', audience_id: '502' }, makeDeps({ shadowClassify: () => { throw new Error('boom'); } }).deps);
    const b = await exec({ action: 'DELETE', audience_id: '502' }, makeDeps({ shadowClassify: () => Promise.reject(new Error('boom')) }).deps);
    expect(a.preview_token).toBeTruthy();
    expect(b.preview_token).toBeTruthy();
  });

  it('emits nothing on confirm, preview mismatch, or reads', async () => {
    const shadow = jest.fn();
    const { deps } = makeDeps({ shadowClassify: shadow });
    const p = await exec({ action: 'DELETE', audience_id: '502' }, deps);
    shadow.mockClear();
    await exec({ action: 'DELETE', audience_id: '502', confirm: true, preview_token: 'bogus' }, deps);
    await exec({ action: 'DELETE', audience_id: '502', confirm: true, preview_token: p.preview_token }, deps);
    await exec({ action: 'GET', audience_id: '501' }, deps);
    expect(shadow).not.toHaveBeenCalled();
  });

  it('default emitter logs one campaign_change_risk_shadow line without the audience name', async () => {
    const spy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    await exec({ action: 'UPDATE', audience_id: '501', params: { name: 'Buyers 2026' } }, makeDeps().deps);
    const lines = spy.mock.calls.map((c) => { try { return JSON.parse(String(c[0])); } catch { return {}; } }).filter((l) => l.event === 'campaign_change_risk_shadow');
    expect(lines.map((l) => l.kind)).toEqual(['targeting']);
    expect(JSON.stringify(lines)).not.toContain('Buyers');
    spy.mockRestore();
  });
});
