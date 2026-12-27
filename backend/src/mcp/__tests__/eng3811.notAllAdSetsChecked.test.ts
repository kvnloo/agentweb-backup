/**
 * ENG-3811: deleting an audience can't be undone, so its preview never says that no ad set uses it when not every ad set
 * was read. A next page that Meta names without a cursor is read through its link.
 */
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeMetaToolkitAudience } from '../metaToolkitAudiences';
import { runMetaExperimentWriteTool } from '../metaToolkitExperimentWrites';

const NOW = 1_800_000_000_000;
const UNUSED = 'No ad sets in this account use it.';
const NOT_ALL = 'This ad account has too many ad sets to check them all for this audience.';
const link = (after?: string) => `https://graph.facebook.com/v25.0/act_111/adsets?limit=200${after ? `&after=${after}` : ''}`;
const adSet = (id: string, uses: boolean, status = 'ACTIVE') => ({
  id, name: `Set ${id}`, account_id: '111', status, effective_status: status,
  targeting: uses ? { custom_audiences: [{ id: '501' }] } : {},
});

/** `page` answers the ad set list for a cursor. */
function audience(page: (after: string | undefined) => any) {
  const graph = jest.fn(async (_u: string, _a: string, method: string, path: string, params: any): Promise<any> => {
    if (method === 'DELETE') return { success: true };
    if (path === '{account}/adsets') return page(params.after);
    if (path === '501' && params.fields !== 'id') return { id: '501', name: 'Buyers', subtype: 'CUSTOM', account_id: '111' };
    throw Object.assign(new Error('gone'), { metaError: { code: 100 } });
  });
  const deps: any = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
    graph, users: jest.fn(), previewAdSetUpdate: jest.fn(), dispatch: jest.fn(), shadowClassify: jest.fn(),
    secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(),
  };
  const run = (args: any) => executeMetaToolkitAudience('u1', { account_id: '111', audience_id: '501', action: 'DELETE', ...args }, deps) as Promise<any>;
  return { run, graph };
}

const endless = (rows: any[]) => (after?: string) => {
  const next = String(Number(after ?? 0) + 1);
  return { data: after ? [] : rows, paging: { cursors: { after: next }, next: link(next) } };
};

describe('ENG-3811 audience delete preview', () => {
  it('says that not every ad set was checked, and can still be confirmed', async () => {
    const { run, graph } = audience(endless([]));
    await expect(run({})).rejects.toThrow(`${NOT_ALL} Repeat with confirm_in_use=true only if the user accepts deleting it without that check.`);
    const preview = await run({ confirm_in_use: true });
    expect(preview.preview).toContain(NOT_ALL);
    expect(preview.preview).not.toContain(UNUSED);
    const done = await run({ confirm_in_use: true, confirm: true, preview_token: preview.preview_token });
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(graph.mock.calls.filter((c) => c[2] === 'DELETE')).toHaveLength(1);
  });

  it('lists the ad sets it did find next to that', async () => {
    const { run } = audience(endless([adSet('701', true)]));
    const { preview } = await run({ confirm_in_use: true });
    expect(preview).toContain('Used by 1 ad set(s): Set 701 (701, included, ACTIVE).');
    expect(preview).toContain(NOT_ALL);
  });

  it('a preview made when every ad set was read does not confirm a delete when they no longer all are', async () => {
    let page: (after?: string) => any = () => ({ data: [] });
    const { run, graph } = audience((after) => page(after));
    const preview = await run({ confirm_in_use: true });
    expect(preview.preview).toContain(UNUSED);
    page = endless([]);
    expect((await run({ confirm_in_use: true, confirm: true, preview_token: preview.preview_token })).status).toBe('PREVIEW_MISMATCH');
    expect(graph.mock.calls.some((c) => c[2] === 'DELETE')).toBe(false);
  });

  it('reads the next page when only its link has the cursor', async () => {
    const { run } = audience((after) => (after === 'p2' ? { data: [adSet('702', true)] } : { data: [adSet('701', false)], paging: { next: link('p2') } }));
    await expect(run({})).rejects.toThrow('is used by 1 active ad set(s): Set 702 (702, included)');
  });

  it.each<[string, { next: string; cursors?: { after: string } }]>([['no cursor at all', { next: link() }], ['the cursor just used', { next: link('p2'), cursors: { after: 'p2' } }]])(
    'a next page with %s means not every ad set was checked', async (_name, paging) => {
      const { run } = audience((after) => (after || !paging.cursors ? { data: [], paging } : { data: [], paging: { next: link('p2'), cursors: { after: 'p2' } } }));
      await expect(run({})).rejects.toThrow(NOT_ALL);
    });

  it('is unchanged when every ad set was read, also with a cursor on the last page', async () => {
    const { run } = audience((after) => (after ? { data: [adSet('702', false)], paging: { cursors: { after: 'end' } } } : { data: [adSet('701', false)], paging: { cursors: { after: 'p2' }, next: link('p2') } }));
    const { preview } = await run({});
    expect(preview).toContain(UNUSED);
    expect(preview).not.toContain(NOT_ALL);
  });
});

it('ENG-3811: a study on a page without a cursor still counts for the campaigns in it', async () => {
  const graph = jest.fn(async (_u: string, _a: string, _m: string, path: string, params: any): Promise<any> => {
    if (!path.endsWith('/ad_studies')) return { id: path, name: 'C', account_id: '111', effective_status: 'ACTIVE' };
    if (!params.after) return { data: [], paging: { next: link('p2') } };
    return { data: [{ id: '900', end_time: new Date(NOW + 864e5).toISOString(), cells: { data: [{ campaigns: { data: [{ id: '601' }] } }] } }] };
  });
  const deps: any = { graph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map() };
  const result: any = await runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u1', '111', { campaign_ids: ['601', '602'] }, deps);
  expect(result.campaigns.map((c: any) => c.eligible)).toEqual([false, true]);
});
