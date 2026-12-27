/**
 * ENG-3142 — X (Twitter) Ads connect for a Zoma user (OAuth 1.0a, 3-legged).
 *
 *   zoma_status → signed start link (15 min, bound to the user, purpose x_ads_connect)
 *   GET /api/oauth/x-ads/start?t=…   → request_token (our callback) → redirect to X authorize
 *   GET /api/oauth/x-ads/callback    → access_token → list the ad accounts this X login can
 *                                      manage → one connected_accounts row (platform x_ads) per
 *                                      account, token + secret encrypted → "return to your agent".
 *
 * Like the Google/Meta Zoma links, the start link is a bearer link: whoever approves on X with it
 * connects THEIR X login to that user. The pending request-token secret lives in memory for 15
 * minutes and is single use (same pattern as routes/twitterAuth.ts PKCE sessions).
 *
 * Connecting is read-only toward X: it lists accounts; it creates no campaign or funding instrument.
 * Everything here 404s while ZOMA_X_ADS_ENABLED is off.
 */
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';
import type { CreateAccountInput, PlatformType } from '../services/connectedAccountsDb';
import { xAccessToken, xAdsListAll, xAuthorizeUrl, xRequestToken, type XFetch } from '../services/xAdsClient';
import type { XAdsCredentials } from '../utils/secretsManager';
import { xAdsToolkitEnabled } from './zomaToolDefinitions';
import { ZOMA_AGENT_CONTINUES } from './zomaPageText';
import { clearZomaConnectFailure, defaultZomaConnectFailureStore, noteZomaConnectFailure, type ZomaConnectFailureStore } from './zomaConnectFailure';
import { logZomaSetup } from './zomaSetupLog';

export const X_ADS_START_PATH = '/api/oauth/x-ads/start';
export const X_ADS_CALLBACK_PATH = '/api/oauth/x-ads/callback';
const LINK_TTL_S = 15 * 60;
const PENDING_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_PER_USER = 5;
const PURPOSE = 'x_ads_connect';

export function buildXAdsConnectLink(userId: string, backendUrl: string, secret: string = getJwtSecret()): string {
  const t = jwt.sign({ sub: userId, purpose: PURPOSE }, secret, { expiresIn: LINK_TTL_S });
  return `${backendUrl.replace(/\/+$/, '')}${X_ADS_START_PATH}?t=${encodeURIComponent(t)}`;
}

export function verifyXAdsConnectLink(t: unknown, secret: string = getJwtSecret()): string | null {
  if (typeof t !== 'string' || !t) return null;
  try {
    const payload = jwt.verify(t, secret) as any;
    return payload?.purpose === PURPOSE && typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

interface PendingConnect { userId: string; tokenSecret: string; expires: number }

/** In-memory, single-use, per-user-capped store of request-token secrets keyed by oauth_token. */
export class PendingXConnects {
  private readonly pending = new Map<string, PendingConnect>();

  add(token: string, userId: string, tokenSecret: string, now: number): boolean {
    for (const [k, v] of this.pending) if (v.expires <= now) this.pending.delete(k);
    if ([...this.pending.values()].filter((p) => p.userId === userId).length >= MAX_PENDING_PER_USER) return false;
    this.pending.set(token, { userId, tokenSecret, expires: now + PENDING_TTL_MS });
    return true;
  }

  take(token: string, now: number): PendingConnect | null {
    const hit = this.pending.get(token);
    this.pending.delete(token);
    return hit && hit.expires > now ? hit : null;
  }
}

export interface ZomaXAdsConnectDeps {
  enabled: () => boolean;
  backendUrl: () => string;
  getAppCredentials: () => Promise<XAdsCredentials>;
  encrypt: (plaintext: string, userId: string) => string;
  saveAccount: (userId: string, platform: PlatformType, input: CreateAccountInput) => Promise<unknown>;
  pending: PendingXConnects;
  now: () => number;
  fetchImpl?: XFetch;
  /** Where a failed connect is recorded for the waiting agent (zoma_status). Absent: not recorded. */
  connectFailures?: ZomaConnectFailureStore;
}

export type XConnectStep =
  | { kind: 'redirect'; url: string }
  | { kind: 'page'; status: number; title: string; body: string };

const BACK = 'You can now go back to your agent and ask it to check your Zoma status.';
const page = (status: number, title: string, body: string): XConnectStep => ({ kind: 'page', status, title, body });

export async function startXAdsConnect(t: unknown, deps: ZomaXAdsConnectDeps): Promise<XConnectStep> {
  if (!deps.enabled()) return page(404, 'Not found', 'Not found.');
  const userId = verifyXAdsConnectLink(t);
  if (!userId) return page(400, 'Link expired', `This X Ads connect link is invalid or expired.\n\n${BACK}`);
  const app = await deps.getAppCredentials();
  const callback = `${deps.backendUrl().replace(/\/+$/, '')}${X_ADS_CALLBACK_PATH}`;
  const requestToken = await xRequestToken(app, callback, deps.fetchImpl);
  if (!deps.pending.add(requestToken.token, userId, requestToken.tokenSecret, deps.now())) {
    return page(429, 'Too many attempts', `Too many pending X Ads connects. Please wait 15 minutes.\n\n${BACK}`);
  }
  return { kind: 'redirect', url: xAuthorizeUrl(requestToken.token) };
}

export async function completeXAdsConnect(query: { oauth_token?: unknown; oauth_verifier?: unknown; denied?: unknown }, deps: ZomaXAdsConnectDeps): Promise<XConnectStep> {
  if (!deps.enabled()) return page(404, 'Not found', 'Not found.');
  if (typeof query.denied === 'string') {
    const declined = deps.pending.take(query.denied, deps.now());
    const title = 'X Ads not connected';
    const message = 'You declined access on X, so nothing was connected.';
    if (declined) await noteZomaConnectFailure(deps.connectFailures, declined.userId, 'x_ads', { title, message }, deps.now());
    return page(200, title, `${message}\n\n${BACK}`);
  }
  if (typeof query.oauth_token !== 'string' || typeof query.oauth_verifier !== 'string') {
    return page(400, 'Missing parameters', `X did not return the expected parameters.\n\n${BACK}`);
  }
  const pending = deps.pending.take(query.oauth_token, deps.now());
  if (!pending) return page(400, 'Link expired', `This X Ads connect attempt expired or was already used.\n\n${BACK}`);

  const userId = pending.userId;
  // Each step that can throw ends on its own page, recorded for the waiting agent exactly as shown. The provider's
  // error text (X's response body, our table names) goes only to the scrubbed setup log, never onto the page.
  const failed = async (step: string, error: unknown, message: string): Promise<XConnectStep> => {
    logZomaSetup({ userId, step, outcome: 'failed', reason: error });
    const title = 'X Ads not connected';
    await noteZomaConnectFailure(deps.connectFailures, userId, 'x_ads', { title, message }, deps.now());
    return page(502, title, `${message}\n\n${BACK}`);
  };

  let app: XAdsCredentials;
  let access: Awaited<ReturnType<typeof xAccessToken>>;
  try {
    app = await deps.getAppCredentials();
    access = await xAccessToken(app, { token: query.oauth_token, tokenSecret: pending.tokenSecret }, query.oauth_verifier, deps.fetchImpl);
  } catch (error) {
    return failed('x_ads_token_exchange', error, 'X did not finish the connection, so nothing was connected. Ask your agent for a fresh X Ads connect link and try again.');
  }
  let accounts: any[];
  try {
    accounts = await xAdsListAll({
      path: '/accounts',
      credentials: { ...app, token: access.token, tokenSecret: access.tokenSecret },
      fetchImpl: deps.fetchImpl,
    });
  } catch (error) {
    return failed('x_ads_list_accounts', error, 'X did not share your X Ads accounts just now, so nothing was connected. Ask your agent for a fresh X Ads connect link and try again.');
  }
  const usable = accounts.filter((a) => a && a.id && !a.deleted);
  if (!usable.length) {
    const title = 'No X Ads account';
    const message = `This X login (@${access.screenName ?? 'unknown'}) cannot manage any X Ads account. Create one at https://ads.x.com (or ask its owner to add you).`;
    await noteZomaConnectFailure(deps.connectFailures, userId, 'x_ads', { title, message }, deps.now());
    return page(200, title, `${message}\n\n${BACK}`);
  }
  try {
    for (const a of usable) {
      await deps.saveAccount(userId, 'x_ads', {
        account_id: String(a.id),
        account_name: String(a.name ?? a.id),
        config: {
          account_type: 'x_ads',
          ad_account_id: String(a.id),
          access_token: deps.encrypt(access.token, userId),
          access_token_secret: deps.encrypt(access.tokenSecret, userId),
          token_expires_at: 0,
          x_user_id: access.userId,
          screen_name: access.screenName,
          currency: a.currency,
          timezone: a.timezone,
        },
      });
    }
  } catch (error) {
    return failed('x_ads_save', error, 'Zoma could not save your X Ads connection, so it may be incomplete. Ask your agent for a fresh X Ads connect link and try again.');
  }
  await clearZomaConnectFailure(deps.connectFailures, userId);
  return page(200, 'X Ads connected', `Thank you. Your X Ads ${usable.length === 1 ? 'account is' : 'accounts are'} connected to Zoma: ${usable.map((a) => a.name ?? a.id).join(', ')}.\n\n${ZOMA_AGENT_CONTINUES}`);
}

export function defaultZomaXAdsConnectDeps(): ZomaXAdsConnectDeps {
  return {
    enabled: () => xAdsToolkitEnabled(),
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    backendUrl: () => (require('./oauth/authChallenge') as typeof import('./oauth/authChallenge')).getBackendUrl(),
    getAppCredentials: async () => (await import('../utils/secretsManager')).getXAdsCredentials(),
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    encrypt: (plaintext, userId) => (require('../utils/crypto') as typeof import('../utils/crypto')).encryptPassword(plaintext, userId),
    saveAccount: async (userId, platform, input) => (await import('../services/connectedAccountsDb')).createAccount(userId, platform, input, { resetSharing: true }),
    pending: defaultPendingXConnects,
    now: () => Date.now(),
    connectFailures: defaultZomaConnectFailureStore,
  };
}

export const defaultPendingXConnects = new PendingXConnects();
