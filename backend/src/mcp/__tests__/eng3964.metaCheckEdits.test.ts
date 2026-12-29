/**
 * ENG-3964: Meta checks an edit of a campaign, ad set or ad (validate_only) before the user is asked to approve it.
 * The real preview, update and Meta service run here; only Meta's SDK transport is replaced.
 */
jest.mock('../client/mcpClientService', () => ({ McpClientService: jest.fn().mockImplementation(() => ({ isReady: () => true })) }));

import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { zomaErrorNextStep } from '../zomaNextStep';
import { AgentModeService } from '../../services/agentModeService';
import { metaService } from '../../services/metaService';

type Sent = { method: string; path: string; params: any };
let sent: Sent[];
let answerPost: (params: any) => unknown;
const meta = (status: number, error: Record<string, unknown>) => () => {
  throw Object.assign(new Error(String(error.message)), { status, response: { ...error } });
};
const TOO_LOW = meta(400, { message: 'Invalid parameter', code: 100, error_subcode: 1885272, error_user_title: 'Budget Is Too Low', error_user_msg: 'Your ad set budget must be more than $5.00.' });
const checked = (params: any) => params?.execution_options?.[0] === 'validate_only';

const service = new AgentModeService();
const deps = () => ({
  assertReady: async () => undefined,
  listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
  previewMoney: async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' }),
  preview: async (_u: string, entity_type: string, action: string, account_id: string, campaign_id: any, ad_set_id: any, ad_id: any, params: any) => ({
    awaitingUserConfirmation: true, summary: `${action} ${entity_type}`, metaWriteDispatch: { entity_type, action, account_id, campaign_id, ad_set_id, ad_id, params },
  }),
  dispatch: jest.fn(async () => ({ result: { success: true, message: 'created' }, createdId: '999' })),
  metaCheck: (u: string, d: any) => service.toolkitMetaCheck(u, d),
  readBack: async (_u: string, _a: string, entity: string, id: string) => (entity === 'CAMPAIGN' ? { id, name: 'C', status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' } : { id, name: 'S', status: 'PAUSED', campaign_id: '10', daily_budget: '5000' }),
  assertCreativeOwned: async () => undefined,
  spendCeilingPolicy: () => null,
  secret: () => 's',
  now: () => 1_800_000_000_000,
  consumedTokens: new Map(),
}) as unknown as MetaToolkitWriteDeps & { dispatch: jest.Mock };

const EDITS: Array<[string, string, any]> = [
  ['campaign', '10', { entity_type: 'CAMPAIGN', campaign_id: '10', params: { name: 'D' } }],
  ['ad set', '20', { entity_type: 'AD_SET', ad_set_id: '20', params: { daily_budget: 3 } }],
  ['ad', '40', { entity_type: 'AD', ad_id: '40', params: { name: 'B' } }],
];
const call = (args: any) => ({ action: 'UPDATE', account_id: '111', ...structuredClone(args) });
const posts = () => sent.filter((s) => s.method !== 'GET');

beforeEach(() => {
  sent = [];
  answerPost = () => ({ success: true });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(service as any, 'getMetaCredentials').mockResolvedValue({ accountId: '111', accessToken: 'tok' });
  jest.spyOn(FacebookAdsApi.prototype as any, 'call').mockImplementation((async (method: string, path: any, params: any) => {
    sent.push({ method, path: [path].flat().join('/'), params });
    if (method === 'GET') return { id: [path].flat().join('/').replace(/^act_/, ''), name: 'C', account_id: '111', objective: 'OUTCOME_TRAFFIC', currency: 'USD', status: 'PAUSED' };
    return answerPost(params);
  }) as any);
});
afterEach(() => jest.restoreAllMocks());

describe('ENG-3964 Meta checks an edit before the preview', () => {
  it.each(EDITS)('an edit of a %s that Meta accepts gets a preview, and only the check is sent', async (_what, path, args) => {
    expect(await executeMetaToolkitWrite('u1', call(args), deps())).toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ method: 'POST', path, params: { execution_options: ['validate_only'] } });
  });

  it.each(EDITS)('an edit of a %s that Meta refuses gets its reason instead of a preview', async (_what, _path, args) => {
    answerPost = TOO_LOW;
    const refused = await executeMetaToolkitWrite('u1', call(args), deps()).catch((e) => e);
    expect(refused.message).toMatch(/^Meta rejected this request when checking it: .*Your ad set budget must be more than \$5\.00.*\. Nothing was changed\. Fix this and run the preview again\.$/);
    expect(refused.failure).toEqual({ errorCode: 'meta_100', code: 400 });
  });

  it.each([
    ["Meta's limit on edits of one ad set", meta(400, { message: '(#613) Calls to this API have exceeded the concurrent request rate limit of 1 calls per 30 seconds.', code: 613, error_subcode: 4841018 })],
    ['a server error', meta(500, { message: 'An unknown error occurred', code: 1 })],
    ['no answer', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }],
  ])('goes on with the preview after %s', async (_what, answer) => {
    answerPost = answer;
    expect(await executeMetaToolkitWrite('u1', call(EDITS[1][2]), deps())).toMatchObject({ status: 'PREVIEW' });
  });

  it.each(EDITS)('checks the same %s request the confirm sends', async (_what, path, args) => {
    await executeMetaToolkitWrite('u1', call(args), deps());
    const { execution_options: _only, ...check } = posts()[0].params;
    sent = [];
    const edit = { CAMPAIGN: metaService.updateCampaign, AD_SET: metaService.updateAdSet, AD: metaService.updateAd }[args.entity_type as 'AD'];
    await edit.call(metaService, 'tok', path, { ...args.params, ...(args.params.daily_budget ? { daily_budget: check.daily_budget } : {}) }, '111');
    expect(posts()).toHaveLength(1);
    expect(posts()[0].params).toEqual(check);
  });

  it('does not send Meta the code that ties a large budget increase to its approval', async () => {
    const d: any = deps();
    const preview = async (...a: unknown[]) => {
      const shown = await d.preview(...a);
      shown.metaWriteDispatch.params = { ...shown.metaWriteDispatch.params, budget_confirmation_token: 'ours' }; // as previewToolkitMetaWrite does
      return shown;
    };
    expect(await executeMetaToolkitWrite('u1', call(EDITS[1][2]), { ...d, preview })).toMatchObject({ status: 'PREVIEW' });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].params).not.toHaveProperty('budget_confirmation_token');
  });

  it.each(['ACTIVE', undefined])('does not check an edit when the object is %s, so a pause right after it meets no limit', async (status) => {
    for (const [, , args] of EDITS) {
      const d: any = deps();
      const readBack = async (...a: unknown[]) => ({ ...(await d.readBack(...a)), status });
      expect(await executeMetaToolkitWrite('u1', call(args), { ...d, readBack })).toMatchObject({ status: 'PREVIEW' });
    }
    expect(posts()).toEqual([]);
  });

  it('a repeated confirm that Meta now refuses does not claim that nothing was changed', async () => {
    answerPost = TOO_LOW;
    const { message } = await executeMetaToolkitWrite('u1', { ...call(EDITS[1][2]), confirm: true, preview_token: 'old' }, deps()).catch((e) => e);
    expect(message).toMatch(/an earlier confirm may already have made this change/);
    expect(message).not.toMatch(/Nothing was changed/);
    expect(zomaErrorNextStep(message)).toMatch(/^Read the object back \(GET\)/);
  });

  it.each(['PAUSED', 'ACTIVE'])('does not check a change of only the status to %s', async (status) => {
    await executeMetaToolkitWrite('u1', call({ ...EDITS[2][2], params: { status } }), deps());
    expect(posts()).toEqual([]);
  });

  it('checks a creative swap as Meta gets it, and stops there', async () => {
    expect(await executeMetaToolkitWrite('u1', call({ entity_type: 'AD', ad_id: '40', params: { creative_id: '30' } }), deps())).toMatchObject({ status: 'PREVIEW' });
    expect(posts().map((s) => s.params)).toEqual([{ creative: { creative_id: '30' }, execution_options: ['validate_only'] }]);
  });

  it.each([
    ['an edit of another object', () => metaService.updateAdSet('tok', '21', { name: 'x' }, '111')],
    ['a create', () => metaService.createAd('111', 'tok', { name: 'x', adset_id: '20', creative_id: '30' })],
    ['a delete of the same object', () => metaService.deleteAdSet('tok', '20', '111')],
  ])('never sends %s from inside the check of an edit', async (_what, write) => {
    await expect(metaService.checkOnly<unknown>(write, '20')).rejects.toThrow('was not sent');
    expect(posts()).toEqual([]);
  });

  it('leaves a real edit that runs at the same time alone', async () => {
    const [check, real] = await Promise.allSettled([
      metaService.checkOnly(() => metaService.updateAdSet('tok', '20', { name: 'checked' }, '111'), '20'),
      metaService.updateAdSet('tok', '20', { name: 'real' }, '111'),
    ]);
    expect([check.status, real.status]).toEqual(['rejected', 'fulfilled']);
    expect(posts().map((s) => [s.params.name, checked(s.params)]).sort()).toEqual([['checked', true], ['real', false]]);
  });
});
