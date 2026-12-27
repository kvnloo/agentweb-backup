/**
 * Databricks stage 2, "Approve makes the change" (Manan, 2026-12-21). Invariants (auth, billing, data integrity):
 * - a Databricks preview of a change that can raise spend is kept so the Approve click can make it;
 * - only the signed-in owner's Approve makes it, exactly once, through the same gateway path an agent's confirm
 *   takes (approval code check, metering), with the previewed arguments and nothing else;
 * - Reject, an expired or forged link, another account, or a link made without a kept call never makes it;
 * - the agent's later confirm gets the outcome without changing anything again or being metered again, and is told
 *   to wait while the user has not approved.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { handleAuthenticatedMetaToolkitCall, handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitManifest';
import { approvalKey, ARGS_MAX_CHARS, DynamoZomaApprovalStore, type ApprovalOutcome, type StoredApproval, type ZomaApprovalStore } from '../mcp/zomaApprovalStore';
import { approveAndMakeChange, outcomeOf, type ApprovalExecutionDeps } from '../mcp/zomaApprovalExecution';
import {
  APPROVAL_CODE_NEXT_STEP,
  approvalCode,
  beginApproval,
  completeApprovalSignIn,
  openApprovalRequest,
  sealApprovalRequest,
  type ApprovalPageDeps,
} from '../mcp/zomaDatabricksApproval';
import { getJwtSecret } from '../config/jwt';

const NOW = Date.parse('2026-11-12T00:00:00Z');
const TOKEN = `v1.${NOW + 15 * 60_000}.mac`;
const DATABRICKS_REDIRECT = 'https://dbc-519ea225-682e.cloud.databricks.com/login/oauth/http.html';
const OAUTH = 'Bearer oauth_fixture';
const RAISE = { action: 'UPDATE', entity_type: 'CAMPAIGN', account_id: '123', campaign_id: '1', params: { daily_budget: 3100 } };
const PREVIEW = { status: 'PREVIEW', preview: 'Raise the daily budget of "Spring sale"', preview_token: TOKEN };
const CONFIRMED = { success: true, status: 'CONFIRMED', message: 'daily_budget=3100 confirmed', verification: 'VERIFIED' };

class MemoryStore implements ZomaApprovalStore {
  readonly items = new Map<string, StoredApproval>();
  putPending = jest.fn(async (t: string, r: Omit<StoredApproval, 'status' | 'outcome'>) => {
    if (!this.items.has(t)) this.items.set(t, JSON.parse(JSON.stringify({ ...r, status: 'pending' })));
    return true;
  });
  get = jest.fn(async (t: string) => (this.items.has(t) ? JSON.parse(JSON.stringify(this.items.get(t))) : null));
  claim = jest.fn(async (t: string, now: number) => {
    const r = this.items.get(t);
    if (!r || r.status !== 'pending' || r.expiresAt <= now) return null;
    r.status = 'executing';
    return JSON.parse(JSON.stringify(r));
  });
  finish = jest.fn(async (t: string, outcome: ApprovalOutcome) => {
    const r = this.items.get(t)!;
    r.status = 'done';
    r.outcome = outcome;
  });
}

function gateway(store: ZomaApprovalStore, userId = 'u1') {
  const raw = {
    validateApiKey: jest.fn(),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId, clientId: 'c1' }),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x' } }]),
    execute: jest.fn(),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    executeWrite: jest.fn(),
    runZomaTool: jest.fn(),
    assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue([DATABRICKS_REDIRECT]),
    approvalStore: () => store,
  };
  return { deps: raw as unknown as MetaToolkitGatewayDeps, raw };
}

const pageDeps = (userId = 'u1'): ApprovalPageDeps => ({
  now: () => NOW,
  backendUrl: () => 'https://api.example.com',
  secret: getJwtSecret,
  ensureClient: jest.fn().mockResolvedValue(undefined),
  consumeAuthCode: jest.fn().mockResolvedValue({ userId }),
});

/** Opens the link and signs in as `userId`; returns the review page result (with the decision form's fields). */
async function signIn(d: string, userId = 'u1') {
  const deps = pageDeps(userId);
  const begin: any = await beginApproval(d, deps);
  return (await completeApprovalSignIn({ code: 'c', state: begin.state, cookieState: begin.state, cookieRequest: d }, deps)) as any;
}

async function previewFromDatabricks(store: MemoryStore) {
  const g = gateway(store);
  g.raw.executeWrite.mockResolvedValueOnce(PREVIEW);
  const result: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: RAISE }, g.deps);
  return { ...g, result, d: new URL(result.approval_url).searchParams.get('d')! };
}

const executionDeps = (store: ZomaApprovalStore, run: ApprovalExecutionDeps['run']): ApprovalExecutionDeps => ({ now: () => NOW, secret: getJwtSecret, store: () => store, run });

describe('Approve makes the change: the preview', () => {
  it('keeps the previewed call for the Approve click and tells the agent the user has nothing to bring back', async () => {
    const store = new MemoryStore();
    const { result, d } = await previewFromDatabricks(store);
    expect(result.approval_required).toBe(true);
    expect(result.approval_code).toBeUndefined();
    expect(result.next_step).toMatch(/Zoma makes the change itself/);
    expect(result.next_step).not.toMatch(/approval_code/);
    expect(openApprovalRequest(getJwtSecret(), d, NOW)).toMatchObject({ previewToken: TOKEN, executes: true });
    const kept = store.items.get(TOKEN)!;
    expect(kept).toMatchObject({ userId: 'u1', toolName: 'meta_ads_write', status: 'pending', expiresAt: NOW + 15 * 60_000, args: RAISE });
    expect(kept.caller).toMatchObject({ userId: 'u1', clientId: 'c1', databricksOrigin: true });
  });

  it('falls back to the approval code when the call cannot be kept', async () => {
    const store = new MemoryStore();
    store.putPending.mockRejectedValueOnce(new Error('dynamo down'));
    jest.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    const { result, d } = await previewFromDatabricks(store);
    expect(result.next_step).toBe(APPROVAL_CODE_NEXT_STEP);
    expect(openApprovalRequest(getJwtSecret(), d, NOW)?.executes).toBeUndefined();
  });

  it('a cut is not kept (it needs no browser approval)', async () => {
    const store = new MemoryStore();
    const g = gateway(store);
    g.raw.executeWrite.mockResolvedValueOnce({ ...PREVIEW, spend_cannot_rise: true });
    const result: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: RAISE }, g.deps);
    expect(result.approval_required).toBe(false);
    expect(store.putPending).not.toHaveBeenCalled();
  });
});

describe('Approve makes the change: the click', () => {
  it('the owner approves: the change is made once, through the gateway with the previewed arguments, and metered once', async () => {
    const store = new MemoryStore();
    const { deps, raw, d } = await previewFromDatabricks(store);
    raw.executeWrite.mockResolvedValueOnce(CONFIRMED);
    const run: ApprovalExecutionDeps['run'] = (caller, toolName, args) => handleAuthenticatedMetaToolkitCall(caller, { toolName, args }, deps);
    const review = await signIn(d);
    expect(review).toMatchObject({ kind: 'review', executes: true });

    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: true, message: 'Done. Zoma made this change, and the ad platform confirmed it.' });
    expect(raw.executeWrite).toHaveBeenCalledTimes(2);
    const confirmArgs = raw.executeWrite.mock.calls[1][1];
    expect(confirmArgs).toEqual({ ...RAISE, confirm: true, preview_token: TOKEN });
    expect(raw.recordUsage).toHaveBeenCalledTimes(2); // the preview and the change, as for any client
    expect(store.items.get(TOKEN)).toMatchObject({ status: 'done', outcome: { success: true } });

    // A second click (refresh, double submit) shows the result and makes nothing again.
    const again: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(again).toMatchObject({ kind: 'made', success: true });
    expect(raw.executeWrite).toHaveBeenCalledTimes(2);

    // The agent's confirm afterwards gets the outcome; nothing is changed or metered again.
    const agent: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, deps);
    expect(agent).toMatchObject({ status: 'CONFIRMED', success: true });
    expect(agent.note).toMatch(/did not change anything again/);
    expect(raw.executeWrite).toHaveBeenCalledTimes(2);
    expect(raw.recordUsage).toHaveBeenCalledTimes(2);
  });

  it('before the click, the agent is told to wait and nothing is made', async () => {
    const store = new MemoryStore();
    const { deps, raw } = await previewFromDatabricks(store);
    const agent: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, deps);
    expect(agent).toMatchObject({ success: false, status: 'AWAITING_APPROVAL' });
    expect(raw.executeWrite).toHaveBeenCalledTimes(1);
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
  });

  it("another user's confirm with the same preview_token gets no outcome and is refused", async () => {
    const store = new MemoryStore();
    await previewFromDatabricks(store);
    await store.finish(TOKEN, { success: true, message: 'Done.', result: CONFIRMED });
    const other = gateway(store, 'u2');
    jest.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
    const agent: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, other.deps);
    expect(agent.success).toBe(false);
    expect(agent.status).toBeUndefined();
    expect(other.raw.executeWrite).not.toHaveBeenCalled();
  });

  it('Reject makes nothing and leaves the kept call untouched', async () => {
    const store = new MemoryStore();
    const { d } = await previewFromDatabricks(store);
    const run = jest.fn();
    const review = await signIn(d);
    expect(await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'reject' }, executionDeps(store, run))).toEqual({ kind: 'rejected' });
    expect(run).not.toHaveBeenCalled();
    expect(store.items.get(TOKEN)?.status).toBe('pending');
  });

  it('a forged session or an expired link makes nothing', async () => {
    const store = new MemoryStore();
    const { d } = await previewFromDatabricks(store);
    const run = jest.fn();
    const review = await signIn(d);
    const forged: any = await approveAndMakeChange({ d: review.sealed, s: `${Math.floor(NOW / 1000) + 600}.forged`, decision: 'approve' }, executionDeps(store, run));
    expect(forged.kind).toBe('page');
    const late: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, { ...executionDeps(store, run), now: () => NOW + 16 * 60_000 });
    expect(late.kind).toBe('page');
    expect(run).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('a link made without a kept call shows the approval code and makes nothing', async () => {
    const store = new MemoryStore();
    const d = sealApprovalRequest(getJwtSecret(), { userId: 'u1', previewToken: TOKEN, preview: 'x', toolName: 'meta_ads_write', exp: NOW + 60_000 });
    const run = jest.fn();
    const review = await signIn(d);
    expect(review.executes).toBe(false);
    const page = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toEqual({ kind: 'approved', code: approvalCode(getJwtSecret(), 'u1', TOKEN) });
    expect(run).not.toHaveBeenCalled();
  });

  it('a kept call that belongs to another user or tool is never made', async () => {
    const store = new MemoryStore();
    const { d } = await previewFromDatabricks(store);
    store.items.get(TOKEN)!.caller = { userId: 'u2' };
    const run = jest.fn();
    const review = await signIn(d);
    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: false });
    expect(run).not.toHaveBeenCalled();
  });

  it('a kept call that did not come from a Databricks connection is never made', async () => {
    const store = new MemoryStore();
    const { d } = await previewFromDatabricks(store);
    store.items.get(TOKEN)!.caller = { ...store.items.get(TOKEN)!.caller, databricksOrigin: false };
    const run = jest.fn();
    const review = await signIn(d);
    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: false });
    expect(run).not.toHaveBeenCalled();
  });

  it('a refusal while making the change says why, and is the outcome the agent gets', async () => {
    const store = new MemoryStore();
    const { d } = await previewFromDatabricks(store);
    const run = jest.fn().mockRejectedValue(new MetaToolkitRefusal('Start your Zoma plan to make changes.'));
    const review = await signIn(d);
    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: false, message: 'Start your Zoma plan to make changes.' });
    expect(store.items.get(TOKEN)).toMatchObject({ status: 'done', outcome: { success: false } });
  });

  it('an unexpected error (the answer may be lost after the write) is "not confirmed", never "nothing changed", and stays generic', async () => {
    const store = new MemoryStore();
    const { deps, d } = await previewFromDatabricks(store);
    const run = jest.fn().mockRejectedValue(new Error('socket hang up at 10.0.0.1'));
    jest.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    const review = await signIn(d);
    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: false, unconfirmed: true });
    expect(page.message).toMatch(/could not confirm whether it was made/);
    expect(page.message).not.toMatch(/nothing was changed|10\.0\.0\.1/i);
    const agent: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, deps);
    expect(agent.note).toMatch(/could not confirm the result/);
    expect(agent.note).not.toMatch(/Zoma made this change/);
  });

  it('after a refused change the agent is told it was not made, never that Zoma made it', async () => {
    const store = new MemoryStore();
    const { deps, raw, d } = await previewFromDatabricks(store);
    raw.executeWrite.mockResolvedValueOnce({ success: false, status: 'FAILED', message: '(#100) Invalid parameter' });
    const run: ApprovalExecutionDeps['run'] = (caller, toolName, args) => handleAuthenticatedMetaToolkitCall(caller, { toolName, args }, deps);
    const review = await signIn(d);
    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: false, message: '(#100) Invalid parameter' });
    expect(page.unconfirmed).toBeUndefined();
    const agent: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, deps);
    expect(agent).toMatchObject({ success: false, status: 'FAILED' });
    expect(agent.note).toMatch(/it was not made/);
    expect(agent.note).not.toMatch(/Zoma made this change/);
  });

  it('a write Meta never answered (timeout) is "not confirmed" on the page and for the agent, never "not made"', async () => {
    const store = new MemoryStore();
    const { deps, raw, d } = await previewFromDatabricks(store);
    // What metaToolkitWrites returns when Meta never answers (transport failure): success:false + UNCONFIRMED.
    raw.executeWrite.mockResolvedValueOnce({
      success: false, verification: 'UNCONFIRMED', id: '1',
      message: 'UNCONFIRMED: the UPDATE CAMPAIGN request failed without a definite answer from Meta (timeout of 15000ms exceeded), so it may or may not have been applied. Do not report this as done and do not retry blindly — check the CAMPAIGN first.',
    });
    const run: ApprovalExecutionDeps['run'] = (caller, toolName, args) => handleAuthenticatedMetaToolkitCall(caller, { toolName, args }, deps);
    const review = await signIn(d);
    const page: any = await approveAndMakeChange({ d: review.sealed, s: review.session, decision: 'approve' }, executionDeps(store, run));
    expect(page).toMatchObject({ kind: 'made', success: false, unconfirmed: true });
    expect(page.message).toMatch(/has not confirmed it yet/);
    expect(page.message).not.toMatch(/UNCONFIRMED|nothing was changed|retry/i);
    expect(store.items.get(TOKEN)).toMatchObject({ status: 'done', outcome: { unconfirmed: true } });
    const agent: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, deps);
    expect(agent).toMatchObject({ verification: 'UNCONFIRMED' });
    expect(agent.note).toMatch(/could not confirm the result/);
    expect(agent.note).not.toMatch(/it was not made|Zoma made this change/);
  });

  it('a confirm for another tool, or with other arguments, does not get this preview\'s outcome', async () => {
    const store = new MemoryStore();
    const { deps } = await previewFromDatabricks(store);
    await store.finish(TOKEN, { success: true, message: 'Done.', result: CONFIRMED });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const otherTool: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'google_ads_write', args: { action: 'UPDATE', budget_amount: 500, confirm: true, preview_token: TOKEN } }, deps);
    expect(otherTool.note).toBeUndefined();
    expect(otherTool.status).not.toBe('CONFIRMED');
    const otherArgs: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...RAISE, params: { daily_budget: 9900 }, confirm: true, preview_token: TOKEN } }, deps);
    expect(otherArgs).toMatchObject({ success: false });
    expect(otherArgs.note).toBeUndefined();
    // Same arguments, another tool that needs approval for them.
    const sameArgsOtherTool: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'call_meta_marketing_api', args: { ...RAISE, confirm: true, preview_token: TOKEN } }, deps);
    expect(sameArgsOtherTool.note).toBeUndefined();
    expect(sameArgsOtherTool.status).not.toBe('CONFIRMED');
    // The same call with its keys in another order still gets it.
    const { params, ...rest } = RAISE;
    const reordered: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { confirm: true, params, preview_token: TOKEN, ...rest } }, deps);
    expect(reordered).toMatchObject({ status: 'CONFIRMED' });
  });
});

describe('outcomeOf', () => {
  it('a mismatch (the ad changed since the preview) or a fresh preview is not a success', () => {
    expect(outcomeOf({ status: 'PREVIEW_MISMATCH', success: false }).success).toBe(false);
    expect(outcomeOf({ status: 'PREVIEW', preview_token: 'x' }).success).toBe(false);
  });
  it('a refused write keeps its reason; an unconfirmed write says so', () => {
    expect(outcomeOf({ success: false, message: 'Budget too low' })).toMatchObject({ success: false, message: 'Budget too low' });
    expect(outcomeOf({ success: true, verification: 'UNCONFIRMED' }).message).toMatch(/not confirmed it yet/);
  });
  it('UNCONFIRMED and MISMATCH as the write tools return them (success:false) are "not confirmed", in plain words', () => {
    const unconfirmed = outcomeOf({ success: false, verification: 'UNCONFIRMED', id: '1', message: 'UNCONFIRMED: Meta accepted the UPDATE request (id 1), but the read-back could not confirm it. Do not report this as done and do not retry blindly — check the CAMPAIGN first.' });
    expect(unconfirmed).toMatchObject({ success: false, unconfirmed: true });
    expect(unconfirmed.message).toMatch(/has not confirmed it yet/);
    const mismatch = outcomeOf({ success: false, verification: 'MISMATCH', id: '1', mismatch: { field: 'daily_budget', requested: 3100, actual: 3000 }, message: 'Meta accepted the UPDATE, but the read-back does not match what was approved. Review CAMPAIGN 1 before doing anything else.' });
    expect(mismatch).toMatchObject({ success: false, unconfirmed: true });
    expect(mismatch.message).toMatch(/shows something different from what you approved/);
    for (const o of [unconfirmed, mismatch]) expect(o.message).not.toMatch(/UNCONFIRMED|read-back|CAMPAIGN|nothing was changed/);
  });
});

describe('DynamoZomaApprovalStore', () => {
  const db = () => {
    const calls: Record<string, any[]> = { put: [], update: [], get: [] };
    const ok = (name: string, value: unknown = {}) => (params: any) => (calls[name].push(params), { promise: async () => value });
    return { calls, client: { put: ok('put'), update: ok('update', { Attributes: { pk: 'x', ttl: 1, userId: 'u1' } }), get: ok('get') } };
  };

  it('keys by a hash of the preview_token (never the token), with a TTL past the preview, written once', async () => {
    const { calls, client } = db();
    const store = new DynamoZomaApprovalStore(client as any, 'T');
    expect(await store.putPending(TOKEN, { userId: 'u1', toolName: 't', args: { a: 1 }, caller: { userId: 'u1' }, expiresAt: NOW })).toBe(true);
    const put = calls.put[0];
    expect(put.Item.pk).toBe(approvalKey(TOKEN));
    expect(JSON.stringify(put)).not.toContain(TOKEN);
    expect(put.Item.ttl).toBeGreaterThan(NOW / 1000);
    expect(put.ConditionExpression).toBe('attribute_not_exists(pk)');
  });

  it('refuses to keep oversized arguments', async () => {
    const { calls, client } = db();
    const store = new DynamoZomaApprovalStore(client as any, 'T');
    expect(await store.putPending(TOKEN, { userId: 'u1', toolName: 't', args: { a: 'x'.repeat(ARGS_MAX_CHARS) }, caller: {}, expiresAt: NOW })).toBe(false);
    expect(calls.put).toHaveLength(0);
  });

  it('claims only a pending, unexpired item', async () => {
    const { calls, client } = db();
    const store = new DynamoZomaApprovalStore(client as any, 'T');
    expect(await store.claim(TOKEN, NOW)).toEqual({ userId: 'u1' });
    expect(calls.update[0]).toMatchObject({ ConditionExpression: '#status = :pending AND expiresAt > :now', ExpressionAttributeValues: { ':now': NOW } });
    const conditional = { update: () => ({ promise: async () => { throw Object.assign(new Error('x'), { code: 'ConditionalCheckFailedException' }); } }) };
    expect(await new DynamoZomaApprovalStore(conditional as any, 'T').claim(TOKEN, NOW)).toBeNull();
  });
});
