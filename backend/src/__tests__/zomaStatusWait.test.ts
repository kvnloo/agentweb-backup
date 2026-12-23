/**
 * zoma_status wait=true: after handing the user a setup link, the agent waits inside the call and carries on
 * by itself the moment the user finishes in the browser, instead of the user coming back to say so.
 *  - returns as soon as the setup state changes (e.g. Meta connected), reading state without minting links;
 *  - otherwise returns after ZOMA_STATUS_WAIT_MS with "no change yet" and is not billed;
 *  - a status that hands out a link tells the agent to wait; one with nothing to do does not;
 *  - the "connected" pages tell the user they can close the tab.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'zoma-status-wait-test-secret';

jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../services/journeyTracking', () => ({ aliasJourney: jest.fn(), anonymousSetupId: (id: string) => id, trackJourney: jest.fn() }));
jest.mock('../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), noteSignup: jest.fn(), zomaMilestone: jest.fn() }));

import {
  runZomaTool,
  ZOMA_STATUS_WAIT_MS,
  ZOMA_STATUS_WAIT_POLL_MS,
  zomaWaitHint,
  type ZomaOnboardingDeps,
} from '../mcp/zomaOnboarding';
import { ZOMA_AGENT_CONTINUES } from '../mcp/zomaDeviceFlow';

const NOW = 1_800_000_000_000;
const CONNECT = 'https://www.facebook.com/v25.0/dialog/oauth?auth_type=rerequest&state=s';
const metaAccount = (id = '111') => ({
  platform: 'meta',
  account_id: `act_${id}`,
  account_name: 'Shop',
  config: {
    account_type: 'ad_account', access_token: 'tok', ad_account_id: id, currency: 'USD', granted_scopes: ['ads_management'],
    has_meta_pages: true, meta_page_count: 1, accessible_page_ids: ['1'],
  },
});

/** Accounts returned by successive listAccounts calls: the user connects Meta after `connectAfter` reads. */
function deps(connectAfter: number | null) {
  let reads = 0;
  const sleep = jest.fn(async () => undefined);
  const d = {
    getUser: jest.fn().mockResolvedValue({ userId: 'u1', zomaAdsExperience: 'runs_ads', email: 'a@b.co' }),
    listAccounts: jest.fn(async () => {
      reads += 1;
      return connectAfter !== null && reads > connectAfter ? [metaAccount()] : [];
    }),
    findLiveCustomerId: jest.fn(),
    createCustomerForUser: jest.fn(),
    resolvePaymentMethod: jest.fn().mockResolvedValue({ hasPaymentMethod: true }),
    createPaymentMethodSetupSession: jest.fn(),
    buildMetaConnectUrl: jest.fn().mockResolvedValue(CONNECT),
    googleEnabled: () => false,
    xAdsEnabled: () => false,
    linkedInAdsEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.pro',
    now: () => NOW,
    getUsage: jest.fn(),
    saveAdsExperience: jest.fn().mockResolvedValue(undefined),
    sleep,
  } as unknown as ZomaOnboardingDeps & { sleep: jest.Mock; buildMetaConnectUrl: jest.Mock; listAccounts: jest.Mock; saveAdsExperience: jest.Mock };
  return d;
}

/** setup_state of a user with Meta not connected: what the agent saw when it handed out the link. */
const notConnectedState = async () => ((await runZomaTool('zoma_status', {}, { userId: 'u1' }, deps(null))) as any).setup_state as string;

describe('zoma_status wait=true', () => {
  it('returns as soon as the user connects Meta, and says so', async () => {
    const d = deps(3); // first read + 2 polls see nothing, the 3rd poll sees the account
    const result: any = await runZomaTool('zoma_status', { wait: true, since: await notConnectedState() }, { userId: 'u1' }, d);
    expect(result.waited).toEqual({ changed: true, seconds: (3 * ZOMA_STATUS_WAIT_POLL_MS) / 1000 });
    expect(d.sleep).toHaveBeenCalledTimes(3);
    expect(result.summary).toMatch(/^The user just finished a setup step/);
    expect(result.meta.ready).toBe(true);
  });

  it('waits without minting links: only the final status read builds one', async () => {
    const d = deps(null);
    await runZomaTool('zoma_status', { wait: true, since: await notConnectedState() }, { userId: 'u1' }, d);
    expect(d.buildMetaConnectUrl).toHaveBeenCalledTimes(1);
  });

  it('no change: returns after the wait limit with "no change yet" and tells the agent to call again', async () => {
    const d = deps(null);
    const result: any = await runZomaTool('zoma_status', { wait: true, since: await notConnectedState() }, { userId: 'u1' }, d);
    expect(d.sleep).toHaveBeenCalledTimes(Math.floor(ZOMA_STATUS_WAIT_MS / ZOMA_STATUS_WAIT_POLL_MS));
    expect(result.waited).toEqual({ changed: false, seconds: ZOMA_STATUS_WAIT_MS / 1000 });
    expect(result.summary).toMatch(/^No change yet/);
    expect(result.summary).toMatch(/call zoma_status with wait=true and since=[0-9a-f]{12} again/);
    expect(result.meta.link).toBe(CONNECT); // the link is still there to give again
  });

  it('a transient read failure while waiting is not treated as a change', async () => {
    const d = deps(null);
    d.listAccounts.mockImplementationOnce(async () => []).mockRejectedValueOnce(new Error('dynamo blip'));
    const result: any = await runZomaTool('zoma_status', { wait: true, since: await notConnectedState() }, { userId: 'u1' }, d);
    expect(result.waited.changed).toBe(false);
  });

  it('lenient inputs: wait null / false / "false" is a plain status call, "true" waits, a bad since is ignored (Opslane P2)', async () => {
    for (const w of [null, false, 'false', 'yes', 1]) {
      const d = deps(null);
      const r: any = await runZomaTool('zoma_status', { wait: w }, { userId: 'u1' }, d);
      expect(d.sleep).not.toHaveBeenCalled();
      expect(r.waited).toBeUndefined();
      expect(r.setup_state).toMatch(/^[0-9a-f]{12}$/);
    }
    const d = deps(null);
    const r: any = await runZomaTool('zoma_status', { wait: 'true', since: 'not-a-state' }, { userId: 'u1' }, d);
    expect(r.waited).toBeUndefined(); // a bad since is ignored, not an error; without since there is no wait
    expect(r.summary).toMatch(/To wait for the user, call zoma_status with wait=true and since=/);
    const w: any = await runZomaTool('zoma_status', { wait: 'true', since: await notConnectedState() }, { userId: 'u1' }, deps(null));
    expect(w.waited.changed).toBe(false); // "true" waits
  });

  it('a NEW ads-experience answer with wait does not wait (the user has not seen the link yet) and says so (Opslane P2)', async () => {
    const d = deps(null);
    (d.getUser as jest.Mock).mockResolvedValue({ userId: 'u1', zomaAdsExperience: null, email: 'a@b.co' });
    const r: any = await runZomaTool('zoma_status', { ads_experience: 'runs_ads', wait: true }, { userId: 'u1' }, d);
    expect(d.saveAdsExperience).toHaveBeenCalledWith('u1', 'runs_ads');
    expect(d.sleep).not.toHaveBeenCalled();
    expect(r.summary).toMatch(/^Answer recorded, so no wait this time/);
  });

  it('the SAME answer carried along on a wait call is not new: it waits as usual and saves nothing', async () => {
    const d = deps(null); // stored answer is runs_ads
    const r: any = await runZomaTool('zoma_status', { ads_experience: 'runs_ads', wait: true, since: await notConnectedState() }, { userId: 'u1' }, d);
    expect(d.saveAdsExperience).not.toHaveBeenCalled();
    expect(d.sleep).toHaveBeenCalled();
    expect(r.waited.changed).toBe(false);
  });

  it('wait without since does not wait: it returns the CURRENT status at once, so a step finished before the call shows (Opslane P1)', async () => {
    const d = deps(0); // the user already connected Meta before this call
    const r: any = await runZomaTool('zoma_status', { wait: true }, { userId: 'u1' }, d);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(r.waited).toBeUndefined();
    expect(r.meta.ready).toBe(true);
    expect(r.summary).toContain(`since=${r.setup_state}`);
  });

  it('a step finished between two calls is caught at once: since = the setup_state the agent last saw', async () => {
    const first: any = await runZomaTool('zoma_status', {}, { userId: 'u1' }, deps(null)); // gives the link
    expect(first.setup_state).toMatch(/^[0-9a-f]{12}$/);
    expect(first.summary).toContain(`since=${first.setup_state}`);
    // The user connects Meta before the agent's wait call starts.
    const d = deps(0);
    const result: any = await runZomaTool('zoma_status', { wait: true, since: first.setup_state }, { userId: 'u1' }, d);
    expect(result.waited).toEqual({ changed: true, seconds: 0 });
    expect(d.sleep).not.toHaveBeenCalled();
    expect(result.summary).toMatch(/^The user just finished a setup step/);
    expect(result.setup_state).not.toBe(first.setup_state);
  });

  it('with since unchanged, it waits as usual', async () => {
    const first: any = await runZomaTool('zoma_status', {}, { userId: 'u1' }, deps(null));
    const d = deps(null);
    const result: any = await runZomaTool('zoma_status', { wait: true, since: first.setup_state }, { userId: 'u1' }, d);
    expect(result.waited.changed).toBe(false);
    expect(result.summary).toContain(`since=${first.setup_state}`);
  });

  it('a change between the last poll and the final read still counts', async () => {
    const polls = Math.floor(ZOMA_STATUS_WAIT_MS / ZOMA_STATUS_WAIT_POLL_MS);
    const d = deps(1 + polls); // unchanged for the first read and every poll; connected only on the final read
    const result: any = await runZomaTool('zoma_status', { wait: true, since: await notConnectedState() }, { userId: 'u1' }, d);
    expect(result.waited.changed).toBe(true);
    expect(result.meta.ready).toBe(true);
  });

  it('a status that hands out a link tells the agent to wait; one with nothing to do does not', async () => {
    const needsMeta: any = await runZomaTool('zoma_status', {}, { userId: 'u1' }, deps(null));
    expect(needsMeta.summary).toContain(zomaWaitHint(needsMeta.setup_state));
    const allSet: any = await runZomaTool('zoma_status', {}, { userId: 'u1' }, deps(0));
    expect(allSet.meta.ready).toBe(true);
    expect(allSet.summary).not.toContain('wait=true');
  });

  it('a plain status call does not wait', async () => {
    const d = deps(null);
    const result: any = await runZomaTool('zoma_status', {}, { userId: 'u1' }, d);
    expect(d.sleep).not.toHaveBeenCalled();
    expect(result.waited).toBeUndefined();
  });
});

describe('the "connected" pages', () => {
  it('tell the user they can close the tab, with the old phrase as a fallback', () => {
    expect(ZOMA_AGENT_CONTINUES).toMatch(/You can close this tab\. Your agent carries on by itself\./);
    expect(ZOMA_AGENT_CONTINUES).toMatch(/"Check my Zoma setup"/);
  });
});
