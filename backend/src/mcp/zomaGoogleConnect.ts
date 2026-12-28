/**
 * ENG-3135 — Google Ads connect for a Zoma (MCP) user, finished on Zoma's own pages.
 *
 * The connect link from zoma_status carries `zoma: ZOMA_MCP_SETUP` in its signed OAuth state, so
 * /api/oauth/google-ads/callback forwards here instead of the AgentWeb (Emma) portal. The state's
 * user is finalized server-side (never the browser's portal session), the account picker is a Zoma
 * page, and every end state points back to the agent.
 *
 * The signed state is a bearer link (15 minutes, not bound to a browser), like the Meta connect link: whoever
 * completes consent with it connects THEIR Google account to that user. So nothing is connected before a page has
 * named that Zoma account and the person clicked Connect (ENG-3808). It is minted for the user's own agent;
 * these pages re-issue it only within an hour of that first link (ENG-2840, zomaSetupLinks.ts).
 *
 * Connecting is read-only toward Google: it lists accounts and stores a connected_accounts row. It
 * creates no campaign, budget, billing setup or account, and sets no country/currency/time zone. A
 * user with no Google Ads account is shown how to create one themselves, without a campaign.
 */
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';
import {
  defaultZomaLinkCodec,
  ZOMA_GOOGLE_SELECT_PATH,
  ZOMA_MCP_SETUP,
  zomaChainIat,
  zomaMayReissue,
  zomaMcpStateClaims,
  zomaStateIsFor,
  type ZomaLinkCodec,
  type ZomaStateClaims,
} from './zomaSetupLinks';
import { ZOMA_GOOGLE_NEW_ACCOUNT_STEPS } from './zomaAdsExperience';
import { ZOMA_AGENT_CONTINUES, ZOMA_BACK_TO_AGENT, type BrowserStep } from './zomaDeviceFlow';
import { confirmConnectStep, NO_ACCOUNT_EMAIL, zomaAccountEmail, zomaUserEmail } from './zomaConnectConfirm';
import { clearZomaConnectFailure, defaultZomaConnectFailureStore, isSpentAuthorizationCode, noteZomaConnectFailure, type ZomaConnectFailureStore } from './zomaConnectFailure';
import { logZomaSetup } from './zomaSetupLog';
import { googleToolkitEnabled } from './zomaToolDefinitions';
import { GoogleAdsInsufficientScopesError, googleAdsErrorCodes } from '../services/googleAdsOAuthErrors';
import type { GoogleAdsConnectResult, GoogleAdsFinalizeResult } from '../services/googleAdsOAuthFinalize';

type PageStep = Extract<BrowserStep, { kind: 'page' }>;

export interface ZomaGoogleDeps {
  links: ZomaLinkCodec;
  /** Verifies a Google OAuth state exactly as the portal does; null when invalid/expired. */
  verifyState: (state: unknown) => ZomaStateClaims | null;
  finalize: (userId: string, code: string) => Promise<GoogleAdsFinalizeResult>;
  connect: (userId: string, tokenSessionId: string, customerIds: string[]) => Promise<GoogleAdsConnectResult>;
  /** A connect link; `chainIat` is passed when one of these pages re-issues it. */
  mintLink: (userId: string, chainIat?: number) => Promise<string>;
  /** The Zoma login's email, to show whose account is being connected; undefined when unknown. */
  getUserEmail?: (userId: string) => Promise<string | undefined>;
  /** ZOMA_GOOGLE_ENABLED; defaults to googleToolkitEnabled(). Off: these pages are not offered. */
  enabled?: () => boolean;
  /** Where a failed connect is recorded for the waiting agent (zoma_status). Absent: not recorded. */
  connectFailures?: ZomaConnectFailureStore;
}

export const defaultZomaGoogleDeps: ZomaGoogleDeps = {
  links: defaultZomaLinkCodec,
  verifyState: (state) => {
    if (typeof state !== 'string' || !state) return null;
    try {
      const claims = jwt.verify(state, getJwtSecret());
      return typeof claims === 'object' && claims ? (claims as ZomaStateClaims) : null;
    } catch {
      return null;
    }
  },
  finalize: async (userId, code) => (await import('../services/googleAdsOAuthFinalize')).finalizeGoogleAdsOAuth({ userId, code }),
  connect: async (userId, tokenSessionId, customerIds) =>
    (await import('../services/googleAdsOAuthFinalize')).connectGoogleAdsAccounts({ userId, tokenSessionId, customerIds }),
  mintLink: async (userId, chainIat) =>
    (await import('../services/googleAdsConnectUrl')).buildGoogleAdsConnectUrl(userId, zomaMcpStateClaims('google_ads', chainIat)),
  getUserEmail: zomaUserEmail,
  connectFailures: defaultZomaConnectFailureStore,
};

/** ZOMA_GOOGLE_ENABLED off: a Zoma Google page names nothing Google-specific. */
const UNAVAILABLE: PageStep = {
  kind: 'page',
  status: 404,
  title: 'Zoma setup',
  message: `This link is not available.\n\n${ZOMA_BACK_TO_AGENT}`,
};

const googleOff = (deps: ZomaGoogleDeps) => !(deps.enabled ?? googleToolkitEnabled)();

const EXPIRED: PageStep = {
  kind: 'page',
  status: 400,
  title: 'Zoma setup',
  message: `This Google Ads connection link is invalid or has expired.\n\n${ZOMA_BACK_TO_AGENT}`,
};

/** Google lists the account but reports it not enabled (signup unfinished, or deactivated). */
const UNFINISHED_ACCOUNT_STEPS: readonly string[] = [
  'Open https://ads.google.com signed in with the same Google account and look at that account first. If its setup is unfinished, finish it there; do not create another account yet.',
  'Check the billing country, currency and time zone Google shows for it. Google does not let anyone change the currency or time zone once the account exists, and Zoma cannot change any of them. If they are wrong, create a new account yourself and choose them yourself.',
  'If Google pushes you to build a campaign, do not: choose "Create an account without a campaign" (if you only see a Smart campaign setup, look for "Switch to Expert Mode" first).',
];

/** A manager (MCC) login with no active client ad account under it. */
const MANAGER_ONLY_STEPS: readonly string[] = [
  'Connect again in a minute in case Google had a temporary problem listing the accounts under your manager.',
  'Or connect again and sign in with the Google account that owns the ad account itself (not only the manager login).',
  'Or, in Google Ads, make sure the client ad account under your manager is active (not cancelled or still being set up). Zoma only connects active ad accounts.',
];

const NOTHING_CHANGED = 'Connecting only reads your accounts — no campaign was created and nothing was spent.';

/** Undefined once the chain is past the re-issue window (ENG-2840) or when minting fails. */
async function retryLink(userId: string, chainIat: number | undefined, deps: ZomaGoogleDeps): Promise<string | undefined> {
  if (!zomaMayReissue(chainIat, Date.now())) {
    logZomaSetup({ userId, step: 'google_link', outcome: 'rejected', reason: 'reissue_window_over' });
    return undefined;
  }
  try {
    return await deps.mintLink(userId, chainIat);
  } catch (error) {
    logZomaSetup({ userId, step: 'google_link', outcome: 'error', reason: error });
    return undefined;
  }
}

interface FailedPage {
  status: number;
  title: string;
  message: string;
  steps?: readonly string[];
  /** False when this page can also follow a connect that already succeeded (a reloaded page): not reported as a failure. */
  record?: boolean;
}

async function failedPage(userId: string, chainIat: number | undefined, deps: ZomaGoogleDeps, { status, title, message, steps, record = true }: FailedPage): Promise<PageStep> {
  if (record) await noteZomaConnectFailure(deps.connectFailures, userId, 'google_ads', { title, message });
  const retryUrl = await retryLink(userId, chainIat, deps);
  return {
    kind: 'page',
    status,
    title,
    message: retryUrl ? message : `${message}\n\n${ZOMA_BACK_TO_AGENT}`,
    ...(steps ? { steps } : {}),
    ...(retryUrl ? { retryUrl, retryLabel: 'Connect Google Ads again' } : {}),
  };
}

const connectedPage = (count: number): PageStep => ({
  kind: 'page',
  status: 200,
  title: 'Google Ads connected',
  message: `Thank you. Your Google Ads ${count === 1 ? 'account is' : 'accounts are'} connected to Zoma. ${NOTHING_CHANGED}\n\n${ZOMA_AGENT_CONTINUES}`,
  done: true,
});

/** Nothing to connect: say why (unfinished account, manager without clients, or no account), never "create one" when one exists. */
function noConnectableAccountPage(userId: string, chainIat: number | undefined, result: GoogleAdsFinalizeResult, deps: ZomaGoogleDeps): Promise<PageStep> {
  if (result.notEnabledCustomerIds.length > 0) {
    const ids = result.notEnabledCustomerIds.filter((id) => /^\d+$/.test(id)).join(', ');
    logZomaSetup({ userId, step: 'google_callback', outcome: 'failed', reason: 'google_ads_account_not_enabled' });
    return failedPage(userId, chainIat, deps, {
      status: 400,
      title: 'Google Ads account not finished',
      message: `Google found a Google Ads account on this login${ids ? ` (${ids})` : ''}, but it is not active — its setup was started and not finished, or it was deactivated. Zoma did not create it and did not change it.`,
      steps: [...UNFINISHED_ACCOUNT_STEPS, 'Then connect Google Ads again.'],
    });
  }
  if (result.accountTree.length > 0) {
    logZomaSetup({ userId, step: 'google_callback', outcome: 'failed', reason: 'manager_without_connectable_accounts' });
    return failedPage(userId, chainIat, deps, {
      status: 400,
      title: 'No active Google Ads account to connect',
      message: 'Google shared a manager (MCC) account on this login, but Zoma could not find an active ad account under it to connect (this can also be a temporary Google problem). Zoma did not create or change anything.',
      steps: MANAGER_ONLY_STEPS,
    });
  }
  logZomaSetup({ userId, step: 'google_callback', outcome: 'failed', reason: 'no_google_ads_accounts' });
  return noGoogleAdsAccountPage(userId, chainIat, deps);
}

function noGoogleAdsAccountPage(userId: string, chainIat: number | undefined, deps: ZomaGoogleDeps): Promise<PageStep> {
  return failedPage(userId, chainIat, deps, {
    status: 400,
    title: 'No Google Ads account found',
    message: 'Google did not share any Google Ads accounts. If you already have one, connect again and sign in with the Google account that owns it. If you do not have one yet, create it yourself first (a few minutes), then connect again:',
    steps: ZOMA_GOOGLE_NEW_ACCOUNT_STEPS,
  });
}

/** GET /api/zoma/google/callback — finalized server-side for the signed state's user. */
export async function completeGoogleConnect(
  params: { code?: unknown; state?: unknown; error?: unknown },
  deps: ZomaGoogleDeps = defaultZomaGoogleDeps,
): Promise<BrowserStep> {
  if (googleOff(deps)) {
    logZomaSetup({ step: 'google_callback', outcome: 'rejected', reason: 'google_disabled' });
    return UNAVAILABLE;
  }
  const claims = deps.verifyState(params.state);
  if (!claims || claims.zoma !== ZOMA_MCP_SETUP || typeof claims.userId !== 'string' || !claims.userId) {
    logZomaSetup({ step: 'google_callback', outcome: 'rejected', reason: claims ? 'not_a_zoma_state' : 'invalid_state' });
    return EXPIRED;
  }
  const userId = claims.userId;
  if (!zomaStateIsFor('google_ads', claims)) {
    logZomaSetup({ userId, step: 'google_callback', outcome: 'rejected', reason: 'other_platform_state' });
    return EXPIRED;
  }
  const chainIat = zomaChainIat(claims);
  if (params.error !== undefined || typeof params.code !== 'string' || !params.code) {
    const reason = typeof params.error === 'string' ? params.error : 'no_code';
    logZomaSetup({ userId, step: 'google_callback', outcome: 'denied', reason });
    return failedPage(userId, chainIat, deps, {
      status: 400,
      title: 'Google Ads not connected',
      message: 'Google Ads was not connected. Zoma needs read access to your Google Ads account to continue.',
    });
  }

  // Whose account this connects must be nameable on the confirm page. Without an email it cannot be, so do not proceed
  // (and do not exchange the OAuth code).
  const email = await zomaAccountEmail(userId, deps.getUserEmail);
  if (!email) {
    logZomaSetup({ userId, step: 'google_callback', outcome: 'rejected', reason: 'no_account_email' });
    return failedPage(userId, chainIat, deps, { status: 502, title: 'Google Ads not connected', message: NO_ACCOUNT_EMAIL });
  }

  let result: GoogleAdsFinalizeResult;
  try {
    result = await deps.finalize(userId, params.code);
  } catch (error) {
    const codes = googleAdsErrorCodes(error);
    // Google answers 401 NOT_ADS_USER when this login has never used Google Ads: that is "no account", not a failure.
    if (codes.includes('NOT_ADS_USER')) {
      logZomaSetup({ userId, step: 'google_callback', outcome: 'failed', reason: 'no_google_ads_accounts [NOT_ADS_USER]' });
      return noGoogleAdsAccountPage(userId, chainIat, deps);
    }
    const scopes = error instanceof GoogleAdsInsufficientScopesError;
    const spent = !scopes && isSpentAuthorizationCode(error);
    const reason = scopes ? 'insufficient_scopes' : spent ? 'authorization_code_already_used' : `${error instanceof Error ? error.message : error}${codes.length ? ` [${codes.join(',')}]` : ''}`;
    logZomaSetup({ userId, step: 'google_callback', outcome: 'failed', reason });
    if (scopes) {
      return failedPage(userId, chainIat, deps, {
        status: 422,
        title: 'Google Ads not connected',
        message: 'Google Ads permission was not granted. Try again and allow all requested permissions (a Google Workspace admin can also restrict third-party apps).',
      });
    }
    // Only a spent code (a reloaded page, which may follow a connect that succeeded) goes unreported.
    return failedPage(userId, chainIat, deps, spent
      ? { status: 502, title: 'Google Ads not connected', message: 'We could not finish connecting Google Ads. Please try again. (If this page was reloaded after it said "Google Ads connected", you are already done.)', record: false }
      : { status: 502, title: 'Google Ads not connected', message: 'We could not finish connecting Google Ads. Please try again.' });
  }

  const leaves = result.connectableLeaves;
  if (leaves.length === 0) return noConnectableAccountPage(userId, chainIat, result, deps);
  logZomaSetup({ userId, step: 'google_callback', outcome: 'ok', reason: `${leaves.length}_ad_accounts` });
  // Never connect on arrival, not even a single account: see zomaConnectConfirm.ts.
  const googleAccounts = leaves.map((l) => ({ customer_id: l.customerId, name: l.name, currency: l.currency }));
  const token = deps.links.sign(
    { purpose: 'pick_google_account', zoma: ZOMA_MCP_SETUP, uid: userId, chainIat, tokenSessionId: result.tokenSessionId, googleAccounts },
    600, // the parked token session lives 10 minutes
  );
  return picker(token, googleAccounts, email);
}

function picker(token: string, accounts: Array<{ customer_id: string; name: string; currency: string }>, zomaAccount: string, problem?: string): BrowserStep {
  return confirmConnectStep({
    platform: 'Google',
    action: ZOMA_GOOGLE_SELECT_PATH,
    token,
    accounts: accounts.map((a) => ({ account_id: a.customer_id, name: a.name, currency: a.currency })),
    zomaAccount,
    problem,
  });
}

async function connectAccounts(userId: string, chainIat: number | undefined, tokenSessionId: string, customerIds: string[], deps: ZomaGoogleDeps): Promise<BrowserStep> {
  let result: GoogleAdsConnectResult;
  try {
    result = await deps.connect(userId, tokenSessionId, customerIds);
  } catch (error) {
    logZomaSetup({ userId, step: 'google_connect', outcome: 'failed', reason: error });
    return failedPage(userId, chainIat, deps, { status: 502, title: 'Google Ads not connected', message: 'We could not save your Google Ads account.' });
  }
  if (!result.ok) {
    logZomaSetup({ userId, step: 'google_connect', outcome: 'rejected', reason: result.reason });
    return failedPage(userId, chainIat, deps, { status: 400, title: 'Google Ads not connected', message: 'This connection expired before it finished. (If it already said "Google Ads connected", you are already done.)', record: false });
  }
  await clearZomaConnectFailure(deps.connectFailures, userId);
  logZomaSetup({ userId, step: 'google_connect', outcome: 'ok', reason: `${result.connected}_ad_accounts` });
  return connectedPage(result.connected);
}

/** POST /api/zoma/google/select — only accounts Google offered (carried in the signed picker link) can be chosen. */
export async function selectGoogleAccounts(
  params: { t?: unknown; account_id?: unknown },
  deps: ZomaGoogleDeps = defaultZomaGoogleDeps,
): Promise<BrowserStep> {
  if (googleOff(deps)) {
    logZomaSetup({ step: 'google_connect', outcome: 'rejected', reason: 'google_disabled' });
    return UNAVAILABLE;
  }
  const claims = deps.links.verify(params.t, 'pick_google_account');
  if (!claims || claims.zoma !== ZOMA_MCP_SETUP || !claims.uid || !claims.tokenSessionId || !Array.isArray(claims.googleAccounts)) {
    logZomaSetup({ step: 'google_connect', outcome: 'rejected', reason: 'invalid_picker_link' });
    return { ...EXPIRED, message: `This page has expired.\n\n${ZOMA_BACK_TO_AGENT}` };
  }
  const wanted = new Set((Array.isArray(params.account_id) ? params.account_id : [params.account_id]).filter((v): v is string => typeof v === 'string'));
  const chosen = claims.googleAccounts.filter((a) => wanted.has(a.customer_id));
  if (chosen.length === 0) {
    const email = await zomaAccountEmail(claims.uid, deps.getUserEmail);
    if (!email) return { ...EXPIRED, message: `This page has expired.\n\n${ZOMA_BACK_TO_AGENT}` };
    return picker(params.t as string, claims.googleAccounts, email, 'Choose at least one Google Ads account.');
  }
  return connectAccounts(claims.uid, zomaChainIat(claims), claims.tokenSessionId, chosen.map((a) => a.customer_id), deps);
}
