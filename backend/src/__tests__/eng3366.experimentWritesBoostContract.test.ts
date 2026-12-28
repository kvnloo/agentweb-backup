// ENG-3366 (ENG-2912.ah): pure/mockable contract for Zoma Meta experiment writes and the IG boost.
// No network: every Graph call is a jest mock. Asserts guard (preview + token), PAUSED-by-default
// creation, validation, error normalization (4xx/5xx/rate-limit) and read-back verdicts.
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaExperimentWriteTool, type MetaExperimentWriteDeps } from '../mcp/metaToolkitExperimentWrites';
import { runMetaBoostTool, type MetaBoostDeps } from '../mcp/metaToolkitBoost';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const DAY = 86_400;
const isoS = (s: number) => new Date(s * 1000).toISOString();

// ---------------------------------------------------------------- experiment writes
interface ExpOpts { post?: (path: string, params: any) => any; readBack?: (spec: any) => any; studies?: any[]; campaignAccount?: string; status?: string }

function expDeps(opts: ExpOpts = {}) {
  const posts: Array<{ path: string; params: any }> = [];
  let lastPost: any = {};
  const graph = jest.fn(async (_u: string, _a: string, method: 'GET' | 'POST', path: string, params: any) => {
    if (method === 'POST') {
      posts.push({ path, params });
      lastPost = params;
      return opts.post ? opts.post(path, params) : { id: path.endsWith('ad_studies') ? '777' : path };
    }
    if (path === 'act_123/ad_studies') return { data: opts.studies ?? [{ id: '888', end_time: isoS(NOW_S + 30 * DAY), cells: { data: [] } }] };
    if (/^\d{4}$/.test(path)) return { id: path, name: `c${path}`, account_id: opts.campaignAccount ?? 'act_123', effective_status: opts.status ?? 'PAUSED' };
    if (path === '888' && params.fields.includes('cells') && posts.length === 0) {
      return { id: '888', name: 'Old', type: 'SPLIT_TEST', start_time: isoS(NOW_S + DAY), end_time: isoS(NOW_S + 20 * DAY) };
    }
    if (opts.readBack) return opts.readBack(lastPost);
    const cells = lastPost.cells ? JSON.parse(lastPost.cells).map((c: any) => ({ ...c, campaigns: { data: c.campaigns.map((id: string) => ({ id })) } })) : [];
    return {
      id: path, name: lastPost.name, type: lastPost.type ?? 'SPLIT_TEST', description: lastPost.description,
      start_time: lastPost.start_time ? isoS(Number(lastPost.start_time)) : undefined,
      end_time: lastPost.end_time ? isoS(Number(lastPost.end_time)) : undefined,
      cells: { data: cells },
    };
  });
  const deps: MetaExperimentWriteDeps = {
    graph: graph as any, secret: () => 'test-secret', now: () => NOW_MS,
    consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined,
  };
  return { deps, posts, graph };
}

const cells = [
  { name: 'A', treatment_percentage: 50, campaign_ids: ['1001'] },
  { name: 'B', treatment_percentage: 50, campaign_ids: ['1002'] },
];
const createArgs = { name: 'Study', end_time: NOW_S + 10 * DAY, cells };
const runExp = (tool: any, a: any, deps: MetaExperimentWriteDeps) => runMetaExperimentWriteTool(tool, 'u1', '123', a, deps) as Promise<any>;
const confirmExp = async (tool: any, a: any, deps: MetaExperimentWriteDeps) => {
  const p = await runExp(tool, a, deps);
  return runExp(tool, { ...a, confirm: true, preview_token: p.preview_token }, deps);
};

describe('ENG-3366 experiment writes: guard', () => {
  it.each(['ads_experiment_abtest_create_test', 'ads_experiment_lift_create_test'])('%s previews without POST and needs the token', async (tool) => {
    const { deps, posts } = expDeps();
    const p = await runExp(tool, createArgs, deps);
    expect(typeof p.preview_token).toBe('string');
    expect(posts).toHaveLength(0);
    const bad = await runExp(tool, { ...createArgs, confirm: true, preview_token: 'forged' }, deps);
    expect(bad.status).toBe('PREVIEW_MISMATCH');
    const noTok = await runExp(tool, { ...createArgs, confirm: true }, deps);
    expect(noTok.status).toBe('PREVIEW_MISMATCH');
    expect(posts).toHaveLength(0);
  });

  it('a created study cannot start before confirm (start_time defaults to the future)', async () => {
    const { deps, posts } = expDeps();
    const out = await confirmExp('ads_experiment_abtest_create_test', createArgs, deps);
    expect(out.verification).toBe('CONFIRMED');
    expect(Number(posts[0].params.start_time)).toBeGreaterThan(NOW_S);
    expect(posts[0].params.type).toBe('SPLIT_TEST');
  });

  it('lift create posts type LIFT and a token is single use', async () => {
    const { deps, posts } = expDeps();
    const p = await runExp('ads_experiment_lift_create_test', createArgs, deps);
    const c = { ...createArgs, confirm: true, preview_token: p.preview_token };
    const first = await runExp('ads_experiment_lift_create_test', c, deps);
    const second = await runExp('ads_experiment_lift_create_test', c, deps);
    expect(posts).toHaveLength(1);
    expect(posts[0].params.type).toBe('LIFT');
    expect(second).toMatchObject({ ...first, replayed: true });
  });

  it('update previews then confirms against the owned study', async () => {
    const { deps, posts } = expDeps();
    const out = await confirmExp('ads_experiment_abtest_update_test', { study_id: '888', name: 'New' }, deps);
    expect(posts).toEqual([{ path: '888', params: { name: 'New' } }]);
    expect(out.verification).toBe('CONFIRMED');
  });
});

describe('ENG-3366 experiment writes: validation and eligibility', () => {
  it.each([
    ['cells not summing to 100', { ...createArgs, cells: [{ ...cells[0], treatment_percentage: 40 }, cells[1]] }],
    ['one cell', { ...createArgs, cells: [cells[0]] }],
    ['duplicate campaign', { ...createArgs, cells: [cells[0], { ...cells[1], campaign_ids: ['1001'] }] }],
    ['past start', { ...createArgs, start_time: NOW_S - 1 }],
    ['too short', { ...createArgs, end_time: NOW_S + DAY + 60 }],
    ['unknown key', { ...createArgs, status: 'ACTIVE' }],
    ['empty name', { ...createArgs, name: ' ' }],
  ])('refuses %s with no POST', async (_l, a) => {
    const { deps, posts } = expDeps();
    await expect(runExp('ads_experiment_abtest_create_test', a, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(posts).toHaveLength(0);
  });

  it('refuses campaigns from another ad account', async () => {
    const { deps } = expDeps({ campaignAccount: 'act_999' });
    await expect(runExp('ads_experiment_abtest_create_test', createArgs, deps)).rejects.toThrow(/not in the selected ad account/);
  });

  it('refuses updating a study not on the account and empty updates', async () => {
    const { deps } = expDeps({ studies: [] });
    await expect(runExp('ads_experiment_abtest_update_test', { study_id: '888', name: 'x' }, deps)).rejects.toThrow(/not in the selected ad account/);
    const ok = expDeps();
    await expect(runExp('ads_experiment_abtest_update_test', { study_id: '888' }, ok.deps)).rejects.toThrow(/Nothing to update/);
  });

  it('eligibility flags archived and busy campaigns and needs 2 cells', async () => {
    const busy = expDeps({ status: 'ARCHIVED', studies: [{ id: '888', end_time: isoS(NOW_S + DAY), cells: { data: [{ campaigns: { data: [{ id: '1001' }] } }] } }] });
    const out = await runExp('ads_experiment_check_eligibility', { campaign_ids: ['1001'] }, busy.deps);
    expect(out.eligible).toBe(false);
    expect(out.reasons.join(' ')).toMatch(/archived.*already in study 888.*at least 2 cells/s);
    const ok = expDeps();
    expect((await runExp('ads_experiment_check_eligibility', { campaign_ids: ['1001', '1002'] }, ok.deps)).eligible).toBe(true);
    await expect(runExp('ads_experiment_check_eligibility', { campaign_ids: ['x'] }, ok.deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });
});

describe('ENG-3366 experiment writes: Meta error normalization and read-back', () => {
  const metaErr = (code: number, message: string) => Object.assign(new Error(message), { metaError: { code, message } });

  it.each([
    ['4xx invalid parameter', metaErr(100, 'Invalid parameter')],
    ['rate limit', metaErr(17, 'User request limit reached')],
  ])('definite %s -> FAILED, no credentials, nothing changed', async (_l, err) => {
    const { deps } = expDeps({ post: () => { throw err; } });
    const out = await confirmExp('ads_experiment_abtest_create_test', createArgs, deps);
    expect(out).toMatchObject({ status: 'FAILED', success: false });
    expect(out.message).toMatch(/Meta refused it; nothing was changed/);
    expect(out.message).not.toMatch(/access_token/);
  });

  it('5xx / transport failure without metaError -> UNCONFIRMED', async () => {
    const { deps } = expDeps({ post: () => { throw new Error('503 Service Unavailable'); } });
    const out = await confirmExp('ads_experiment_abtest_create_test', createArgs, deps);
    expect(out).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });

  it('read failure before preview is a refusal, never a write', async () => {
    const { deps, graph, posts } = expDeps();
    graph.mockImplementationOnce(async () => { throw metaErr(190, 'Invalid OAuth access token'); });
    await expect(runExp('ads_experiment_abtest_create_test', createArgs, deps)).rejects.toThrow(/Could not read from Meta.*Nothing was changed/);
    expect(posts).toHaveLength(0);
  });

  it('read-back differing -> MISMATCH; read-back throwing -> UNCONFIRMED; no id -> UNCONFIRMED', async () => {
    const mm = expDeps({ readBack: (p) => ({ name: 'Other', type: p.type, cells: { data: JSON.parse(p.cells) } }) });
    const a = await confirmExp('ads_experiment_abtest_create_test', createArgs, mm.deps);
    expect(a.verification).toBe('MISMATCH');
    expect(a.message).toMatch(/name/);
    const un = expDeps({ readBack: () => { throw new Error('boom'); } });
    expect((await confirmExp('ads_experiment_abtest_create_test', createArgs, un.deps)).verification).toBe('UNCONFIRMED');
    const noId = expDeps({ post: () => ({}) });
    expect((await confirmExp('ads_experiment_abtest_create_test', createArgs, noId.deps))).toMatchObject({ verification: 'UNCONFIRMED', id: null });
  });
});

// ---------------------------------------------------------------- boost
interface BoostOpts { dispatch?: (d: any) => any; readBack?: (entity: string, id: string) => any; readGraphError?: any }

function boostDeps(opts: BoostOpts = {}) {
  const dispatched: any[] = [];
  const ids: Record<string, string> = { CAMPAIGN: '1001', AD_SET: '2001', AD: '4001' };
  const deps: MetaBoostDeps = {
    assertReady: async () => undefined,
    listAccounts: async () => ([{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x', granted_scopes: ['ads_management', 'ads_read'] } }]) as any,
    readGraph: (async (_u: string, _a: string, path: string) => {
      if (opts.readGraphError) throw opts.readGraphError;
      if (path === 'act_123/instagram_accounts') return { data: [{ id: '555' }] };
      if (path === 'act_123/promote_pages') return { data: [{ id: '777' }] };
      if (path === '555/media') return { data: [{ id: '9001' }] };
      throw new Error(`unexpected ${path}`);
    }) as any,
    previewMoney: async (_u, _a, p) => ({ params: { daily_budget: Math.round(p.daily_budget * 100) }, currency: 'USD', confirmation: '' }),
    preview: (async (_u: string, entity: string, action: string, accountId: string, campaignId?: string, adSetId?: string, _ad?: string, params?: any) => (
      { awaitingUserConfirmation: true, summary: entity, metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: campaignId, ad_set_id: adSetId, params } }
    )) as any,
    dispatch: (async (_u: string, d: any) => {
      if (opts.dispatch) { const r = opts.dispatch(d); if (r) return r; }
      dispatched.push(d);
      return { result: { success: true }, createdId: ids[d.entity_type] };
    }) as any,
    createCreative: async () => ({ id: '3001' }),
    readBack: (async (_u: string, _a: string, entity: string, id: string) => (
      opts.readBack ? opts.readBack(entity, id) : { id, status: 'PAUSED', ...(entity === 'AD_SET' ? { daily_budget: '2000', campaign_id: '1001' } : {}) }
    )) as any,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret', now: () => NOW_MS,
    consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined,
  };
  return { deps, dispatched };
}

const boostArgs = { ig_account_id: '555', ig_media_id: '9001', page_id: '777', daily_budget: 20, countries: ['US'] };
const runBoost = (a: any, deps: MetaBoostDeps) => runMetaBoostTool('ads_boost_ig_post', 'u1', '123', a, deps) as Promise<any>;
const confirmBoost = async (deps: MetaBoostDeps) => {
  const p = await runBoost(boostArgs, deps);
  return runBoost({ ...boostArgs, confirm: true, preview_token: p.preview_token }, deps);
};

describe('ENG-3366 ads_boost_ig_post contract', () => {
  it('preview dispatches nothing; forged token dispatches nothing', async () => {
    const { deps, dispatched } = boostDeps();
    const p = await runBoost(boostArgs, deps);
    expect(typeof p.preview_token).toBe('string');
    expect((await runBoost({ ...boostArgs, confirm: true, preview_token: 'forged' }, deps)).status).toBe('PREVIEW_MISMATCH');
    expect(dispatched).toHaveLength(0);
  });

  it('confirm creates campaign, ad set and ad all PAUSED and read-back CONFIRMED', async () => {
    const { deps, dispatched } = boostDeps();
    const out = await confirmBoost(deps);
    expect(dispatched.map((d) => [d.entity_type, d.params.status])).toEqual([['CAMPAIGN', 'PAUSED'], ['AD_SET', 'PAUSED'], ['AD', 'PAUSED']]);
    expect(out).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });

  it('refuses a status argument and invalid budget before any read', async () => {
    const { deps } = boostDeps();
    await expect(runBoost({ ...boostArgs, status: 'ACTIVE' }, deps)).rejects.toThrow(/always created PAUSED/);
    await expect(runBoost({ ...boostArgs, daily_budget: -5 }, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });

  it('read errors normalize to a refusal', async () => {
    const { deps } = boostDeps({ readGraphError: new Error('(#17) User request limit reached') });
    await expect(runBoost(boostArgs, deps)).rejects.toThrow(/Could not read from Meta.*Nothing was changed/);
  });

  it('4xx at campaign -> FAILED nothing created; 5xx/transport at ad set -> UNCONFIRMED with leftovers', async () => {
    const refused = boostDeps({ dispatch: (d) => (d.entity_type === 'CAMPAIGN' ? { result: { success: false, error: 'Invalid parameter', code: 100 } } : null) });
    const a = await confirmBoost(refused.deps);
    expect(a).toMatchObject({ status: 'FAILED', success: false, id: null });
    const hung = boostDeps({ dispatch: (d) => { if (d.entity_type === 'AD_SET') throw new Error('502 Bad Gateway'); return null; } });
    const b = await confirmBoost(hung.deps);
    expect(b).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: '1001' });
    expect(b.message).toMatch(/left PAUSED/);
  });

  it('read-back showing ACTIVE -> MISMATCH, never success', async () => {
    const { deps } = boostDeps({ readBack: (entity, id) => ({ id, status: entity === 'AD' ? 'ACTIVE' : 'PAUSED', ...(entity === 'AD_SET' ? { daily_budget: '2000', campaign_id: '1001' } : {}) }) });
    const out = await confirmBoost(deps);
    expect(out).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(out.message).toMatch(/ad status ACTIVE/);
  });
});
