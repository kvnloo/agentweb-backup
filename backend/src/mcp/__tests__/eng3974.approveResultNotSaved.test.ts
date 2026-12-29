/** ENG-3974: after Approve made the change, a failed save of the result showed the user an error page. Real approval link and execution; the store is in memory and the change itself is fake. */
import { approveAndMakeChange } from '../zomaApprovalExecution';
import { beginApproval, completeApprovalSignIn, sealApprovalRequest, type ApprovalPageDeps } from '../zomaDatabricksApproval';
import type { StoredApproval, ZomaApprovalStore } from '../zomaApprovalStore';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const TOKEN = `v1.${NOW + 15 * 60_000}.mac`;
const secret = () => 'test-secret';
const DONE = { success: true, message: 'Done. Zoma made this change, and the ad platform confirmed it.' };

/** Clicks Approve with a store whose first `failures` saves fail. */
async function approve(failures: number, caller: object = { userId: 'u1', databricksOrigin: true }) {
  const item = { userId: 'u1', toolName: 'meta_ads_write', args: { action: 'UPDATE' }, caller, status: 'pending', expiresAt: NOW + 15 * 60_000 } as StoredApproval;
  const finish = jest.fn(async (_token: string, outcome: any) => {
    if (finish.mock.calls.length <= failures) throw new Error('ProvisionedThroughputExceededException');
    Object.assign(item, { status: 'done', outcome });
  });
  const store: ZomaApprovalStore = {
    putPending: async () => true,
    get: async () => ({ ...item }),
    claim: async () => (item.status === 'pending' ? { ...Object.assign(item, { status: 'executing' }) } : null),
    finish,
  };
  const run = jest.fn(async () => ({ success: true, status: 'CONFIRMED', message: 'daily_budget=3100 confirmed' }));
  const page: ApprovalPageDeps = { now: () => NOW, backendUrl: () => 'https://api.example.test', secret, ensureClient: async () => undefined, consumeAuthCode: async () => ({ userId: 'u1' }) };
  const link = sealApprovalRequest(secret(), { userId: 'u1', previewToken: TOKEN, preview: 'Raise the budget', toolName: 'meta_ads_write', exp: NOW + 15 * 60_000, executes: true });
  const begin: any = await beginApproval(link, page);
  const review: any = await completeApprovalSignIn({ code: 'c', state: begin.state, cookieState: begin.state, cookieRequest: link }, page);
  const click = () => approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, { now: () => NOW, secret, store: () => store, run, saveRetryMs: 0 });
  return { item, finish, run, click, result: (await click()) as any };
}

let logged: jest.SpyInstance;
beforeEach(() => { logged = jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => logged.mockRestore());

it('the first save fails: Zoma saves again, and a second click shows the same result without a second change', async () => {
  const { item, run, click, result } = await approve(1);
  expect(result).toMatchObject({ kind: 'made', ...DONE });
  expect(item).toMatchObject({ status: 'done', outcome: DONE });
  expect(await click()).toMatchObject({ kind: 'made', ...DONE });
  expect(run).toHaveBeenCalledTimes(1);
});

it('no save works: the user still sees the result, the change is made once, and the log has no preview_token', async () => {
  const { finish, run, click, result } = await approve(Infinity);
  expect(result).toMatchObject({ kind: 'made', ...DONE });
  expect(finish).toHaveBeenCalledTimes(3);
  expect(logged).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(logged.mock.calls)).not.toContain(TOKEN);
  expect(await click()).toMatchObject({ kind: 'page', status: 409 });
  expect(run).toHaveBeenCalledTimes(1);
});

it('a link that does not match the kept call: its answer is shown too when it cannot be saved', async () => {
  const { run, result } = await approve(Infinity, { userId: 'someone-else', databricksOrigin: true });
  expect(result).toMatchObject({ kind: 'made', success: false });
  expect(run).not.toHaveBeenCalled();
});

it('a save that works is done once', async () => {
  const { finish, result } = await approve(0);
  expect(result).toMatchObject({ kind: 'made', ...DONE });
  expect(finish).toHaveBeenCalledTimes(1);
  expect(logged).not.toHaveBeenCalled();
});
