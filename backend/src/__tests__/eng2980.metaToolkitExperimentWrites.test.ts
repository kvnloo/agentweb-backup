jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
import { runMetaExperimentWriteTool, type MetaExperimentWriteDeps, isMetaExperimentWrite, metaExperimentWriteToCampaignChanges } from '../mcp/metaToolkitExperimentWrites';
import { ZOMA_META_PARITY_MATRIX } from '../mcp/zomaMetaParityMatrix';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const DAY = 86_400;
const iso = (s: number) => new Date(s * 1000).toISOString();

function makeDeps(opts: { foreignCampaign?: string; studies?: any[]; postError?: any; readBack?: (id: string) => any } = {}) {
  const posts: Array<{ path: string; params: Record<string, string> }> = [];
  const created: Record<string, any> = {};
  const graph = jest.fn(async (_u: string, _a: string, method: 'GET' | 'POST', path: string, params: Record<string, string>) => {
    if (method === 'POST') {
      if (opts.postError) throw opts.postError;
      posts.push({ path, params });
      const id = path === 'act_123/ad_studies' ? '900' : path;
      created[id] = {
        id, type: params.type ?? 'SPLIT_TEST', name: params.name ?? 'Old', description: params.description,
        start_time: params.start_time ? iso(Number(params.start_time)) : iso(NOW_S + DAY), end_time: params.end_time ? iso(Number(params.end_time)) : iso(NOW_S + 10 * DAY),
        cells: { data: params.cells ? JSON.parse(params.cells).map((c: any) => ({ name: c.name, treatment_percentage: c.treatment_percentage, campaigns: { data: c.campaigns.map((m: string) => ({ id: m })) } })) : [] },
      };
      return path === 'act_123/ad_studies' ? { id: '900' } : { success: true };
    }
    if (path === 'act_123/ad_studies') return { data: opts.studies ?? [{ id: '555', end_time: iso(NOW_S + 5 * DAY), cells: { data: [{ campaigns: { data: [{ id: '77' }] } }] } }] };
    if (opts.readBack && created[path]) return opts.readBack(path);
    if (created[path]) return created[path];
    if (path === '555') return { id: '555', type: 'SPLIT_TEST', name: 'Old', start_time: iso(NOW_S + DAY), end_time: iso(NOW_S + 10 * DAY) };
    if (path === '666') return { id: '666', type: 'LIFT', name: 'Lift' };
    return { id: path, name: `C${path}`, account_id: path === opts.foreignCampaign ? 'act_999' : 'act_123', effective_status: 'ACTIVE' };
  });
  const deps: MetaExperimentWriteDeps = { graph: graph as any, secret: () => 'test-secret', now: () => NOW_MS, consumedTokens: new Map(), tokenOutcomes: new Map() };
  return { deps, graph, posts };
}

const createArgs = {
  name: 'Creative test', end_time: NOW_S + 15 * DAY,
  cells: [{ name: 'A', treatment_percentage: 50, campaign_ids: ['11'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['12'] }],
};

describe('ENG-2980 experiment writes', () => {
  it('eligibility is read-only and reports campaigns already in a study', async () => {
    const { deps, posts } = makeDeps();
    expect(isMetaExperimentWrite('ads_experiment_check_eligibility')).toBe(false);
    const res: any = await runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u1', '123', { campaign_ids: ['11', '77'] }, deps);
    expect(res.eligible).toBe(false);
    expect(res.campaigns.find((c: any) => c.campaign_id === '77').reasons[0]).toMatch(/already in study 555/);
    expect(res.campaigns.find((c: any) => c.campaign_id === '11').eligible).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it('eligibility refuses a campaign from another account', async () => {
    const { deps } = makeDeps({ foreignCampaign: '12' });
    await expect(runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u1', '123', { campaign_ids: ['11', '12'] }, deps)).rejects.toThrow(/not in the selected ad account/);
  });

  it.each([['ads_experiment_abtest_create_test', 'SPLIT_TEST'], ['ads_experiment_lift_create_test', 'LIFT']] as const)(
    '%s previews the full spec, then creates on confirm and verifies by read-back', async (tool, type) => {
      const { deps, posts } = makeDeps();
      const preview: any = await runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, deps);
      expect(preview.status).toBe('PREVIEW');
      expect(preview.study_spec).toMatchObject({ type, start_time: NOW_S + DAY, cells: createArgs.cells });
      expect(preview.preview).toMatch(/cannot start before/);
      expect(posts).toHaveLength(0);
      const done: any = await runMetaExperimentWriteTool(tool, 'u1', '123', { ...createArgs, confirm: true, preview_token: preview.preview_token }, deps);
      expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '900' });
      expect(posts).toHaveLength(1);
      expect(posts[0].path).toBe('act_123/ad_studies');
      expect(posts[0].params).toMatchObject({ type, start_time: String(NOW_S + DAY) });
      expect(JSON.parse(posts[0].params.cells)[0]).toEqual({ name: 'A', treatment_percentage: 50, campaigns: ['11'] });
    });

  describe.each(['ads_experiment_abtest_create_test', 'ads_experiment_lift_create_test'] as const)('ENG-3812: %s and campaigns that cannot run', (tool) => {
    const withStatus = (status: Record<string, string>) => {
      const made = makeDeps();
      const read = made.deps.graph;
      made.deps.graph = async (...args) => {
        const node = await read(...args);
        return status[args[3]] ? { ...node, effective_status: status[args[3]] } : node;
      };
      return made;
    };

    it('refuses a deleted and an archived campaign before the preview', async () => {
      const { deps, posts } = withStatus({ 11: 'DELETED', 12: 'ARCHIVED' });
      await expect(runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, deps))
        .rejects.toThrow('11: Campaign is deleted. 12: Campaign is archived. Nothing was changed.');
      expect(posts).toHaveLength(0);
    });

    it('refuses a campaign that was archived after the preview', async () => {
      const status: Record<string, string> = {};
      const { deps, posts } = withStatus(status);
      const preview: any = await runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, deps);
      status['12'] = 'ARCHIVED';
      await expect(runMetaExperimentWriteTool(tool, 'u1', '123', { ...createArgs, confirm: true, preview_token: preview.preview_token }, deps))
        .rejects.toThrow('12: Campaign is archived. Nothing was changed.');
      expect(posts).toHaveLength(0);
    });

    it('still previews paused campaigns', async () => {
      const { deps } = withStatus({ 11: 'PAUSED', 12: 'PAUSED' });
      expect(await runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, deps)).toMatchObject({ status: 'PREVIEW' });
    });
  });

  // ENG-3802: a study was CONFIRMED on the names and percentages of its cells, whatever campaigns Meta had put in them.
  describe('compares the campaigns of every cell', () => {
    const cell = (name: string, ids?: string[], percentage = 50) => ({ name, treatment_percentage: percentage, ...(ids ? { campaigns: { data: ids.map((id) => ({ id })) } } : {}) });
    const createdAs = async (cells: any[], args: any = createArgs) => {
      const { deps, graph } = makeDeps({
        readBack: () => ({ id: '900', type: 'SPLIT_TEST', name: args.name, start_time: iso(NOW_S + DAY), end_time: iso(args.end_time), cells: { data: cells } }),
      });
      const run = (a: any) => runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', a, deps) as Promise<any>;
      const preview = await run(args);
      return { graph, done: await run({ ...args, confirm: true, preview_token: preview.preview_token }) };
    };

    it.each([
      ['no campaigns in one cell', [cell('A', ['11']), cell('B')], 'cells (B)'],
      ['swapped campaigns', [cell('A', ['12']), cell('B', ['11'])], 'cells (A, B)'],
      ['an extra campaign', [cell('A', ['11', '13']), cell('B', ['12'])], 'cells (A)'],
      ['another percentage', [cell('A', ['11'], 60), cell('B', ['12'], 40)], 'cells (A, B)'],
      ['an extra cell', [cell('A', ['11']), cell('B', ['12']), cell('C', ['13'])], 'cells'],
    ])('%s is a MISMATCH', async (_label, cells, differs) => {
      const { done } = await createdAs(cells);
      expect(done).toMatchObject({ success: false, verification: 'MISMATCH' });
      expect(done.message).toContain(`differs in: ${differs}. Check study 900`);
    });

    it('the order of cells and campaigns does not matter, and a big cell is asked for in full', async () => {
      const ids = Array.from({ length: 30 }, (_, i) => String(100 + i));
      const args = { ...createArgs, cells: [{ ...createArgs.cells[0], campaign_ids: ids }, createArgs.cells[1]] };
      const { done, graph } = await createdAs([cell('B', ['12']), cell('A', [...ids].reverse())], args);
      expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
      expect(graph.mock.calls[graph.mock.calls.length - 1][4].fields).toContain('campaigns.limit(500){id}');
    });
  });

  // ENG-3764: the default start used to be counted again on the confirm, so no confirm after the preview's own second matched.
  it.each([['ads_experiment_abtest_create_test', 61_500], ['ads_experiment_lift_create_test', 14 * 60_000]] as const)(
    '%s without a start_time is created on a confirm %i ms later, at the start the preview showed', async (tool, later) => {
      const { deps, posts } = makeDeps();
      const preview: any = await runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, { ...deps, now: () => NOW_MS + 700 });
      const done: any = await runMetaExperimentWriteTool(tool, 'u1', '123', { ...createArgs, confirm: true, preview_token: preview.preview_token }, { ...deps, now: () => NOW_MS + 700 + later });
      expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '900' });
      expect(posts).toHaveLength(1);
      expect(posts[0].params.start_time).toBe(String(preview.study_spec.start_time));
    });

  it('a token that is expired, for another user or with an altered time creates nothing, and the new preview starts 24 hours from now', async () => {
    const { deps, posts } = makeDeps();
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps);
    const [v, exp, mac] = preview.preview_token.split('.');
    const confirm = (user: string, token: string, now: number) => runMetaExperimentWriteTool('ads_experiment_abtest_create_test', user, '123', { ...createArgs, confirm: true, preview_token: token }, { ...deps, now: () => now }) as Promise<any>;
    const expired = await confirm('u1', preview.preview_token, NOW_MS + 16 * 60_000);
    expect(expired).toMatchObject({ status: 'PREVIEW_MISMATCH', study_spec: { start_time: NOW_S + 16 * 60 + DAY } });
    expect((await confirm('u2', preview.preview_token, NOW_MS + 5_000)).status).toBe('PREVIEW_MISMATCH');
    expect((await confirm('u1', `${v}.${Number(exp) + 3_000}.${mac}`, NOW_MS + 5_000)).status).toBe('PREVIEW_MISMATCH');
    expect(posts).toHaveLength(0);
  });

  it('the new preview after changed arguments can be confirmed too', async () => {
    const { deps, posts } = makeDeps();
    const at = (seconds: number, args: any) => runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', args, { ...deps, now: () => NOW_MS + seconds * 1000 }) as Promise<any>;
    const first = await at(0, createArgs);
    const changed = { ...createArgs, name: 'Other', confirm: true };
    const second = await at(60, { ...changed, preview_token: first.preview_token });
    expect(second).toMatchObject({ status: 'PREVIEW_MISMATCH', study_spec: { name: 'Other', start_time: NOW_S + 60 + DAY } });
    expect(second.preview).toContain(iso(NOW_S + 60 + DAY));
    expect(await at(120, { ...changed, preview_token: second.preview_token })).toMatchObject({ verification: 'CONFIRMED' });
    expect(posts.map((p) => p.params.start_time)).toEqual([String(NOW_S + 60 + DAY)]);
  });

  it('refuses a missing or invalid token and never posts', async () => {
    const { deps, posts } = makeDeps();
    const noToken: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', { ...createArgs, confirm: true }, deps);
    expect(noToken.status).toBe('PREVIEW_MISMATCH');
    const bad: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', { ...createArgs, confirm: true, preview_token: 'v1.9999999999999.x' }, deps);
    expect(bad.status).toBe('PREVIEW_MISMATCH');
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps);
    const changed: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', { ...createArgs, name: 'Other', confirm: true, preview_token: preview.preview_token }, deps);
    expect(changed.status).toBe('PREVIEW_MISMATCH');
    expect(posts).toHaveLength(0);
  });

  it('a used token replays the outcome instead of creating twice', async () => {
    const { deps, posts } = makeDeps();
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps);
    const args = { ...createArgs, confirm: true, preview_token: preview.preview_token };
    await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', args, deps);
    const again: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', args, deps);
    expect(again.replayed).toBe(true);
    expect(posts).toHaveLength(1);
  });

  it('refuses a start_time in the past, foreign campaigns and campaigns already in a study', async () => {
    const { deps } = makeDeps({ foreignCampaign: '12' });
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', { ...createArgs, start_time: NOW_S - 1 }, deps)).rejects.toThrow(/future/);
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps)).rejects.toThrow(/not in the selected ad account/);
    const { deps: d2 } = makeDeps();
    const busy = { ...createArgs, cells: [createArgs.cells[0], { name: 'B', treatment_percentage: 50, campaign_ids: ['77'] }] };
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', busy, d2)).rejects.toThrow(/already in a study: 77/);
  });

  it('update refuses a study id not owned by the account and a lift study', async () => {
    const { deps, posts } = makeDeps();
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', { study_id: '4242', name: 'X' }, deps)).rejects.toThrow(/not in the selected ad account/);
    const { deps: d2 } = makeDeps({ studies: [{ id: '666' }] });
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', { study_id: '666', name: 'X' }, d2)).rejects.toThrow(/not SPLIT_TEST/);
    expect(posts).toHaveLength(0);
  });

  it('update previews, applies on confirm and verifies by read-back', async () => {
    const { deps, posts } = makeDeps();
    const args = { study_id: '555', name: 'Renamed' };
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', args, deps);
    expect(preview.preview).toMatch(/"Old" -> "Renamed"/);
    const done: any = await runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '555' });
    expect(posts).toEqual([{ path: '555', params: { name: 'Renamed' } }]);
  });

  it('reports MISMATCH when the read-back differs', async () => {
    const { deps } = makeDeps({ readBack: (id) => ({ id, type: 'SPLIT_TEST', name: 'Wrong', cells: { data: [] } }) });
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps);
    const done: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', { ...createArgs, confirm: true, preview_token: preview.preview_token }, deps);
    expect(done).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(done.message).toMatch(/name/);
  });

  it('surfaces a Meta refusal through the error explainer', async () => {
    const err: any = new Error('Permissions error');
    err.metaError = { code: 200, message: 'Permissions error' };
    err.outcomeUnknown = false;
    const { deps } = makeDeps({ postError: err });
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps);
    const done: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', { ...createArgs, confirm: true, preview_token: preview.preview_token }, deps);
    expect(done).toMatchObject({ status: 'FAILED', success: false, errorCode: 'auth' }); // ENG-3635
    expect(done.message).toMatch(/Permissions error/);
    expect(done.verification).toBeUndefined();
  });

  it('parity matrix marks the four experiment tools covered', () => {
    for (const t of ['ads_experiment_check_eligibility', 'ads_experiment_abtest_create_test', 'ads_experiment_abtest_update_test', 'ads_experiment_lift_create_test']) {
      expect((ZOMA_META_PARITY_MATRIX as any[]).find((r) => r.metaTool === t)?.status).toBe('covered');
    }
  });
});

describe('ENG-3266 experiment preview risk shadow', () => {
  it('maps study cells and updates to risk-policy kinds', () => {
    const create = metaExperimentWriteToCampaignChanges('u1', '123', undefined, { type: 'LIFT', cells: [{ campaign_ids: ['11', '12'] }, { campaign_ids: ['12'] }] });
    expect(create.map((c) => [c.kind, c.objectId])).toEqual([['targeting', '123:campaign:11'], ['targeting', '123:campaign:12']]);
    const upd = metaExperimentWriteToCampaignChanges('u1', '123', '555', { name: 'N', end_time: 5 });
    expect(upd.map((c) => [c.kind, c.field])).toEqual([['targeting', 'schedule'], ['creative_copy_edit', 'name']]);
  });

  it('emits gated classification without changing the preview response', async () => {
    const shadow = jest.fn();
    const a = makeDeps(); const b = makeDeps();
    const withShadow: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, { ...a.deps, shadowClassify: shadow });
    const without: any = await runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, { ...b.deps, shadowClassify: () => undefined });
    expect(withShadow).toEqual(without);
    expect(shadow).toHaveBeenCalledTimes(2);
    for (const [ch, c] of shadow.mock.calls) { expect(ch.kind).toBe('targeting'); expect(c.decision).not.toBe('execute'); }
  });

  it('a throwing hook never breaks the preview, and confirm does not re-run it', async () => {
    const shadow = jest.fn(() => { throw new Error('boom'); });
    const { deps, posts } = makeDeps();
    const d = { ...deps, shadowClassify: shadow };
    const preview: any = await runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', { study_id: '555', name: 'New' }, d);
    expect(preview.preview_token).toBeTruthy();
    expect(shadow).toHaveBeenCalledTimes(1);
    await runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', { study_id: '555', name: 'New', confirm: true, preview_token: preview.preview_token }, d);
    expect(shadow).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(1);
  });
});

describe('ENG-3596 checks against the account\'s studies', () => {
  const study = (id: number, campaign: string) => ({ id: String(id), end_time: iso(NOW_S + 5 * DAY), cells: { data: [{ campaigns: { data: [{ id: campaign }] } }] } });
  /** 100 studies on page 1; campaign 11 is in study 2000 on page 2. */
  function twoPages(page2: () => any = () => ({ data: [study(2000, '11')] })) {
    const made = makeDeps();
    const base = made.graph.getMockImplementation()!;
    made.graph.mockImplementation(async (u, a, method, path, params) => {
      if (method !== 'GET' || path !== 'act_123/ad_studies') return base(u, a, method, path, params);
      if (params.after === 'p2') return page2();
      return { data: Array.from({ length: 100 }, (_, i) => study(1000 + i, String(5000 + i))), paging: { next: 'https://graph/next', cursors: { after: 'p2' } } };
    });
    return made;
  }

  it('eligibility finds a campaign in a study past the first 100', async () => {
    const { deps } = twoPages();
    const res: any = await runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u1', '123', { campaign_ids: ['11', '12'] }, deps);
    expect(res.campaigns.map((c: any) => [c.campaign_id, c.eligible, c.reasons])).toEqual([
      ['11', false, ['Campaign is already in study 2000.']],
      ['12', true, []],
    ]);
  });

  it.each(['ads_experiment_abtest_create_test', 'ads_experiment_lift_create_test'] as const)('%s refuses it before a preview', async (tool) => {
    const { deps, posts } = twoPages();
    await expect(runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, deps)).rejects.toThrow('Campaigns already in a study: 11. Nothing was changed.');
    expect(posts).toHaveLength(0);
  });

  it('refuses when a later page cannot be read', async () => {
    const { deps } = twoPages(() => { throw new Error('Meta request failed'); });
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u1', '123', createArgs, deps)).rejects.toThrow(/Could not read from Meta/);
  });

  // Study 555 runs from day 1 to day 10.
  it.each([
    ['start one day before the end', { start_time: NOW_S + 9 * DAY }, false],
    ['start after the end', { start_time: NOW_S + 11 * DAY }, false],
    ['start four days before the end', { start_time: NOW_S + 6 * DAY }, true],
    ['end two days after the start', { end_time: NOW_S + 3 * DAY }, false],
    ['end 20 days after the start', { end_time: NOW_S + 21 * DAY }, true],
  ])('an update that moves the %s', async (_label, change, allowed) => {
    const { deps } = makeDeps();
    const result = runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u1', '123', { study_id: '555', ...change }, deps);
    if (allowed) await expect(result).resolves.toMatchObject({ status: 'PREVIEW' });
    else await expect(result).rejects.toThrow('A study must run 4 to 90 days (end_time - start_time).');
  });
});

// ENG-3807: a study that was cancelled before its end_time kept its campaigns "already in study".
describe('ENG-3807 a cancelled study', () => {
  const study = (id: string, campaign: string, canceled?: boolean) => ({
    id, end_time: iso(NOW_S + 20 * DAY), ...(canceled ? { canceled_time: iso(NOW_S - DAY) } : {}), cells: { data: [{ campaigns: { data: [{ id: campaign }] } }] },
  });

  it('does not block its campaigns, and a study that still runs does', async () => {
    const { deps, graph } = makeDeps({ studies: [study('700', '11', true), study('701', '12', true), study('702', '12')] });
    const res: any = await runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u1', '123', { campaign_ids: ['11', '12'] }, deps);
    expect(res.campaigns.map((c: any) => [c.campaign_id, c.eligible, c.reasons])).toEqual([
      ['11', true, []],
      ['12', false, ['Campaign is already in study 702.']],
    ]);
    expect(graph.mock.calls.find((c) => c[3] === 'act_123/ad_studies')![4].fields).toContain('canceled_time');
  });

  it.each(['ads_experiment_abtest_create_test', 'ads_experiment_lift_create_test'] as const)('%s can use its campaigns again', async (tool) => {
    const { deps } = makeDeps({ studies: [study('700', '11', true)] });
    await expect(runMetaExperimentWriteTool(tool, 'u1', '123', createArgs, deps)).resolves.toMatchObject({ status: 'PREVIEW' });
  });
});
