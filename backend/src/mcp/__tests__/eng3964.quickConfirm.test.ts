/**
 * ENG-3964: Meta takes one edit of an object per 30 seconds, and Zoma's check before the preview counts as one.
 * A confirm that follows it sooner is sent once more. Real preview, confirm, update, Meta service, SDK and backoff; only Meta's answers over axios are fake.
 */
jest.mock('../client/mcpClientService', () => ({ McpClientService: jest.fn().mockImplementation(() => ({ isReady: () => true })) }));

import axios from 'axios';
import { executeMetaToolkitWrite } from '../metaToolkitWrites';
import { withMetaToolkitBackoff } from '../../utils/metaToolkitBackoff';
import { watchChanges } from '../../utils/acceptedChange';
import { AgentModeService } from '../../services/agentModeService';

const service = new AgentModeService() as any;
const realAdapter = axios.defaults.adapter;
const sleep = jest.fn(async (_ms: number) => undefined);
const TOO_CLOSE = { code: 613, error_subcode: 4841018, message: '(#613) Calls to this API have exceeded the concurrent request rate limit of 1 calls per 30 seconds.' };
/** Meta's errors for the POSTs in order; undefined accepts. */
let errors: Array<Record<string, unknown> | undefined>;
let posts: Array<{ url: string; body: string; check: boolean }>;
let name: string;

const deps = (): any => ({
  assertReady: async () => undefined,
  listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
  previewMoney: async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' }),
  preview: async (_u: string, entity_type: string, action: string, account_id: string, campaign_id: any, ad_set_id: any, ad_id: any, params: any) => ({
    awaitingUserConfirmation: true, summary: 's', metaWriteDispatch: { entity_type, action, account_id, campaign_id, ad_set_id, ad_id, params },
  }),
  dispatch: (u: string, d: any) => service.dispatchToolkitConfirmedMetaWrite(u, d),
  metaCheck: (u: string, d: any) => service.toolkitMetaCheck(u, d),
  readBack: async () => ({ id: '20', name, status: 'PAUSED', campaign_id: '10', daily_budget: '5000' }),
  assertCreativeOwned: async () => undefined,
  spendCeilingPolicy: () => null,
  secret: () => 's',
  now: () => 1_800_000_000_000,
  consumedTokens: new Map(),
});

beforeEach(() => {
  errors = [];
  posts = [];
  name = 'Old';
  sleep.mockClear();
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  jest.spyOn(service, 'getMetaCredentials').mockResolvedValue({ accountId: '111', accessToken: 'tok' });
  axios.defaults.adapter = async (config: any) => {
    const answer = (status: number, data: any) => ({ status, data, headers: {}, config, statusText: '' }) as any;
    if (config.method.toUpperCase() === 'GET') return answer(200, { id: '20', name, account_id: '111', currency: 'USD', status: 'PAUSED' });
    const body = JSON.stringify([config.data, config.params]);
    const check = body.includes('validate_only');
    const error = errors[posts.length];
    posts.push({ url: config.url, body, check });
    if (error) {
      const response = answer(400, { error });
      throw Object.assign(new Error('Request failed with status code 400'), { config, response, isAxiosError: true });
    }
    if (!check) name = 'New';
    return answer(200, { success: true });
  };
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const EDIT = { entity_type: 'AD_SET', action: 'UPDATE', account_id: '111', ad_set_id: '20', params: { name: 'New' } };
const previewThenConfirm = async (args: Record<string, unknown> = EDIT) => {
  const d = deps();
  const call = (a: any): Promise<any> => withMetaToolkitBackoff(true, sleep, () => executeMetaToolkitWrite('u1', a, d));
  const preview = await call(args);
  expect(preview).toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
  return call({ ...args, confirm: true, preview_token: preview.preview_token });
};

describe('ENG-3964 a confirm soon after the check', () => {
  it('waits 20 seconds and sends the same edit once more, so the approved edit is applied', async () => {
    errors = [undefined, TOO_CLOSE];
    expect(await previewThenConfirm()).toMatchObject({ success: true });
    expect(posts.map((p) => p.check)).toEqual([true, false, false]);
    expect(posts[2]).toEqual(posts[1]);
    expect(sleep.mock.calls).toEqual([[20_000]]);
    expect(name).toBe('New');
  });

  it('stops after one more try, and does not say that it never tried again', async () => {
    errors = [undefined, TOO_CLOSE, TOO_CLOSE];
    const answer = await previewThenConfirm();
    expect(answer).toMatchObject({ success: false, rate_limited: true, message: expect.stringContaining('may have executed') });
    expect(answer.message).not.toContain('was not retried');
    expect(posts).toHaveLength(3);
  });

  it.each([
    ['another 613 limit', { code: 613, message: 'Calls to this API have exceeded the rate limit.' }],
    ['the request limit', { code: 17, error_subcode: 2446079, message: 'User request limit reached' }],
  ])('never sends an edit again after %s', async (_what, error) => {
    errors = [undefined, error];
    expect(await previewThenConfirm()).toMatchObject({ success: false, rate_limited: true, message: expect.stringContaining('was not retried') });
    expect(posts).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never sends a create again after the same limit, so one approval cannot make two campaigns', async () => {
    errors = [undefined, TOO_CLOSE];
    const answer = await previewThenConfirm({ entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'C', objective: 'OUTCOME_LEADS', status: 'PAUSED' } });
    expect(answer).toMatchObject({ success: false, rate_limited: true, message: expect.stringContaining('was not retried') });
    expect(posts.map((p) => [new URL(p.url).pathname.split('/').pop(), p.check])).toEqual([['campaigns', true], ['campaigns', false]]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not wait when the check itself meets the limit: the preview comes at once', async () => {
    const realSetTimeout = global.setTimeout;
    const waits: Array<number | undefined> = [];
    jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => { waits.push(ms); return realSetTimeout(run, ms === 20_000 ? 0 : ms); }) as any);
    errors = [TOO_CLOSE];
    expect(await previewThenConfirm()).toMatchObject({ success: true });
    expect(posts.map((p) => p.check)).toEqual([true, false]);
    expect(waits).not.toContain(20_000);
  });

  it('does not count a check that Meta accepts as a change that was made', async () => {
    const changed = await watchChanges(async (accepted) => {
      await service.toolkitMetaCheck('u1', { entity_type: 'AD_SET', action: 'UPDATE', account_id: '111', ad_set_id: '20', params: { name: 'New' } });
      return accepted();
    });
    expect(posts.map((p) => p.check)).toEqual([true]);
    expect(changed).toBe(false);
  });
});
