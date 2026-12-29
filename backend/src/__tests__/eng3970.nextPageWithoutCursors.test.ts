/**
 * ENG-3970: Meta can leave `cursors` out and send only the link to the next page. These tools then stopped after page 1.
 * The fake Meta has two pages for every list; what a test looks for is on page 2.
 */
const mockAxiosGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: mockAxiosGet } }));
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaBoostTool } from '../mcp/metaToolkitBoost';
import { executeActivityLogRead } from '../mcp/metaToolkitDiagnostics';
import { executeExperimentRead } from '../mcp/metaToolkitExperiments';
import { executeSignalsRead } from '../mcp/metaToolkitSignals';

const credentials = { accountId: '111', accessToken: 'SECRET' };
type Paging = 'link' | 'cursors' | 'same link again' | 'link without a cursor';

/** Page 1 of a list has another entry; page 2 has the one with id 900. */
function fakeMeta(paging: Paging) {
  const asked: Array<[string, any]> = [];
  const answer = (path: string, params: any): any => {
    asked.push([path, params]);
    if (!/(adspixels|customconversions|ad_studies|activities|media)$/.test(path)) return { id: path };
    if (params.after === 'p2' && paging !== 'same link again') return { data: [{ id: '900' }] };
    const next = `https://graph.facebook.com/v25.0/${path}?access_token=SECRET${paging === 'link without a cursor' ? '' : '&after=p2'}`;
    return { data: [{ id: '1' }], paging: { next, ...(paging === 'cursors' ? { cursors: { before: 'p0', after: 'p2' } } : {}) } };
  };
  const graph: any = { get: jest.fn(async (url: string, { params }: any) => ({ data: answer(url.replace(/^.*?\/v[\d.]+\//, ''), params) })) };
  return { answer, asked, graph };
}

const boost = (meta: ReturnType<typeof fakeMeta>, mediaId = '900') => runMetaBoostTool('ads_boost_ig_post', 'u1', '111', {
  ig_account_id: '555', ig_media_id: mediaId, page_id: '777', daily_budget: 20, countries: ['US'],
}, {
  secret: () => 'test-secret', now: () => 1_800_000_000_000, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined,
  readGraph: async (_u: string, _a: string, path: string, params: any) => (
    path.endsWith('instagram_accounts') ? { data: [{ id: '555' }] } : path.endsWith('promote_pages') ? { data: [{ id: '777' }] } : meta.answer(path, params)
  ),
  assertReady: async () => undefined,
  listAccounts: async () => [{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'x', granted_scopes: ['ads_management'] } }],
  previewMoney: async () => ({ params: { daily_budget: 2000 }, currency: 'USD', confirmation: '' }),
  preview: async () => ({ awaitingUserConfirmation: true, metaWriteDispatch: {} }),
  spendCeilingPolicy: () => null,
} as any) as Promise<any>;
const pixel = (meta: ReturnType<typeof fakeMeta>, id = '900') => executeSignalsRead('ads_get_dataset_details', { pixel_id: id }, credentials, meta.graph) as Promise<any>;
const study = (meta: ReturnType<typeof fakeMeta>, id = '900') => executeExperimentRead('ads_experiment_abtest_get_test', { study_id: id }, credentials, meta.graph) as Promise<any>;

describe('ENG-3970 what is on page 2 is found', () => {
  it.each<Paging>(['link', 'cursors'])('when Meta sends a next page as: %s', async (paging) => {
    const [forPixel, forStudy, forPost] = [fakeMeta(paging), fakeMeta(paging), fakeMeta(paging)];
    expect(await pixel(forPixel)).toEqual({ id: '900' });
    expect(await study(forStudy)).toEqual({ id: '900' });
    expect(await boost(forPost)).toMatchObject({ status: 'PREVIEW' });
    // Two pages and the entry itself; the post needs no read of its own.
    expect([forPixel, forStudy, forPost].map((m) => m.asked.length)).toEqual([3, 3, 2]);
  });

  it('a custom conversion on page 2 counts as configured', async () => {
    const { agentModeService } = jest.requireActual('../services/agentModeService');
    const meta = fakeMeta('link');
    mockAxiosGet.mockImplementation(meta.graph.get);
    const lookup = await agentModeService.toolkitMetaConversionLookup.call({ getMetaCredentials: async () => credentials }, 'u1', '111');
    expect((await lookup.listCustomConversions()).map((c: any) => c.id)).toEqual(['1', '900']);
  });
});

describe('ENG-3970 what is on no page is refused as before', () => {
  it.each<Paging>(['link', 'cursors', 'same link again', 'link without a cursor'])('when Meta sends a next page as: %s', async (paging) => {
    await expect(pixel(fakeMeta(paging), '901')).rejects.toThrow('That pixel is not in the selected ad account.');
    await expect(study(fakeMeta(paging), '901')).rejects.toThrow('That experiment is not in the selected ad account.');
    await expect(boost(fakeMeta(paging), '901')).rejects.toThrow('Post 901 was not found among the recent posts of Instagram account 555. Nothing was changed.');
  });
});

describe('ENG-3970 a list gives the agent the cursor of the next page', () => {
  const lists: Array<[string, (graph: any) => Promise<any>]> = [
    ['ads_get_datasets', (graph) => executeSignalsRead('ads_get_datasets', {}, credentials, graph)],
    ['ads_get_customconversions', (graph) => executeSignalsRead('ads_get_customconversions', {}, credentials, graph)],
    ['ads_experiment_list_tests', (graph) => executeExperimentRead('ads_experiment_list_tests', {}, credentials, graph)],
    ['ads_account_get_activity_logs', (graph) => executeActivityLogRead({}, credentials, graph)],
  ];

  it.each(lists)('%s', async (_name, list) => {
    expect((await list(fakeMeta('link').graph)).paging.cursors).toEqual({ after: 'p2' });
    expect((await list(fakeMeta('cursors').graph)).paging.cursors).toEqual({ before: 'p0', after: 'p2' });
    expect((await list(fakeMeta('link without a cursor').graph)).paging.cursors).toBeUndefined();
  });

  it.each(lists.filter(([name]) => name !== 'ads_experiment_list_tests'))('%s does not show the link, which holds the access token', async (_name, list) => {
    expect(JSON.stringify(await list(fakeMeta('link').graph))).not.toContain('SECRET');
  });
});
