/**
 * ENG-3358 — Zoma (external Meta Toolkit) launches and the tracking gate.
 *
 *  - the preview states the tracking outcome: notes when it passes, or that the check will be
 *    WAIVED and why when it blocks;
 *  - the waiver is approved only through that preview's preview_token + confirm, and reaches the
 *    dispatcher as an HMAC bound to the exact write (same digest as the Emma override);
 *  - a waiver the previewed call did not carry is refused (PREVIEW_MISMATCH, nothing sent);
 *  - caller params still cannot ask for a waiver.
 * Meta and the gate are mocked; no network.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { computeToolkitTrackingWaiverDigest } from '../services/metaLaunchGate';
import { AgentModeService } from '../services/agentModeService';
import { getJwtSecret } from '../config/jwt';

const NOW = 1_800_000_000_000;
const SECRET = 'test-secret';
const BLOCK = 'Launch blocked by ad set "Conversions US" (optimizing for OFFSITE_CONVERSIONS): that goal needs conversion tracking.';

function makeDeps(trackingCheck: MetaToolkitWriteDeps['trackingCheck'], over: Partial<MetaToolkitWriteDeps> = {}) {
  const deps: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([{
      platform: 'meta', account_id: 'act_111',
      config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] },
    }]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, confirmation: '' })),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, c?: string, as?: string, ad?: string, params?: any) => ({
      success: true,
      awaitingUserConfirmation: true,
      summary: `${action} ${entity} on ${accountId}${c ? ` campaign ${c}` : ''}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, resolvedAccountId: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn().mockResolvedValue({ result: { success: true, message: 'ok' } }),
    readBack: jest.fn().mockResolvedValue({ id: '999', status: 'ACTIVE', effective_status: 'ACTIVE' }),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => SECRET,
    now: () => NOW,
    consumedTokens: new Map(),
    trackingCheck,
    ...over,
  };
  return deps as MetaToolkitWriteDeps & Record<string, jest.Mock>;
}

const activate = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '999', params: { status: 'ACTIVE' } };
const blocked = async () => ({ gated: true, proceed: false, reason: BLOCK, notes: [] });
const passes = (notes: string[] = []) => async () => ({ gated: true, proceed: true, notes });

describe('Meta Toolkit preview states the tracking outcome', () => {
  it('carries the allowlisted-goal note verbatim', async () => {
    const note = 'No Meta pixel found on https://site.example/lp, so only clicks and impressions will be measured.';
    const deps = makeDeps(passes([note]));
    const res: any = await executeMetaToolkitWrite('u1', activate, deps);
    expect(res.status).toBe('PREVIEW');
    expect(res.preview).toContain(note);
    expect(res.preview).not.toContain('WAIVED');
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it('states that a blocked launch will be waived, and why', async () => {
    const deps = makeDeps(blocked);
    const res: any = await executeMetaToolkitWrite('u1', activate, deps);
    expect(res.preview).toContain('TRACKING CHECK WILL BE WAIVED');
    // The reason text can tell Emma users to use a tracking-check override; for Zoma the approval is that override.
    expect(res.preview).toContain('Approving it is the tracking-check override the reason below may mention');
    expect(res.preview).toContain(BLOCK);
    expect(deps.trackingCheck).toBeDefined();
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it('says nothing about tracking for a write the gate does not cover', async () => {
    const deps = makeDeps(async () => ({ gated: false, proceed: true, notes: [] }));
    const res: any = await executeMetaToolkitWrite('u1', { ...activate, params: { status: 'PAUSED' } }, deps);
    expect(res.preview).not.toMatch(/TRACKING|pixel/i);
  });

  it('refuses rather than previewing when the tracking check itself cannot run', async () => {
    const deps = makeDeps(async () => { throw new Error('credentials unavailable'); });
    await expect(executeMetaToolkitWrite('u1', activate, deps)).rejects.toThrow(/Could not run the Meta tracking check/);
  });
});

describe('the waiver is approved only through the bound preview', () => {
  it('confirming a waiver preview dispatches with an HMAC bound to that exact write', async () => {
    const deps = makeDeps(blocked);
    const preview: any = await executeMetaToolkitWrite('u1', activate, deps);
    const res: any = await executeMetaToolkitWrite('u1', { ...activate, confirm: true, preview_token: preview.preview_token }, deps);

    expect(res).toMatchObject({ success: true, verification: 'CONFIRMED' });
    const sent = (deps.dispatch as jest.Mock).mock.calls[0][1];
    const { tracking_waiver_token: token, ...call } = sent;
    expect(token).toBe(computeToolkitTrackingWaiverDigest(SECRET, call));
    expect(call.params).toEqual({ status: 'ACTIVE' });
  });

  it('a passing launch is dispatched with no waiver token', async () => {
    const deps = makeDeps(passes());
    const preview: any = await executeMetaToolkitWrite('u1', activate, deps);
    await executeMetaToolkitWrite('u1', { ...activate, confirm: true, preview_token: preview.preview_token }, deps);
    expect((deps.dispatch as jest.Mock).mock.calls[0][1]).not.toHaveProperty('tracking_waiver_token');
  });

  it('refuses a waiver the previewed call did not carry', async () => {
    const check = jest.fn().mockImplementationOnce(passes()).mockImplementation(blocked);
    const deps = makeDeps(check);
    const preview: any = await executeMetaToolkitWrite('u1', activate, deps);
    expect(preview.preview).not.toContain('WAIVED');

    // By confirm time the launch would block; the approved preview never mentioned a waiver.
    const res: any = await executeMetaToolkitWrite('u1', { ...activate, confirm: true, preview_token: preview.preview_token }, deps);
    expect(res.status).toBe('PREVIEW_MISMATCH');
    expect(res.preview).toContain('TRACKING CHECK WILL BE WAIVED');
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it('a waiver token from one write does not confirm a different write', async () => {
    const deps = makeDeps(blocked);
    const preview: any = await executeMetaToolkitWrite('u1', activate, deps);
    const other = { ...activate, campaign_id: '888' };
    const res: any = await executeMetaToolkitWrite('u1', { ...other, confirm: true, preview_token: preview.preview_token }, deps);
    expect(res.status).toBe('PREVIEW_MISMATCH');
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it.each(['override_tracking_check', 'tracking_override_token'])('caller params.%s is still refused', async (key) => {
    const deps = makeDeps(passes());
    await expect(executeMetaToolkitWrite('u1', { ...activate, params: { status: 'ACTIVE', [key]: true } }, deps))
      .rejects.toThrow(/not available to external Meta Toolkit callers/);
    expect(deps.preview).not.toHaveBeenCalled();
  });
});

describe('AgentModeService toolkit seams', () => {
  let service: AgentModeService;
  const call = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', resolvedAccountId: '111', campaign_id: '999', params: { status: 'ACTIVE' } };

  beforeEach(() => {
    jest.restoreAllMocks();
    service = new AgentModeService();
  });

  it('honours a waiver only when its HMAC matches the dispatched write', async () => {
    const dispatchSpy = jest.spyOn(service as any, 'dispatchAuthorizedMetaWrite').mockResolvedValue({ success: true });
    const good = computeToolkitTrackingWaiverDigest(getJwtSecret(), call);

    await service.dispatchToolkitConfirmedMetaWrite('u1', { ...call, tracking_waiver_token: good });
    await service.dispatchToolkitConfirmedMetaWrite('u1', { ...call, tracking_waiver_token: 'forged' });
    await service.dispatchToolkitConfirmedMetaWrite('u1', { ...call, campaign_id: '888', tracking_waiver_token: good });
    await service.dispatchToolkitConfirmedMetaWrite('u1', call);

    expect(dispatchSpy.mock.calls.map(c => c[8])).toEqual([true, false, false, false]);
    // The token is a gate flag, never a Meta field.
    expect(dispatchSpy.mock.calls[0][7]).toEqual({ status: 'ACTIVE' });
  });

  it('runs the gate as a dry run at preview time and maps its verdict', async () => {
    const gateSpy = jest.spyOn(service as any, 'runLaunchTrackingGate')
      .mockResolvedValueOnce({ proceed: true, notes: ['n1'] })
      .mockResolvedValueOnce({ proceed: false, blockResult: { error: BLOCK } })
      .mockResolvedValueOnce(undefined);

    await expect(service.toolkitMetaTrackingCheck('u1', call)).resolves.toEqual({ gated: true, proceed: true, notes: ['n1'] });
    await expect(service.toolkitMetaTrackingCheck('u1', call)).resolves.toEqual({ gated: true, proceed: false, reason: BLOCK, notes: [] });
    await expect(service.toolkitMetaTrackingCheck('u1', call)).resolves.toEqual({ gated: false, proceed: true, notes: [] });
    // override=false, no session, dryRun=true
    expect(gateSpy.mock.calls[0].slice(8)).toEqual([false, undefined, true]);
  });

  it('a write that starts no delivery is not gated and touches nothing', async () => {
    const creds = jest.spyOn(service as any, 'getMetaCredentials');
    await expect(service.toolkitMetaTrackingCheck('u1', { ...call, params: { name: 'rename' } }))
      .resolves.toEqual({ gated: false, proceed: true, notes: [] });
    expect(creds).not.toHaveBeenCalled();
  });

  it('an ad set optimization goal change reaches the gate (req 5)', async () => {
    jest.spyOn(service as any, 'getMetaCredentials').mockRejectedValue(new Error('gate reached'));
    await expect(service.toolkitMetaTrackingCheck('u1', {
      entity_type: 'AD_SET', action: 'UPDATE', account_id: '111', ad_set_id: 's1', params: { optimization_goal: 'OFFSITE_CONVERSIONS' },
    })).rejects.toThrow('gate reached');
  });

  it('dispatch attaches the gate notes to a launch it let through', async () => {
    jest.spyOn(service as any, 'checkMetaBudgetChange').mockResolvedValue(null);
    jest.spyOn(service as any, 'runLaunchTrackingGate').mockResolvedValue({ proceed: true, notes: ['note'] });
    jest.spyOn(service as any, 'manageMetaAdsCampaigns').mockResolvedValue({ success: true, message: 'updated' });
    const res: any = await (service as any).dispatchAuthorizedMetaWrite('u1', 'CAMPAIGN', 'UPDATE', '111', '999', undefined, undefined, { status: 'ACTIVE' }, false, undefined);
    expect(res).toMatchObject({ success: true, trackingNotes: ['note'] });
  });
});
