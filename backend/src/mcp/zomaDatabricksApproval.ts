/**
 * Databricks stage 2 (Harsha, 2026-12-16; parity, Manan, 2026-12-21): every Zoma tool is open to a
 * Databricks-origin caller, and a change that can raise spend needs a human approval the agent cannot give itself.
 *
 * Why: on every client a change is previewed and confirmed with a preview_token. An agent running inside a
 * Databricks workflow receives that token and could confirm its own preview, so for spend-raising changes from
 * Databricks the confirm must also carry an approval code that only the signed-in user can get:
 *
 *   1. Preview (no confirm): the result carries `approval_url` (gateway, withDatabricksApprovalLink).
 *   2. The user opens it: GET /api/zoma/approve?d=… sets a short-lived state cookie and sends the browser through
 *      the Zoma sign-in as the first-party client `zoma-change-approval` (PKCE, same pattern as zomaPlanStart.ts).
 *   3. GET /api/zoma/approve/callback: the signed-in user must be the user who owns the preview. The page shows the
 *      change the server signed at preview time (never text from the agent), with Approve and Reject.
 *   4. POST /api/zoma/approve/decision: Approve shows the approval code. The user pastes it into the chat.
 *   5. The agent repeats the call with confirm=true, preview_token and approval_code. The gateway checks the code
 *      before anything else runs (requireDatabricksApproval); the tool then checks the preview_token as usual.
 *
 * Nothing is stored. The approval code is an HMAC over the user and the preview_token, which is itself bound to the
 * exact change and expires after 15 minutes, so a code approves one change for one user. The request in the link is
 * encrypted and authenticated (AES-256-GCM), so the change text is not readable in logs and cannot be altered.
 * The only rows written are the ones the OAuth sign-in already writes (the first-party client row, the code row).
 */
import crypto from 'crypto';
import { getJwtSecret } from '../config/jwt';
import { mcpOAuthService } from './oauth/oauthService';
import { getBackendUrl, META_TOOLKIT_MCP_RESOURCE_PATH } from './oauth/authChallenge';
import { isZomaPublishWrite } from './zomaBilling';
import { PREVIEW_TOKEN_TTL_MS } from './zomaWriteGuard';
import { asChangeReview, type ChangeReview } from './zomaChangeReview';
import { SPEND_FIELD } from './zomaSpendDirection';
import { ZOMA_APPROVAL_OAUTH_CLIENT_ID } from '../services/journeyAttribution';

export const ZOMA_APPROVAL_CLIENT_ID = ZOMA_APPROVAL_OAUTH_CLIENT_ID;
export const ZOMA_APPROVAL_CLIENT_NAME = 'Zoma (approve a change)';
export const ZOMA_APPROVE_PATH = '/api/zoma/approve';
export const ZOMA_APPROVE_CALLBACK_PATH = '/api/zoma/approve/callback';
export const ZOMA_APPROVE_DECISION_PATH = '/api/zoma/approve/decision';
export const ZOMA_APPROVAL_STATE_COOKIE = 'zoma_approval_state';
export const ZOMA_APPROVAL_REQUEST_COOKIE = 'zoma_approval_req';
/** The sign-in round trip and the review page must finish within this. */
export const ZOMA_APPROVAL_STATE_TTL_SEC = 900;
/** The change text kept in the link: previews are short; a longer one is cut, never dropped. */
const MAX_PREVIEW_CHARS = 1200;
/** A sealed request longer than this is refused unread (a full review seals to about 4,000 characters). */
const MAX_SEALED_CHARS = 6000;

// ---------------------------------------------------------------------------------------------------------------
// Which calls need an approval
// ---------------------------------------------------------------------------------------------------------------


/** Tools whose changes cannot raise spend on any action: no approval. Everything else that confirms needs one. */
const SPEND_NEUTRAL_TOOLS: ReadonlySet<string> = new Set([
  'zoma_audiences_write',
  'zoma_audiences_delete',
  'zoma_prepare_upload',
  'zoma_support_ticket',
  'meta_ads_delete',
  'meta_event_source_connect',
  'meta_event_source_disconnect',
]);

/** Product catalogs, feeds, products, product sets and feed rules: data about products, never spend. */
const CATALOG_TOOL = /^meta_(catalog|product|feed)_|^meta_(delete|update)_product$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function upper(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase() : '';
}

const hasSpendField = (value: Record<string, unknown>) => Object.keys(value).some((k) => SPEND_FIELD.test(k));

/**
 * ENG-3975: the spend settings each tool drops when they are null (withoutNullSettings), so such a null can't change spend.
 * Any other name counts even when null: LinkedIn's end_time, which stays in the call, and a setting added later.
 */
const NULL_IS_LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  google_ads_write: [
    'amount', 'cpc_bid', 'cpc_bid_ceiling', 'biddable', 'budget_resource_name', 'bidding_strategy', 'bidding_strategy_resource_name',
    'bidding_strategy_target', 'landscape_image_assets',
  ],
  x_ads_write: ['daily_budget', 'total_budget', 'bid_amount', 'start_time', 'end_time'],
  linkedin_ads_write: ['daily_budget', 'total_budget', 'unit_cost', 'cost_type', 'start_time'],
};
const givenSettings = (toolName: string, a: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(a).filter(([k, v]) => v !== null || !NULL_IS_LEFT_OUT[toolName].includes(k)));

/** X creates that deliver nothing by themselves. PROMOTED_TWEET is not one: on an ACTIVE line item it starts delivering. */
const X_PAUSED_CREATES: ReadonlySet<string> = new Set(['CAMPAIGN', 'LINE_ITEM', 'AD_POST']);

/** An ads write that cannot raise spend: creates that start PAUSED or DRAFT, pauses, and UPDATEs with no spend field. */
function isSpendNeutralAdsWrite(toolName: string, a: Record<string, any>): boolean {
  const action = upper(a.action);
  switch (toolName) {
    case 'meta_ads_write': {
      const params: Record<string, any> = isPlainObject(a.params) ? a.params : {};
      if (isZomaPublishWrite('meta', a) || upper(params.status) === 'ACTIVE') return false;
      if (['CREATE', 'COPY', 'BULK_CREATE', 'UPLOAD_IMAGE', 'UPLOAD_VIDEO'].includes(action)) return true;
      // An UPDATE's changes must be readable here: params that are not a plain object need an approval.
      return action === 'UPDATE' && isPlainObject(a.params) && !hasSpendField(params);
    }
    case 'google_ads_write':
      if (isZomaPublishWrite('google_ads', a) || upper(a.status) === 'ENABLED') return false;
      if (['CREATE', 'ADD', 'ADD_NEGATIVE', 'UPLOAD'].includes(action)) return true;
      return action === 'UPDATE' && !hasSpendField(givenSettings(toolName, a));
    case 'x_ads_write':
    case 'linkedin_ads_write':
      if (isZomaPublishWrite(toolName === 'x_ads_write' ? 'x_ads' : 'linkedin_ads', a)) return false;
      // ENG-3814: a post promoted on a running X line item is live at once, so only the X creates known to be paused pass.
      if (action === 'CREATE') return toolName !== 'x_ads_write' || X_PAUSED_CREATES.has(upper(a.entity_type));
      if (action === 'PAUSE') return true;
      return action === 'UPDATE' && !hasSpendField(givenSettings(toolName, a));
    default:
      return false;
  }
}

/**
 * True when this call, made from Databricks, needs the user's approval before it is confirmed. Pure: decided from
 * the arguments alone. Deny-by-default: any tool or action it does not recognise as spend-neutral needs an approval
 * (boosting a post, experiments, YouTube writes, legacy call_meta_marketing_api writes, tools added later).
 * Reads never confirm, so they never reach the approval check.
 */
export function needsDatabricksApproval(toolName: string, args: unknown): boolean {
  try {
    if (SPEND_NEUTRAL_TOOLS.has(toolName) || CATALOG_TOOL.test(toolName)) return false;
    return !isSpendNeutralAdsWrite(toolName, isPlainObject(args) ? args : {});
  } catch {
    return true; // unreadable arguments need an approval, never skip it
  }
}

/** A call that asks to make the change (not a preview). Anything truthy except "false" counts, to fail safe. */
export function isConfirmingCall(args: unknown): boolean {
  if (!isPlainObject(args)) return false;
  const c = args.confirm;
  return c !== undefined && c !== null && c !== false && c !== 'false' && c !== 0 && c !== '';
}

// ---------------------------------------------------------------------------------------------------------------
// Approval code
// ---------------------------------------------------------------------------------------------------------------

/** Crockford base32 (no I, L, O, U): easy to read back and to type. */
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function base32(bytes: Buffer, chars: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out;
}

/** The approval code for one preview of one user: `ZA-XXXXX-XXXXX` (50 bits; only the server can make one). */
export function approvalCode(secret: string, userId: string, previewToken: string): string {
  const mac = crypto.createHmac('sha256', secret).update(`zoma-approval:v1:${userId}:${previewToken}`).digest();
  const body = base32(mac, 10);
  return `ZA-${body.slice(0, 5)}-${body.slice(5)}`;
}

function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^ZA/, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

export function approvalCodeMatches(secret: string, userId: string, previewToken: unknown, code: unknown): boolean {
  if (typeof previewToken !== 'string' || !previewToken || typeof code !== 'string' || code.length > 64) return false;
  const expected = Buffer.from(normalizeCode(approvalCode(secret, userId, previewToken)));
  const given = Buffer.from(normalizeCode(code));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

export const DATABRICKS_APPROVAL_REQUIRED_MESSAGE =
  "This change needs the user's approval in their browser because it can raise spend, and it has not been approved for this exact call. " +
  'Nothing was changed. Call again without confirm to get a fresh preview with an approval_url, send the user that link, and follow ' +
  "that preview's next_step.";

// ---------------------------------------------------------------------------------------------------------------
// The approval request in the link (encrypted and authenticated)
// ---------------------------------------------------------------------------------------------------------------

export interface ApprovalRequest {
  /** The Zoma user who owns the preview. */
  userId: string;
  previewToken: string;
  /** The change as the server described it in the preview (shown only when there is no review). */
  preview: string;
  /** The change written for the user (zomaChangeReview.ts), when the tool made one. */
  review?: ChangeReview | null;
  toolName: string;
  /** When the preview_token expires (ms). */
  exp: number;
  /** Approve makes the change itself (the previewed call was kept, zomaApprovalStore.ts); otherwise Approve shows a code. */
  executes?: boolean;
}

const key = (secret: string) => crypto.createHmac('sha256', secret).update('zoma-approval-request-key:v1').digest();

export function sealApprovalRequest(secret: string, request: ApprovalRequest): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(secret), iv);
  const plain = JSON.stringify({
    u: request.userId, t: request.previewToken, n: request.toolName, e: request.exp, ...(request.executes ? { x: 1 } : {}),
    // The review replaces the agent-facing text; the text is kept only as the fallback.
    ...(request.review ? { r: request.review, p: '' } : { p: request.preview.slice(0, MAX_PREVIEW_CHARS) }),
  });
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** The request, or null when it is malformed, altered or expired. */
export function openApprovalRequest(secret: string, sealed: unknown, now: number): ApprovalRequest | null {
  if (typeof sealed !== 'string' || sealed.length < 40 || sealed.length > MAX_SEALED_CHARS) return null;
  try {
    const raw = Buffer.from(sealed, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    const v = JSON.parse(plain);
    if (typeof v?.u !== 'string' || typeof v?.t !== 'string' || typeof v?.p !== 'string' || typeof v?.n !== 'string' || !Number.isSafeInteger(v?.e)) return null;
    if (v.e <= now) return null;
    return { userId: v.u, previewToken: v.t, preview: v.p, review: v.r === undefined ? null : asChangeReview(v.r), toolName: v.n, exp: v.e, ...(v.x === 1 ? { executes: true } : {}) };
  } catch {
    return null;
  }
}

/** The preview_token's own expiry (`v1.<exp ms>.<mac>`), else 15 minutes from now. */
export function previewTokenExpiry(token: string, now: number): number {
  const exp = Number(token.split('.')[1]);
  return Number.isSafeInteger(exp) && exp > now ? exp : now + PREVIEW_TOKEN_TTL_MS;
}

export interface DatabricksApprovalDeps {
  now: () => number;
  backendUrl: () => string;
  secret: () => string;
}

export const defaultDatabricksApprovalDeps: DatabricksApprovalDeps = {
  now: () => Date.now(),
  backendUrl: getBackendUrl,
  secret: getJwtSecret,
};

const base = (deps: Pick<DatabricksApprovalDeps, 'backendUrl'>) => deps.backendUrl().replace(/\/+$/, '');

/**
 * A Databricks preview of a change that needs approval, with the approval link and the steps the agent must follow.
 * Any other result is returned unchanged.
 */
export function withDatabricksApprovalLink<T>(
  result: T, userId: string, toolName: string, deps: DatabricksApprovalDeps = defaultDatabricksApprovalDeps,
  opts: { executesOnApprove?: boolean } = {},
): T {
  const r = result as any;
  if (!r || typeof r !== 'object' || typeof r.preview_token !== 'string' || !r.preview_token) return result;
  // A previewed cut (spendCannotRise, set by the tool at preview time): no browser step. The agent gets the code for
  // this one preview and confirms after the user's OK in the chat, as on every other client.
  if (r.spend_cannot_rise === true) {
    return {
      ...r,
      approval_required: false,
      approval_code: approvalCode(deps.secret(), userId, r.preview_token),
      next_step:
        'This change cannot raise spend, so no browser approval is needed. Show the preview; only after the user explicitly approves it, ' +
        'repeat this exact call with confirm=true, this preview_token and this approval_code (single use, 15 minutes).',
    } as T;
  }
  const now = deps.now();
  const preview = typeof r.preview === 'string' && r.preview ? r.preview : 'A change to your ads (the preview had no description).';
  const sealed = sealApprovalRequest(deps.secret(), { userId, previewToken: r.preview_token, preview, review: asChangeReview(r.review), toolName, exp: previewTokenExpiry(r.preview_token, now), executes: opts.executesOnApprove === true });
  const url = `${base(deps)}${ZOMA_APPROVE_PATH}?d=${sealed}`;
  return {
    ...r,
    approval_required: true,
    approval_url: url,
    next_step: opts.executesOnApprove ? APPROVE_MAKES_IT_NEXT_STEP : APPROVAL_CODE_NEXT_STEP,
  } as T;
}

/** The approval link makes the change when the user clicks Approve (zomaApprovalExecution.ts). */
export const APPROVE_MAKES_IT_NEXT_STEP =
  'This change can raise spend, so the user must approve it in their browser. Show the preview, then give the user approval_url. ' +
  'When they click Approve there, Zoma makes the change itself and shows them the result; they do not need to give you anything. ' +
  'Afterwards repeat this exact call with confirm=true and this preview_token to get the result (it says so if they have not approved yet). ' +
  'Never make this change any other way.';

/** Fallback when the previewed call could not be kept for the Approve click: the page shows a code the user gives the agent. */
export const APPROVAL_CODE_NEXT_STEP =
  'This change can raise spend, so the user must approve it in their browser. Show the preview, then give the user approval_url: ' +
  'they sign in to Zoma, review the change, approve it and get an approval code. Only after they give you that code, repeat this exact ' +
  'call with confirm=true, this preview_token and approval_code set to their code (single use, 15 minutes). Never confirm without it.';

/** True when this is a Databricks confirm of a change that needs approval and it has no valid approval code. */
export function databricksApprovalMissing(userId: string, toolName: string, args: unknown, code: unknown, deps: Pick<DatabricksApprovalDeps, 'secret'> = defaultDatabricksApprovalDeps): boolean {
  if (!isConfirmingCall(args) || !needsDatabricksApproval(toolName, args)) return false;
  return !approvalCodeMatches(deps.secret(), userId, (args as any).preview_token, code);
}

// ---------------------------------------------------------------------------------------------------------------
// The approval page: sign-in round trip, review, decision
// ---------------------------------------------------------------------------------------------------------------

export interface ApprovalPageDeps extends DatabricksApprovalDeps {
  ensureClient: (redirectUri: string) => Promise<void>;
  consumeAuthCode: (code: string, redirectUri: string, verifier: string) => Promise<{ userId: string } | null>;
}

export const defaultApprovalPageDeps: ApprovalPageDeps = {
  ...defaultDatabricksApprovalDeps,
  ensureClient: (redirectUri) => mcpOAuthService.ensureFirstPartyClient(ZOMA_APPROVAL_CLIENT_ID, ZOMA_APPROVAL_CLIENT_NAME, redirectUri),
  consumeAuthCode: (code, redirectUri, verifier) => mcpOAuthService.consumeAuthorizationCode(code, ZOMA_APPROVAL_CLIENT_ID, redirectUri, verifier),
};

export const zomaApprovalCallbackUrl = (deps: Pick<DatabricksApprovalDeps, 'backendUrl'>) => `${base(deps)}${ZOMA_APPROVE_CALLBACK_PATH}`;

const STATE_FORMAT = /^(\d{1,12})\.([0-9a-f]{32})$/;

function verifierFor(state: string, deps: Pick<DatabricksApprovalDeps, 'secret'>): string {
  return crypto.createHmac('sha256', deps.secret()).update(`zoma-change-approval:${state}`).digest('base64url');
}

/** A cookie for the approval round trip, scoped to /api/zoma/approve. Secure on https only. */
export function zomaApprovalCookie(name: string, value: string, maxAgeSec: number, deps: Pick<DatabricksApprovalDeps, 'backendUrl'>): string {
  const secure = base(deps).startsWith('https://') ? '; Secure' : '';
  return `${name}=${value}; Path=${ZOMA_APPROVE_PATH}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secure}`;
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [n, ...rest] = part.trim().split('=');
    if (n === name) return rest.join('=');
  }
  return undefined;
}

export type ApprovalPageResult =
  | { kind: 'redirect'; url: string; state: string; sealed: string }
  | { kind: 'page'; status: number; title: string; text: string }
  | { kind: 'review'; preview: string; review: ChangeReview | null; toolName: string; sealed: string; session: string; executes: boolean }
  | { kind: 'approved'; code: string }
  | { kind: 'made'; success: boolean; unconfirmed?: boolean; message: string; review: ChangeReview | null; preview: string }
  | { kind: 'rejected' };

const TITLE = 'Approve a change to your ads';
const expired = (status = 400): ApprovalPageResult => ({
  kind: 'page', status, title: TITLE,
  text: 'This approval link has expired or is not valid, so nothing was changed. Ask your assistant to preview the change again for a fresh link.',
});

/** GET /api/zoma/approve?d=…: check the link, then send the browser through the Zoma sign-in. */
export async function beginApproval(sealed: unknown, deps: ApprovalPageDeps = defaultApprovalPageDeps): Promise<ApprovalPageResult> {
  if (!openApprovalRequest(deps.secret(), sealed, deps.now())) return expired();
  const state = `${Math.floor(deps.now() / 1000)}.${crypto.randomBytes(16).toString('hex')}`;
  const redirectUri = zomaApprovalCallbackUrl(deps);
  await deps.ensureClient(redirectUri);
  const authorize = new URL(`${base(deps)}/oauth/authorize`);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', ZOMA_APPROVAL_CLIENT_ID);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('scope', 'mcp:tools');
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('code_challenge', crypto.createHash('sha256').update(verifierFor(state, deps)).digest('base64url'));
  authorize.searchParams.set('code_challenge_method', 'S256');
  authorize.searchParams.set('resource', `${base(deps)}${META_TOOLKIT_MCP_RESOURCE_PATH}`);
  return { kind: 'redirect', url: authorize.toString(), state, sealed: sealed as string };
}

/** The review session: binds the decision form to the signed-in user and this request. `<exp sec>.<mac>`. */
function sessionMac(secret: string, userId: string, sealed: string, exp: number): string {
  return crypto.createHmac('sha256', secret).update(`zoma-approval-session:v1:${userId}:${exp}:${sealed}`).digest('base64url');
}

/** GET /api/zoma/approve/callback: the signed-in user reviews the change. */
export async function completeApprovalSignIn(
  params: { code?: unknown; state?: unknown; error?: unknown; cookieState?: string; cookieRequest?: string },
  deps: ApprovalPageDeps = defaultApprovalPageDeps,
): Promise<ApprovalPageResult> {
  const now = deps.now();
  const state = typeof params.state === 'string' ? params.state : '';
  const match = STATE_FORMAT.exec(state);
  const ageSec = match ? Math.floor(now / 1000) - Number(match[1]) : Infinity;
  const sameBrowser = !!params.cookieState && params.cookieState.length === state.length
    && crypto.timingSafeEqual(Buffer.from(params.cookieState), Buffer.from(state));
  if (!match || !sameBrowser || ageSec < 0 || ageSec > ZOMA_APPROVAL_STATE_TTL_SEC) {
    return { kind: 'page', status: 400, title: TITLE, text: 'This sign-in has expired or was started in another browser, so nothing was changed. Open the approval link again.' };
  }
  if (params.error !== undefined || typeof params.code !== 'string' || !params.code) {
    return { kind: 'page', status: 200, title: TITLE, text: 'Sign-in was cancelled, so nothing was changed.' };
  }
  const request = openApprovalRequest(deps.secret(), params.cookieRequest, now);
  if (!request) return expired();
  const grant = await deps.consumeAuthCode(params.code, zomaApprovalCallbackUrl(deps), verifierFor(state, deps));
  if (!grant?.userId) return { kind: 'page', status: 400, title: TITLE, text: 'Sign-in could not be verified, so nothing was changed. Open the approval link again.' };
  if (grant.userId !== request.userId) {
    return {
      kind: 'page', status: 403, title: TITLE,
      text: 'This change belongs to a different Zoma account, so nothing was changed. Sign out, then open the link again and sign in with the account your assistant is connected to.',
    };
  }
  const exp = Math.floor(now / 1000) + ZOMA_APPROVAL_STATE_TTL_SEC;
  const sealed = params.cookieRequest as string;
  return { kind: 'review', preview: request.preview, review: request.review ?? null, toolName: request.toolName, sealed, session: `${exp}.${sessionMac(deps.secret(), request.userId, sealed, exp)}`, executes: request.executes === true };
}

/** POST /api/zoma/approve/decision: Approve shows the approval code; Reject shows that nothing changed. */
export function decideApproval(
  body: { d?: unknown; s?: unknown; decision?: unknown },
  deps: Pick<DatabricksApprovalDeps, 'now' | 'secret'> = defaultDatabricksApprovalDeps,
): ApprovalPageResult {
  const now = deps.now();
  const request = openApprovalRequest(deps.secret(), body.d, now);
  if (!request || typeof body.s !== 'string') return expired();
  const [expRaw, mac] = body.s.split('.');
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp * 1000 <= now || typeof mac !== 'string') return expired();
  const expected = Buffer.from(sessionMac(deps.secret(), request.userId, body.d as string, exp));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return expired();
  if (body.decision !== 'approve') return { kind: 'rejected' };
  return { kind: 'approved', code: approvalCode(deps.secret(), request.userId, request.previewToken) };
}
