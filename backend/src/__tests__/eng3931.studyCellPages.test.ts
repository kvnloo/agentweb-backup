/** ENG-3931: Meta returns 25 entries of a nested list unless the request sets a limit; the faked Meta here does the same. */
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
import { runMetaExperimentWriteTool, type MetaExperimentWriteDeps } from '../mcp/metaToolkitExperimentWrites';
import { executeExperimentRead } from '../mcp/metaToolkitExperiments';

const NOW_S = 1_800_000_000;
const DAY = 86_400;
const ids = Array.from({ length: 40 }, (_, i) => String(1001 + i));
const nested = (fields: string, edge: string) => {
  const asked = new RegExp(`\\b${edge}(?:\\.limit\\((\\d+)\\))?`).exec(fields);
  return asked ? { [edge]: { data: ids.slice(0, Number(asked[1] ?? 25)).map((id) => ({ id })) } } : {};
};
const study = (fields: string) => ({
  id: '555', type: 'SPLIT_TEST', end_time: new Date((NOW_S + 5 * DAY) * 1000).toISOString(),
  cells: { data: [{ id: '1', ...nested(fields, 'campaigns'), ...nested(fields, 'adsets') }] },
});

function makeDeps() {
  const posts: string[] = [];
  const deps: MetaExperimentWriteDeps = {
    graph: async (_user, _account, method, path, params) => {
      if (method === 'POST') { posts.push(path); return { id: '900' }; }
      if (path === 'act_123/ad_studies') return { data: [study(params.fields)] };
      return { id: path, name: `C${path}`, account_id: '123', effective_status: 'ACTIVE' };
    },
    secret: () => 'test-secret', now: () => NOW_S * 1000, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined,
  };
  return { deps, posts };
}

describe('ENG-3931: every campaign of a study cell counts', () => {
  it.each(['1001', '1025', '1026', '1040'])('campaign %s of a cell with 40 is not eligible for another study', async (id) => {
    const answer: any = await runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u1', '123', { campaign_ids: [id, '77'] }, makeDeps().deps);
    expect(answer.campaigns).toEqual([
      expect.objectContaining({ campaign_id: id, eligible: false, reasons: ['Campaign is already in study 555.'] }),
      expect.objectContaining({ campaign_id: '77', eligible: true, reasons: [] }),
    ]);
  });

  it.each(['ads_experiment_abtest_create_test', 'ads_experiment_lift_create_test'] as const)('%s refuses campaign 40 of a running cell before the preview', async (tool) => {
    const { deps, posts } = makeDeps();
    const cell = (name: string, id: string) => ({ name, treatment_percentage: 50, campaign_ids: [id] });
    await expect(runMetaExperimentWriteTool(tool, 'u1', '123', { name: 'T', end_time: NOW_S + 15 * DAY, cells: [cell('A', '1040'), cell('B', '77')] }, deps))
      .rejects.toThrow('Campaigns already in a study: 1040. Nothing was changed.');
    expect(posts).toEqual([]);
  });

  it('the get tool shows all campaigns and ad sets of a cell', async () => {
    const get = async (url: string, { params }: any) => ({ data: url.endsWith('/ad_studies') ? { data: [{ id: '555' }] } : study(params.fields) });
    const answer: any = await executeExperimentRead('ads_experiment_abtest_get_test', { study_id: '555' }, { accountId: '123', accessToken: 'secret' }, { get } as any);
    expect(answer.cells.data[0].campaigns.data).toHaveLength(40);
    expect(answer.cells.data[0].adsets.data).toHaveLength(40);
  });
});
