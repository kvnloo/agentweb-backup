/**
 * ENG-3759: a customer list that was created, or an ad set that was changed, stays in the answer when a later step throws.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeMetaToolkitAudience, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';

const loginGone = () => Object.assign(new Error('Meta access token expired. Please reconnect.'), { isMetaAuthError: true });
const EXCLUDE = { account_id: '111', action: 'EXCLUDE_CUSTOMERS', ad_set_ids: ['701', '702'], params: { emails: ['a@shop.com'] } };
const EXCLUDE_EXISTING = { account_id: '111', action: 'EXCLUDE_CUSTOMERS', ad_set_ids: ['701', '702'], audience_id: '501' };
const CREATE = { account_id: '111', action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'Buyers', emails: ['a@shop.com'] } };

function setup(over: Partial<MetaToolkitAudienceDeps> = {}) {
  const nodes: Record<string, any> = {
    '501': { id: '501', name: 'Old list', subtype: 'CUSTOM', account_id: '111' },
    '701': { id: '701', name: 'A', account_id: '111', status: 'ACTIVE', targeting: {} },
    '702': { id: '702', name: 'B', account_id: '111', status: 'ACTIVE', targeting: {} },
  };
  const apply = (d: any) => { nodes[d.ad_set_id].targeting = d.params.targeting; };
  const deps: MetaToolkitAudienceDeps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 't', granted_scopes: ['ads_management'] } }] as any,
    graph: async (_u, _a, method, path, params: any) => {
      if (path === '{account}/customaudiences') {
        if (method === 'GET') return { data: [] };
        nodes['600'] = { id: '600', name: params.name, subtype: 'CUSTOM', account_id: '111' };
        return { id: '600' };
      }
      return JSON.parse(JSON.stringify(nodes[path]));
    },
    users: async (_u, _a, _id, _s, hashes) => ({ success: true, received: hashes.length }) as any,
    previewAdSetUpdate: async (_u, account_id, ad_set_id, params) => ({ awaitingUserConfirmation: true, metaWriteDispatch: { ad_set_id, account_id, params } }),
    dispatch: async (_u, d) => { apply(d); return { result: { success: true } }; },
    secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), shadowClassify: () => undefined,
    ...over,
  };
  const run = async (args: any): Promise<any> => {
    const { preview_token } = (await executeMetaToolkitAudience('u1', args, deps)) as any;
    return executeMetaToolkitAudience('u1', { ...args, confirm: true, preview_token }, deps);
  };
  return { deps, apply, run };
}

describe('after the customer list was created', () => {
  it.each([['EXCLUDE_CUSTOMERS', EXCLUDE], ['CREATE', CREATE]])('%s keeps its id when adding the members throws', async (_n, args) => {
    const { run } = setup({ users: async () => { throw loginGone(); } });
    expect(await run(args)).toMatchObject({ success: false, verification: 'MISMATCH', id: '600', message: expect.stringContaining('reconnect') });
  });

  it.each([['EXCLUDE_CUSTOMERS', EXCLUDE], ['CREATE', CREATE]])('%s says how many members arrived when the phone numbers fail after the emails', async (_n, args) => {
    const { run } = setup({ users: async (_u, _a, _id, schema) => { if (schema === 'PHONE') throw loginGone(); return { success: true, received: 1 } as any; } });
    const { message } = await run({ ...args, params: { ...args.params, phones: ['14155550123'] } });
    expect(message).toMatch(/Meta received (only )?1 of 2 identifier/);
    expect(message).not.toMatch(/not added/i);
  });

  it('an upload that threw without an answer is UNCONFIRMED', async () => {
    const { run } = setup({ users: async () => { throw new Error('socket hang up'); } });
    expect(await run(EXCLUDE)).toMatchObject({ verification: 'UNCONFIRMED', id: '600' });
  });

  it.each([['EXCLUDE_CUSTOMERS', EXCLUDE], ['CREATE', CREATE]])('%s does not say nothing was changed when Meta asks for its terms', async (_n, args) => {
    const { run } = setup({ users: async () => ({ success: false, message: 'Custom Audience Terms not accepted' }) as any });
    const answer = await run(args);
    expect(answer).toMatchObject({ status: 'TERMS_NOT_ACCEPTED', verification: 'MISMATCH', id: '600' });
    expect(answer.message).toContain('Audience 600 was created without members');
    expect(answer.message).not.toContain('Nothing was changed');
  });

  it('names every ad set when their check throws', async () => {
    const { run } = setup({ previewAdSetUpdate: async () => { throw loginGone(); } });
    const answer = await run(EXCLUDE);
    expect(answer).toMatchObject({ verification: 'MISMATCH', id: '600' });
    expect(answer.steps.slice(2)).toEqual(['701', '702'].map((id) => expect.objectContaining({ ad_set_id: id, result: 'not_sent' })));
  });
});

it('keeps the first ad set in the answer when the login stops working at the second', async () => {
  const s = setup();
  s.deps.dispatch = async (_u, d) => { if (d.ad_set_id === '702') throw loginGone(); s.apply(d); return { result: { success: true } }; };
  const answer = await s.run(EXCLUDE_EXISTING);
  expect(answer).toMatchObject({ verification: 'MISMATCH', id: '501' });
  expect(answer.steps).toEqual([
    { step: 'exclude', ad_set_id: '701', result: 'applied', verification: 'CONFIRMED' },
    expect.objectContaining({ ad_set_id: '702', result: 'failed', error: expect.stringContaining('reconnect') }),
  ]);
});

it('reads an ad set back when the change threw without an answer', async () => {
  const s = setup();
  s.deps.dispatch = async (_u, d) => { s.apply(d); throw new Error('socket hang up'); };
  const answer = await s.run(EXCLUDE_EXISTING);
  expect(answer).toMatchObject({ success: true, verification: 'CONFIRMED' });
  expect(answer.steps[0]).toMatchObject({ result: 'no_definite_answer', error: 'socket hang up', verification: 'CONFIRMED' });
});

describe('when nothing was changed yet, the error is unchanged', () => {
  const fails = async () => { throw loginGone(); };
  it.each([['the check of the first ad set', { previewAdSetUpdate: fails }], ['the change of the first ad set', { dispatch: fails }]])('%s', async (_n, over) => {
    await expect(setup(over as any).run(EXCLUDE_EXISTING)).rejects.toMatchObject({ isMetaAuthError: true });
  });
  it('adding members to an existing audience', async () => {
    await expect(setup({ users: fails }).run({ account_id: '111', action: 'ADD_USERS', audience_id: '501', params: { emails: ['a@shop.com'] } })).rejects.toMatchObject({ isMetaAuthError: true });
  });
});

describe('when Meta refuses the ad sets', () => {
  const refused = { success: false, error: 'User request limit reached (code 17)', code: 400 };
  it('all of them: a failed call without a verdict, so it is not recorded as a change or billed', async () => {
    const answer = await setup({ dispatch: async () => ({ result: refused }) }).run(EXCLUDE_EXISTING);
    expect(answer).toMatchObject({ success: false, status: 'FAILED', id: '501', code: 400, steps: [{ ad_set_id: '701', result: 'failed' }, { ad_set_id: '702', result: 'failed' }] });
    expect(answer.verification).toBeUndefined();
  });
  it('all of them, after a new list was created: still a change', async () => {
    expect(await setup({ dispatch: async () => ({ result: refused }) }).run(EXCLUDE)).toMatchObject({ verification: 'MISMATCH', id: '600' });
  });
  it('one of them: still a change', async () => {
    const s = setup();
    s.deps.dispatch = async (_u, d) => { if (d.ad_set_id === '702') return { result: refused }; s.apply(d); return { result: { success: true } }; };
    expect(await s.run(EXCLUDE_EXISTING)).toMatchObject({ verification: 'MISMATCH', id: '501' });
  });
});
