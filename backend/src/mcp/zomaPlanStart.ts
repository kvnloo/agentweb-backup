/**
 * Start a Zoma plan from the website ("Start your plan" on zomamcp.com).
 *
 * A ChatGPT caller is never given a checkout link in the chat (OpenAI app rules §5.1; see
 * zomaBilling.ts restrictsInChatSelling), so this is where such a user starts a plan. Anyone with a
 * Zoma account may use it.
 *
 *   GET /api/zoma/plan/start     sets a short-lived state cookie and sends the browser to the Zoma
 *                                sign-in and consent page (/oauth/authorize) as the first-party client
 *                                `zoma-plan-start`, with PKCE.
 *   GET /api/zoma/plan/callback  checks the state against the cookie, redeems the sign-in code once
 *                                (no access token is issued), then by the user's plan:
 *                                  no plan               -> the same Stripe Checkout the chat link opens,
 *                                                           via /api/zoma/billing/checkout/:id
 *                                  trial or active       -> a page saying so (nothing to buy)
 *                                  no plan needed        -> a page saying so (early signup, open window)
 *                                  payment failed/pending-> that message
 *                                  billing off           -> "plans are not open yet"
 *
 * The state is `<issued-at seconds>.<random hex>`, held in an HttpOnly cookie on api.agentweb.pro and
 * echoed through the OAuth round trip. The callback refuses a state that does not match the browser's
 * own cookie, so nobody can send another person a callback link and make them pay for the wrong
 * account. The PKCE verifier is an HMAC of the state under the server secret, so nothing is stored:
 * the only rows written are the ones the OAuth flow already writes (the client row, the code row).
 */
import crypto from 'crypto';
import { mcpOAuthService } from './oauth/oauthService';
import { getBackendUrl, META_TOOLKIT_MCP_RESOURCE_PATH } from './oauth/authChallenge';
import {
  createZomaTrialCheckoutLink,
  defaultZomaBillingDeps,
  getZomaPlanSummary,
  ZOMA_SITE_URL,
  type ZomaPlanSummary,
} from './zomaBilling';
import type { ZomaBillingFunnelInput } from '../services/mcpUsageEventsService';
import { isEvaluationUser, requireActiveEvaluation } from '../services/evaluationPolicy';
import { getJwtSecret } from '../config/jwt';
import { AI_SOURCE_PARAM, safeAiSource, safeTrackingCode, TRACKING_CODE_PARAM } from '../services/signupTrackingCode';
import { ZOMA_PLAN_OAUTH_CLIENT_ID } from '../services/journeyAttribution';

export const ZOMA_PLAN_CLIENT_ID = ZOMA_PLAN_OAUTH_CLIENT_ID;
export const ZOMA_PLAN_CLIENT_NAME = 'Zoma (start your plan)';
export const ZOMA_PLAN_COOKIE = 'zoma_plan_state';
/** Time to sign in before the state expires. */
export const ZOMA_PLAN_STATE_TTL_SEC = 900;
export const ZOMA_PLAN_START_PATH = '/api/zoma/plan/start';
export const ZOMA_PLAN_CALLBACK_PATH = '/api/zoma/plan/callback';
/** The site page that links to ZOMA_PLAN_START_PATH; named on the pages here as the place to start again. */
export const ZOMA_START_PAGE_URL = `${ZOMA_SITE_URL}/start`;

export interface ZomaPlanStartDeps {
  now: () => number;
  backendUrl: () => string;
  secret: () => string;
  ensureClient: (redirectUri: string) => Promise<void>;
  consumeAuthCode: (code: string, redirectUri: string, verifier: string) => Promise<{ userId: string } | null>;
  /** Fails closed for a sandbox (evaluation) principal without an active evaluation, like MCP OAuth. */
  principalAllowed: (userId: string) => Promise<boolean>;
  /** Plan state only: never mints a checkout session. Undefined while billing is off. */
  getPlan: (userId: string) => Promise<ZomaPlanSummary | undefined>;
  /** The $1 trial (or returning-customer) checkout, as our /billing/checkout/:id redirect URL. */
  createCheckoutLink: (userId: string) => Promise<string>;
  recordFunnel: (input: ZomaBillingFunnelInput) => Promise<boolean>;
}

export const defaultZomaPlanStartDeps: ZomaPlanStartDeps = {
  now: () => Date.now(),
  backendUrl: getBackendUrl,
  secret: getJwtSecret,
  ensureClient: (redirectUri) => mcpOAuthService.ensureFirstPartyClient(ZOMA_PLAN_CLIENT_ID, ZOMA_PLAN_CLIENT_NAME, redirectUri),
  consumeAuthCode: (code, redirectUri, verifier) => mcpOAuthService.consumeAuthorizationCode(code, ZOMA_PLAN_CLIENT_ID, redirectUri, verifier),
  principalAllowed: async (userId) => {
    if (!isEvaluationUser(userId)) return true;
    try {
      await requireActiveEvaluation(userId);
      return true;
    } catch {
      return false;
    }
  },
  getPlan: (userId) => getZomaPlanSummary(userId, defaultZomaBillingDeps, { mintLink: false }),
  createCheckoutLink: (userId) => createZomaTrialCheckoutLink(userId, defaultZomaBillingDeps),
  recordFunnel: (input) => defaultZomaBillingDeps.recordFunnel(input),
};

export type ZomaPlanStartResult =
  | { kind: 'redirect'; url: string }
  | { kind: 'page'; status: number; title: string; text: string };

const base = (deps: Pick<ZomaPlanStartDeps, 'backendUrl'>) => deps.backendUrl().replace(/\/+$/, '');
export const zomaPlanCallbackUrl = (deps: Pick<ZomaPlanStartDeps, 'backendUrl'>) => `${base(deps)}${ZOMA_PLAN_CALLBACK_PATH}`;

const STATE_FORMAT = /^(\d{1,12})\.([0-9a-f]{32})$/;

/** PKCE verifier for a state: 43 base64url characters, derived, never stored. */
function verifierFor(state: string, deps: Pick<ZomaPlanStartDeps, 'secret'>): string {
  return crypto.createHmac('sha256', deps.secret()).update(`zoma-plan-start:${state}`).digest('base64url');
}

/** The cookie that ties the callback to the browser that started the sign-in. Secure on https only. */
export function zomaPlanCookie(value: string, maxAgeSec: number, deps: Pick<ZomaPlanStartDeps, 'backendUrl'>): string {
  const secure = base(deps).startsWith('https://') ? '; Secure' : '';
  return `${ZOMA_PLAN_COOKIE}=${value}; Path=/api/zoma/plan; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secure}`;
}

/** The state cookie's value from a raw Cookie header, or undefined. */
export function readZomaPlanCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === ZOMA_PLAN_COOKIE) return rest.join('=');
  }
  return undefined;
}

/** GET /api/zoma/plan/start: a fresh state (set as the cookie) and the sign-in URL to send the browser to. */
export async function beginZomaPlanStart(deps: ZomaPlanStartDeps = defaultZomaPlanStartDeps, from: { trackingCode?: unknown; aiSource?: unknown } = {}): Promise<{ redirect: string; state: string }> {
  const state = `${Math.floor(deps.now() / 1000)}.${crypto.randomBytes(16).toString('hex')}`;
  const redirectUri = zomaPlanCallbackUrl(deps);
  await deps.ensureClient(redirectUri);
  const authorize = new URL(`${base(deps)}/oauth/authorize`);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', ZOMA_PLAN_CLIENT_ID);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('scope', 'mcp:tools');
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('code_challenge', crypto.createHash('sha256').update(verifierFor(state, deps)).digest('base64url'));
  authorize.searchParams.set('code_challenge_method', 'S256');
  authorize.searchParams.set('resource', `${base(deps)}${META_TOOLKIT_MCP_RESOURCE_PATH}`);
  // What the website knows about this visitor, kept for a sign-up made on the sign-in page. Malformed values are dropped.
  const trackingCode = safeTrackingCode(from.trackingCode);
  if (trackingCode) authorize.searchParams.set(TRACKING_CODE_PARAM, trackingCode);
  const aiSource = safeAiSource(from.aiSource);
  if (aiSource) authorize.searchParams.set(AI_SOURCE_PARAM, aiSource);
  return { redirect: authorize.toString(), state };
}

const startAgain = `Start again at ${ZOMA_START_PAGE_URL}.`;
const page = (status: number, title: string, text: string): ZomaPlanStartResult => ({ kind: 'page', status, title, text });

/** GET /api/zoma/plan/callback. `cookieState` is the browser's own state cookie. */
export async function completeZomaPlanStart(
  params: { code?: unknown; state?: unknown; error?: unknown; cookieState?: string },
  deps: ZomaPlanStartDeps = defaultZomaPlanStartDeps,
): Promise<ZomaPlanStartResult> {
  const state = typeof params.state === 'string' ? params.state : '';
  const match = STATE_FORMAT.exec(state);
  const ageSec = match ? Math.floor(deps.now() / 1000) - Number(match[1]) : Infinity;
  const sameBrowser = !!params.cookieState && params.cookieState.length === state.length
    && crypto.timingSafeEqual(Buffer.from(params.cookieState), Buffer.from(state));
  if (!match || !sameBrowser || ageSec < 0 || ageSec > ZOMA_PLAN_STATE_TTL_SEC) {
    return page(400, 'Zoma plan', `This sign-in has expired or was started in another browser. Nothing was charged. ${startAgain}`);
  }
  if (params.error !== undefined || typeof params.code !== 'string' || !params.code) {
    return page(200, 'Zoma plan', `Sign-in was cancelled. Nothing was charged. ${startAgain}`);
  }
  const grant = await deps.consumeAuthCode(params.code, zomaPlanCallbackUrl(deps), verifierFor(state, deps));
  if (!grant?.userId) return page(400, 'Zoma plan', `Sign-in could not be verified. Nothing was charged. ${startAgain}`);
  if (!(await deps.principalAllowed(grant.userId))) {
    return page(403, 'Zoma plan', 'This account cannot start a Zoma plan. Write to support@agentweb.pro if you think this is wrong.');
  }

  const plan = await deps.getPlan(grant.userId);
  if (!plan) return page(200, 'Zoma plan', 'Zoma plans are not open yet, and you do not need one: everything in Zoma works without a plan right now.');
  if (plan.error) return page(200, 'Zoma plan', plan.error);
  if (plan.check_failed) return page(503, 'Zoma plan', `Your plan could not be read just now. Nothing was charged. Try again in a minute: ${ZOMA_START_PAGE_URL}`);
  if (plan.status === 'trialing' || plan.status === 'active') {
    const state = plan.status === 'trialing'
      ? `Your Zoma trial is running${plan.trial_ends_at ? ` until ${plan.trial_ends_at.slice(0, 10)}` : ''}`
      : 'Your Zoma plan is active';
    const cancelled = plan.cancels_at_period_end ? ' It is cancelled and will not renew.' : '';
    return page(200, 'Zoma plan', `${state}, so there is nothing to buy.${cancelled} You can go back to your assistant.`);
  }
  if (plan.publish_enabled) {
    return page(200, 'Zoma plan', `You do not need a Zoma plan right now: your account can make ads live without one${plan.free_until ? ` until ${plan.free_until}` : ''}.`);
  }

  const link = await deps.createCheckoutLink(grant.userId);
  void deps.recordFunnel({
    userId: grant.userId,
    step: 'paywall_shown',
    dedupeKey: `web_plan_page#${new Date(deps.now()).toISOString().slice(0, 13)}`,
    dimensions: { surface: 'web_plan_page', planStatus: plan.status },
  }).catch((e) => console.error('[zoma-plan-start] funnel record failed:', e));
  return { kind: 'redirect', url: link };
}
