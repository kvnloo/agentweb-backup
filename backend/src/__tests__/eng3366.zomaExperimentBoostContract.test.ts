// ENG-3366 (ENG-2912.ah): contract tests for the Zoma Meta experiment writes and ads_boost_ig_post.
// Fills the gaps left by eng2980/eng3033: guard-before-write for every write tool, the
// inert-by-default invariant (studies cannot start before confirm, boosts are PAUSED),
// 4xx / 5xx / rate-limit normalization and every read-back verdict. Pure: every Graph call is mocked.
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaExperimentWriteTool, type MetaExperimentWriteDeps } from '../mcp/metaToolkitExperimentWrites';
import { runMetaBoostTool, type MetaBoostDeps } from '../mcp/metaToolkitBoost';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const DAY = 86_400;
const iso = (s: number) => new Date(s * 1000).toISOString();

const metaErr = (code: number, message: string, outcomeUnknown?: boolean) => {
  const e: any = new Error(message);
  e.metaError = { code, message };
  if (outcomeUnknown !== undefined) e.outcomeUnknown = outcomeUnknown;
  return e;
};

// ---------- experiment writes ----------

interface ExpOpts { postError?: any; postResult?: any; readBack?: (id: string, stored: any) => any; readBackError?: any; getError?: any }

function expDeps(opts: ExpOpts = {}) {
  const posts: Array<{ path: string; params: Record<string, string> }> = [];
  const stored: Record<string, any> = {};
  const graph = jest.fn(async (_u: string, _a: string, method: 'GET' | 'POST', path: string, params: Record<string, string>) => {
    if (method === 'POST') {
      posts.push({ path, params });
      if (opts.postError) throw opts.postError;
      const id = path === 'act_123/ad_studies' ? '900' : path;
      stored[id] = {
        id, type: params.type ?? 'SPLIT_TEST', name: params.name ?? 'Old', description: params.description,
        start_time: iso(Number(params.start_time ?? NOW_S + DAY)), end_time: iso(Number(params.end_time ?? NOW_S + 10 * DAY)),
        cells: { data: params.cells ? JSON.parse(params.cells).map((c: any) => ({ name: c.name, treatment_percentage: c.treatment_percentage, campaigns: { data: (c.campaigns ?? []).map((id: string) => ({ id })) } })) : [] },
      };
      if (opts.postResult !== undefined) return opts.postResult;
      return path === 'act_123/ad_studies' ? { id: '900' } : { success: true };
    }
    if (opts.getError) throw opts.getError;
    if (path === 'act_123/ad_studies') return { data: [{ id: '555', end_time: iso(NOW_S + 5 * DAY), cells: { data: [] } }] };
    if (stored[path]) {
      if (opts.readBackError) throw opts.readBackError;
      return opts.readBack ? opts.readBack(path, stored[path]) : stored[path];
    }
    if (path === '555') return { id: '555', type: 'SPLIT_TEST', name: 'Old', start_time: iso(NOW_S + DAY), end_time: iso(NOW_S + 10 * DAY) };
    return { id: path, name: `C${path}`, account_id: 'act_123', effective_status: 'ACTIVE' };
  });
  const deps: MetaExperimentWriteDeps = { graph: graph as any, secret: () => 'test-secret', now: () => NOW_MS, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined };
  return { deps, posts };
}

const cells = [{ name: 'A', treatment_percentage: 50, campaign_ids: ['11'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['12'] }];
const createArgs = { name: 'Creative test', end_time: NOW_S + 15 * DAY, cells };
const updateArgs = { study_id: '555', name: 'Renamed' };
const WRITES = [
  ['ads_experiment_abtest_create_test', createArgs],
  ['ads_experiment_lift_create_test', createArgs],
  ['ads_experiment_abtest_update_test', updateArgs],
] as const;

const expRun = (tool: any, a: any, deps: MetaExperimentWriteDeps) => runMetaExperimentWriteTool(tool, 'u1', '123', a, deps) as Promise<any>;
const expConfirm = async (tool: any, a: any, deps: MetaExperimentWriteDeps) => {
  const preview = await expRun(tool, a, deps);
  return expRun(tool, { ...a, confirm: true, preview_token: preview.preview_token }, deps);
};

describe('ENG-3366 experiment writes contract', () => {
  it.each(WRITES)('%s: zomaWriteGuard — preview, then no write without a matching token', async (tool, a) => {
    const { deps, posts } = expDeps();
    const preview = await expRun(tool, a, deps);
    expect(preview.status).toBe('PREVIEW');
    expect(typeof preview.preview_token).toBe('string');
    for (const bad of [undefined, 'forged', `${preview.preview_token}x`]) {
      const res = await expRun(tool, { ...a, confirm: true, preview_token: bad }, deps);
      expect(res.status).toBe('PREVIEW_MISMATCH');
    }
    // Changing the previewed arguments invalidates the token.
    const changed = await expRun(tool, { ...a, name: 'Other', confirm: true, preview_token: preview.preview_token }, deps);
    expect(changed.status).toBe('PREVIEW_MISMATCH');
    expect(posts).toHaveLength(0);
  });

  it.each(['ads_experiment_abtest_create_test', 'ads_experiment_lift_create_test'] as const)(
    '%s: a created study is inert by default — start_time defaults to +24h and a past start is refused', async (tool) => {
      const { deps, posts } = expDeps();
      const done = await expConfirm(tool, createArgs, deps);
      expect(done.verification).toBe('CONFIRMED');
      expect(Number(posts[0].params.start_time)).toBe(NOW_S + DAY);
      await expect(expRun(tool, { ...createArgs, start_time: NOW_S }, deps)).rejects.toThrow(/must be in the future/);
    });

  it.each([
    ['cells sum not 100', { cells: [{ ...cells[0], treatment_percentage: 40 }, cells[1]] }, /sum to 100/],
    ['one cell only', { cells: [cells[0]] }, /2 to 5 cells/],
    ['campaign in two cells', { cells: [cells[0], { ...cells[1], campaign_ids: ['11'] }] }, /more than one cell/],
    ['non-numeric campaign id', { cells: [cells[0], { ...cells[1], campaign_ids: ['abc'] }] }, /numeric Meta campaign ids/],
    ['duration under 4 days', { end_time: NOW_S + DAY + 2 * DAY }, /4 to 90 days/],
    ['duration over 90 days', { end_time: NOW_S + DAY + 91 * DAY }, /4 to 90 days/],
    ['missing name', { name: '' }, /name is required/],
    ['unknown key', { status: 'ACTIVE' }, /Not allowed: status/],
  ])('create rejects invalid parameters before any write: %s', async (_label, patch, msg) => {
    const { deps, posts } = expDeps();
    await expect(expRun('ads_experiment_abtest_create_test', { ...createArgs, ...patch }, deps)).rejects.toThrow(msg);
    expect(posts).toHaveLength(0);
  });

  it('update rejects a non-numeric study id and an empty update', async () => {
    const { deps, posts } = expDeps();
    await expect(expRun('ads_experiment_abtest_update_test', { study_id: 'x1' }, deps)).rejects.toThrow(/numeric string/);
    await expect(expRun('ads_experiment_abtest_update_test', { study_id: '555' }, deps)).rejects.toThrow(/Nothing to update/);
    expect(posts).toHaveLength(0);
  });

  it('eligibility validates campaign_ids and needs at least two cells of campaigns', async () => {
    const { deps } = expDeps();
    await expect(expRun('ads_experiment_check_eligibility', { campaign_ids: [] }, deps)).rejects.toThrow(/1 to 50/);
    await expect(expRun('ads_experiment_check_eligibility', { campaign_ids: Array.from({ length: 51 }, (_, i) => String(i + 1)) }, deps)).rejects.toThrow(/1 to 50/);
    const one = await expRun('ads_experiment_check_eligibility', { campaign_ids: ['11'] }, deps);
    expect(one.eligible).toBe(false);
    expect(one.reasons.join(' ')).toMatch(/at least 2 cells/);
  });

  it('a read failure (rate limit) is a structured refusal with no write', async () => {
    const { deps, posts } = expDeps({ getError: metaErr(17, 'User request limit reached') });
    await expect(expRun('ads_experiment_abtest_create_test', createArgs, deps)).rejects.toThrow(/Could not read from Meta: User request limit reached.*Nothing was changed/);
    expect(posts).toHaveLength(0);
  });

  it.each([
    ['4xx invalid parameter', metaErr(100, 'Invalid parameter', false), 'FAILED'],
    ['rate limit (definite refusal)', metaErr(613, 'Calls to this api have exceeded the rate limit', false), 'FAILED'],
    ['5xx with unknown outcome', metaErr(2, 'Service temporarily unavailable', true), 'UNCONFIRMED'],
    ['transport failure (no metaError)', new Error('socket hang up'), 'UNCONFIRMED'],
  ])('write error normalization: %s', async (_label, err, expected) => {
    const { deps } = expDeps({ postError: err });
    const done = await expConfirm('ads_experiment_abtest_create_test', createArgs, deps);
    expect(done.success).toBe(false);
    if (expected === 'FAILED') {
      expect(done.status).toBe('FAILED');
      expect(done.verification).toBeUndefined();
      expect(done.message).toMatch(/Meta refused it; nothing was changed/);
    } else {
      expect(done.verification).toBe('UNCONFIRMED');
      expect(done.message).toMatch(/^UNCONFIRMED/);
    }
    expect(done.message).not.toMatch(/access_token|test-secret/);
  });

  it('read-back verdicts: CONFIRMED, MISMATCH (type, cells), UNCONFIRMED (no id, failed read)', async () => {
    const lift = await expConfirm('ads_experiment_lift_create_test', createArgs, expDeps().deps);
    expect(lift).toMatchObject({ success: true, verification: 'CONFIRMED', id: '900' });

    const wrongType = await expConfirm('ads_experiment_lift_create_test', createArgs, expDeps({ readBack: (_id, s) => ({ ...s, type: 'SPLIT_TEST' }) }).deps);
    expect(wrongType).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(wrongType.message).toMatch(/type/);

    const wrongCells = await expConfirm('ads_experiment_abtest_create_test', createArgs, expDeps({ readBack: (_id, s) => ({ ...s, cells: { data: [{ name: 'A', treatment_percentage: 90 }, { name: 'B', treatment_percentage: 10 }] } }) }).deps);
    expect(wrongCells).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(wrongCells.message).toMatch(/cells/);

    const noId = await expConfirm('ads_experiment_abtest_create_test', createArgs, expDeps({ postResult: {} }).deps);
    expect(noId).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: null });

    const readFail = await expConfirm('ads_experiment_abtest_update_test', updateArgs, expDeps({ readBackError: new Error('timeout') }).deps);
    expect(readFail).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: '555' });
  });
});

// ---------- ads_boost_ig_post ----------

interface BoostOpts { readError?: any; dispatchResult?: (entity: string) => any; readBack?: (entity: string, id: string) => any; readBackError?: any }

function boostDeps(opts: BoostOpts = {}) {
  const dispatched: any[] = [];
  const previews: any[] = [];
  const ids: Record<string, string> = { CAMPAIGN: '1001', AD_SET: '2001', AD: '4001' };
  const deps: MetaBoostDeps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x', granted_scopes: ['ads_management'] } }] as any,
    readGraph: async (_u, _a, path) => {
      if (opts.readError) throw opts.readError;
      if (path === 'act_123/instagram_accounts') return { data: [{ id: '555', username: 'shop' }] };
      if (path === 'act_123/promote_pages') return { data: [{ id: '777', name: 'Shop' }] };
      if (path === '555/media') return { data: [{ id: '9001', permalink: 'https://instagram.com/p/x' }] };
      throw new Error(`unexpected read ${path}`);
    },
    previewMoney: async (_u, _a, p) => ({ params: { daily_budget: Math.round(p.daily_budget * 100) }, confirmation: ` ${p.daily_budget}` }),
    preview: async (_u, entity, action, accountId, campaignId, adSetId, _ad, params) => {
      previews.push({ entity, params });
      return { awaitingUserConfirmation: true, metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: campaignId, ad_set_id: adSetId, params } };
    },
    dispatch: async (_u, d) => {
      dispatched.push(d);
      const custom = opts.dispatchResult?.(d.entity_type);
      if (custom instanceof Error) throw custom;
      if (custom) return custom;
      return { result: { success: true }, createdId: ids[d.entity_type] };
    },
    createCreative: async () => ({ id: '3001' }),
    readBack: async (_u, _a, entity, id) => {
      if (opts.readBackError) throw opts.readBackError;
      return opts.readBack ? opts.readBack(entity, id) : { id, status: 'PAUSED', ...(entity === 'AD_SET' ? { daily_budget: '2000', campaign_id: '1001' } : {}) };
    },
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW_MS,
    consumedTokens: new Map(),
    tokenOutcomes: new Map(),
    shadowClassify: () => undefined,
  };
  return { deps, dispatched, previews };
}

const boostArgs = { ig_account_id: '555', ig_media_id: '9001', page_id: '777', daily_budget: 20, countries: ['US'] };
const boostRun = (a: any, deps: MetaBoostDeps) => runMetaBoostTool('ads_boost_ig_post', 'u1', '123', a, deps) as Promise<any>;
const boostConfirm = async (deps: MetaBoostDeps, a: any = boostArgs) => {
  const preview = await boostRun(a, deps);
  return boostRun({ ...a, confirm: true, preview_token: preview.preview_token }, deps);
};

describe('ENG-3366 ads_boost_ig_post contract', () => {
  it('zomaWriteGuard: preview dispatches nothing; a bad token dispatches nothing', async () => {
    const { deps, dispatched } = boostDeps();
    const preview = await boostRun(boostArgs, deps);
    expect(preview.status).toBe('PREVIEW');
    expect(preview.preview).toMatch(/PAUSED/);
    for (const bad of [undefined, 'forged']) {
      expect((await boostRun({ ...boostArgs, confirm: true, preview_token: bad }, deps)).status).toBe('PREVIEW_MISMATCH');
    }
    expect((await boostRun({ ...boostArgs, daily_budget: 21, confirm: true, preview_token: preview.preview_token }, deps)).status).toBe('PREVIEW_MISMATCH');
    expect(dispatched).toHaveLength(0);
  });

  it('every created entity defaults to PAUSED and the read-back confirms it', async () => {
    const { deps, dispatched, previews } = boostDeps();
    const done = await boostConfirm(deps);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '4001' });
    expect(dispatched.map((d) => d.entity_type)).toEqual(['CAMPAIGN', 'AD_SET', 'AD']);
    for (const d of dispatched) expect(d.params.status).toBe('PAUSED');
    for (const p of previews) expect(p.params.status).toBe('PAUSED');
  });

  it.each([
    ['status', { status: 'ACTIVE' }, /Not allowed: status/],
    ['bad id', { ig_media_id: 'abc' }, /numeric id string/],
    ['zero budget', { daily_budget: 0 }, /positive number/],
    ['lowercase country', { countries: ['us'] }, /ISO country codes/],
    ['age inverted', { age_min: 40, age_max: 30 }, /age_min <= age_max/],
    ['duration 91', { duration_days: 91 }, /from 1 to 90/],
  ])('rejects invalid parameters before any read or write: %s', async (_l, patch, msg) => {
    const { deps, dispatched } = boostDeps();
    await expect(boostRun({ ...boostArgs, ...patch }, deps)).rejects.toThrow(msg);
    expect(dispatched).toHaveLength(0);
  });

  it('a rate-limited ownership read is a structured refusal with nothing created', async () => {
    const { deps, dispatched } = boostDeps({ readError: metaErr(4, 'Application request limit reached') });
    await expect(boostRun(boostArgs, deps)).rejects.toThrow(/Could not read from Meta: Application request limit reached\. Nothing was changed/);
    expect(dispatched).toHaveLength(0);
  });

  it.each([
    ['4xx refusal of the campaign', () => ({ result: { success: false, error: 'Invalid parameter' } }), 'FAILED'],
    ['throttled campaign', () => ({ result: { success: false, throttled: true, error: 'rate limited' } }), 'FAILED'],
    ['5xx transport failure', () => new Error('502 Bad Gateway'), 'UNCONFIRMED'],
  ])('dispatch error normalization: %s', async (_l, fn, expected) => {
    const { deps } = boostDeps({ dispatchResult: (e) => (e === 'CAMPAIGN' ? fn() : undefined) });
    const done = await boostConfirm(deps);
    expect(done.success).toBe(false);
    if (expected === 'FAILED') {
      expect(done).toMatchObject({ status: 'FAILED', id: null });
      expect(done.message).toMatch(/Nothing was created/);
    } else {
      expect(done.verification).toBe('UNCONFIRMED');
      expect(done.message).toMatch(/^UNCONFIRMED/);
    }
  });

  it('read-back verdicts: MISMATCH on an ACTIVE entity or wrong budget, UNCONFIRMED on a failed read', async () => {
    const active = await boostConfirm(boostDeps({ readBack: (e, id) => ({ id, status: e === 'AD' ? 'ACTIVE' : 'PAUSED', ...(e === 'AD_SET' ? { daily_budget: '2000' } : {}) }) }).deps);
    expect(active).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(active.message).toMatch(/ad status ACTIVE/);

    const budget = await boostConfirm(boostDeps({ readBack: (e, id) => ({ id, status: 'PAUSED', ...(e === 'AD_SET' ? { daily_budget: '9999' } : {}) }) }).deps);
    expect(budget).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(budget.message).toMatch(/daily_budget/);

    const failed = await boostConfirm(boostDeps({ readBackError: new Error('timeout') }).deps);
    expect(failed).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });
});
