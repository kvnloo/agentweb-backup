/**
 * ENG-3961: Meta checks a new campaign, ad set or ad (validate_only) before the user is asked to approve it.
 * The real preview, create and Meta service run here; only Meta's SDK transport is replaced.
 */
jest.mock('../client/mcpClientService', () => ({ McpClientService: jest.fn().mockImplementation(() => ({ isReady: () => true })) }));

import axios from 'axios';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { zomaErrorNextStep } from '../zomaNextStep';
import { AgentModeService } from '../../services/agentModeService';
import { metaService } from '../../services/metaService';
import { metaToolkitWriteSent, withMetaToolkitBackoff } from '../../utils/metaToolkitBackoff';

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
  createCheck: (u: string, d: any) => service.toolkitMetaCreateCheck(u, d),
  readBack: async (_u: string, _a: string, entity: string, id: string) => (entity === 'CAMPAIGN' ? { id, name: 'C', status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' } : { id, status: 'PAUSED' }),
  assertCreativeOwned: async () => undefined,
  spendCeilingPolicy: () => null,
  secret: () => 's',
  now: () => 1_800_000_000_000,
  consumedTokens: new Map(),
}) as unknown as MetaToolkitWriteDeps & { dispatch: jest.Mock };

const CREATES: Array<[string, string, any]> = [
  ['campaign', 'act_111/campaigns', { entity_type: 'CAMPAIGN', params: { name: 'C', objective: 'OUTCOME_TRAFFIC', special_ad_categories: ['NONE'] } }],
  ['ad set', 'act_111/adsets', { entity_type: 'AD_SET', campaign_id: '10', params: { name: 'S', daily_budget: 3, billing_event: 'LINK_CLICKS', optimization_goal: 'LINK_CLICKS', targeting: { geo_locations: { countries: ['US'] } } } }],
  ['ad', 'act_111/ads', { entity_type: 'AD', ad_set_id: '20', params: { name: 'A', creative_id: '30' } }],
];
const call = (args: any) => ({ action: 'CREATE', account_id: '111', ...structuredClone(args) });
const posts = () => sent.filter((s) => s.method !== 'GET');

beforeEach(() => {
  sent = [];
  answerPost = () => ({ id: '999' });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(service as any, 'getMetaCredentials').mockResolvedValue({ accountId: '111', accessToken: 'tok' });
  jest.spyOn(FacebookAdsApi.prototype as any, 'call').mockImplementation((async (method: string, path: any, params: any) => {
    sent.push({ method, path: [path].flat().join('/'), params });
    if (method === 'GET') return { id: '10', name: 'C', account_id: '111', objective: 'OUTCOME_TRAFFIC', currency: 'USD', status: 'PAUSED' };
    return answerPost(params);
  }) as any);
});
afterEach(() => jest.restoreAllMocks());

describe('ENG-3961 Meta checks a create before the preview', () => {
  it.each(CREATES)('a new %s that Meta accepts gets a preview, and nothing is created', async (_what, path, args) => {
    expect(await executeMetaToolkitWrite('u1', call(args), deps())).toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ method: 'POST', path, params: { status: 'PAUSED', execution_options: ['validate_only'] } });
  });

  it.each(CREATES)('a new %s that Meta refuses gets its reason instead of a preview', async (_what, _path, args) => {
    answerPost = TOO_LOW;
    const refused = await executeMetaToolkitWrite('u1', call(args), deps()).catch((e) => e);
    expect(refused.message).toMatch(/^Meta rejected this request when checking it: .*Your ad set budget must be more than \$5\.00.*\. Nothing was created\. Fix this and run the preview again\.$/);
    expect(refused.failure).toEqual({ errorCode: 'meta_100', code: 400 });
  });

  it.each([
    ['a rate limit', meta(400, { message: 'User request limit reached', code: 17 })],
    ['a server error', meta(500, { message: 'An unknown error occurred', code: 1 })],
    ['a missing permission', meta(403, { message: 'Permissions error', code: 200 })],
    ['no answer', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }],
  ])('goes on with the preview after %s', async (_what, answer) => {
    answerPost = answer;
    expect(await executeMetaToolkitWrite('u1', call(CREATES[1][2]), deps())).toMatchObject({ status: 'PREVIEW' });
  });

  it.each(CREATES)('checks the same %s request the confirm sends', async (_what, _path, args) => {
    await executeMetaToolkitWrite('u1', call(args), deps());
    const { execution_options: _only, ...check } = posts()[0].params;
    sent = [];
    const p = { ...structuredClone(args.params), status: 'PAUSED', account_id: '111' };
    if (args.entity_type === 'CAMPAIGN') await service.createMetaAdsCampaign('u1', p);
    else if (args.entity_type === 'AD_SET') await service.createMetaAdsAdSet('u1', { ...p, campaign_id: '10' });
    else await service.createMetaAdsAd('u1', { ...p, adset_id: '20' });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].params).toEqual(check);
  });

  it('the next step after a refusal is to fix the request, not to repeat it', async () => {
    answerPost = TOO_LOW;
    const { message } = await executeMetaToolkitWrite('u1', call(CREATES[1][2]), deps()).catch((e) => e);
    expect(zomaErrorNextStep(message)).toMatch(/^Do not repeat the same call: it would be refused again\. Fix what the error names/);
  });

  it('a confirm that no longer matches and is refused does not claim that nothing was created', async () => {
    answerPost = TOO_LOW;
    const { message } = await executeMetaToolkitWrite('u1', { ...call(CREATES[1][2]), confirm: true, preview_token: 'old' }, deps()).catch((e) => e);
    expect(message).toMatch(/an earlier confirm may already have made this change/);
    expect(message).not.toMatch(/Nothing was created/);
    expect(zomaErrorNextStep(message)).toMatch(/^Read the object back \(GET\), or list what is new/);
  });

  it('the check of an ad set does not read the pixel for the warning, so a limit there cannot skip the check', async () => {
    const warning = jest.spyOn(service as any, 'buildMetaOptimisationEventWarning').mockResolvedValue(undefined);
    await executeMetaToolkitWrite('u1', call(CREATES[1][2]), deps());
    expect(posts()).toHaveLength(1);
    expect(warning).not.toHaveBeenCalled();
    await service.createMetaAdsAdSet('u1', { ...structuredClone(CREATES[1][2].params), account_id: '111', campaign_id: '10' });
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('does not check again on the confirm, nor an update', async () => {
    const d = deps();
    const { preview_token } = await executeMetaToolkitWrite('u1', call(CREATES[1][2]), d) as any;
    sent = [];
    await executeMetaToolkitWrite('u1', { ...call(CREATES[1][2]), confirm: true, preview_token }, d);
    expect(d.dispatch).toHaveBeenCalledTimes(1);
    expect(await executeMetaToolkitWrite('u1', { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '10', params: { name: 'D' } }, deps())).toMatchObject({ status: 'PREVIEW' });
    expect(posts()).toEqual([]);
  });

  it.each([
    ['an update', () => metaService.updateAdSet('tok', '20', { name: 'x' }, '111')],
    ['a delete', () => metaService.deleteCampaign('tok', '10', '111')],
    ['a new audience', () => metaService.createCustomAudience('111', 'tok', { name: 'x', subtype: 'CUSTOM' })],
  ])('never sends %s from inside a check', async (_what, write) => {
    await expect(metaService.checkOnly<unknown>(write)).rejects.toThrow('was not sent');
    expect(posts()).toEqual([]);
  });

  it('leaves a real create that runs at the same time alone', async () => {
    const [check, real] = await Promise.allSettled([
      metaService.checkOnly(() => metaService.createAd('111', 'tok', { name: 'checked', adset_id: '20', creative_id: '30' })),
      metaService.createAd('111', 'tok', { name: 'real', adset_id: '20', creative_id: '30' }),
    ]);
    expect(check.status).toBe('rejected');
    expect(real).toMatchObject({ status: 'fulfilled', value: { id: '999' } });
    expect(posts().map((s) => [s.params.name, checked(s.params)]).sort()).toEqual([['checked', true], ['real', false]]);
  });

  it.each([
    ['accepts it', 200, { success: true }],
    ['limits it', 400, { error: { message: 'User request limit reached', code: 17 } }],
  ])('inside the gateway, a check does not count as a change and the preview stays when Meta %s', async (_what, status, answer) => {
    jest.mocked((FacebookAdsApi.prototype as any).call).mockRestore();
    const adapter = axios.defaults.adapter;
    const asked: string[] = [];
    axios.defaults.adapter = (async (config: any) => {
      const post = config.method.toUpperCase() === 'POST';
      asked.push(config.method.toUpperCase());
      const response = { status: post ? status : 200, statusText: '', headers: {}, config, data: post ? answer : { id: '10', name: 'C', account_id: '111', objective: 'OUTCOME_TRAFFIC', currency: 'USD' } };
      if (response.status >= 400) throw Object.assign(new Error('refused'), { config, response, isAxiosError: true });
      return response;
    }) as any;
    try {
      const [result, changed] = await withMetaToolkitBackoff(false, undefined, async () => [await executeMetaToolkitWrite('u1', call(CREATES[1][2]), deps()), metaToolkitWriteSent()]) as any;
      expect(asked).toContain('POST');
      expect(result).toMatchObject({ status: 'PREVIEW' });
      expect(changed).toBe(false);
    } finally {
      axios.defaults.adapter = adapter;
    }
  });
});
