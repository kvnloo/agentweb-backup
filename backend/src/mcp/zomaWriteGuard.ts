/**
 * ENG-2823 — the provider-neutral half of the Zoma guarded-write flow, extracted unchanged
 * from metaToolkitWrites.ts (ENG-2303 P3) so every ad platform uses one guard:
 *
 *   preview (nothing sent) → single-use preview_token bound to the user, the exact
 *   arguments and what the preview showed → confirm=true + that token → apply once → read-back.
 *
 * Pure: no I/O. Each provider computes its own fingerprint object (Meta's is byte-for-byte
 * what it was before the extraction, so tokens and tests are unchanged); this module signs,
 * verifies and consumes tokens only.
 */
import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import { META_READ_REFUSAL, type metaReadRefusal } from '../utils/metaReadErrorClass';
import { reviewFromPreviewLines, type ChangeReview } from './zomaChangeReview';

export const PREVIEW_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Read-back verdict of a dispatched write. Only CONFIRMED is ever reported as success. */
export type WriteVerification = 'CONFIRMED' | 'MISMATCH' | 'UNCONFIRMED';

/** Key-order-independent serialization; undefined members are dropped. */
export function stableStringify(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function previewFingerprint(value: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function signPreviewToken(secret: string, userId: string, exp: number, fingerprint: string): string {
  const mac = crypto.createHmac('sha256', secret).update(`zoma-preview:v1:${userId}:${exp}:${fingerprint}`).digest('base64url');
  return `v1.${exp}.${mac}`;
}

export function previewTokenMatches(token: unknown, secret: string, userId: string, fingerprint: string, now: number): boolean {
  if (typeof token !== 'string') return false;
  const [version, expRaw] = token.split('.');
  const exp = Number(expRaw);
  if (version !== 'v1' || !Number.isSafeInteger(exp) || exp <= now) return false;
  const expected = Buffer.from(signPreviewToken(secret, userId, exp, fingerprint));
  const given = Buffer.from(token);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/**
 * ENG-3764: when the preview behind this token was made, so that a confirm works out a default that depends on the
 * time exactly as its preview did. `now` for anything but an unexpired token. The time is not proven here: it only
 * feeds the fingerprint, and a token with an altered time does not match its signature.
 */
export function previewedAt(token: unknown, now: number): number {
  const exp = typeof token === 'string' && token.startsWith('v1.') ? Number(token.split('.')[1]) : NaN;
  return Number.isSafeInteger(exp) && exp > now && exp <= now + PREVIEW_TOKEN_TTL_MS ? exp - PREVIEW_TOKEN_TTL_MS : now;
}

/**
 * ENG-3972: some clients send null for a setting they don't use. Such a null is the same as leaving the setting out. A null for
 * a name the tool doesn't have stays, so the tool still names a typo, and so does a null for a name in `keep`.
 */
export function withoutNullSettings(args: Record<string, any>, tools: ReadonlyArray<{ inputSchema: any }>, keep: readonly string[] = []): Record<string, any> {
  const known = new Set(tools.flatMap((tool) => Object.keys(tool.inputSchema.properties)));
  return Object.fromEntries(Object.entries(args).filter(([key, value]) => value !== null || !known.has(key) || keep.includes(key)));
}

/** ENG-3757: why a confirm got PREVIEW_MISMATCH, for its failed-call row. A plain code, never the token. */
export function previewMismatchReason(token: unknown, now: number): string {
  if (token === undefined || token === null || token === '') return 'preview_token_missing';
  if (typeof token !== 'string' || !/^v1\.\d+\.[\w-]{43}$/.test(token)) return 'preview_token_invalid';
  // A copying mistake inside the signature looks the same as changed arguments or a changed ad account.
  return Number(token.split('.')[1]) <= now ? 'preview_token_expired' : 'preview_changed';
}

/**
 * Mark a verified token used. Returns false when it was already consumed. Single-use per
 * process: there is no durable claim store (that would be new persistence — data-plane
 * gate), so a cross-instance replay inside the TTL is the documented residual.
 */
export function consumePreviewToken(consumed: Map<string, number>, token: string, now: number): boolean {
  for (const [t, exp] of consumed) if (exp <= now) consumed.delete(t);
  if (consumed.has(token)) return false;
  consumed.set(token, Number(token.split('.')[1]));
  return true;
}

/**
 * ENG-2945: the single swap point for single-use preview-token claims. The durable,
 * cross-instance store (ENG-2862) is Requires: Me; until then every Zoma write toolkit
 * shares one in-process store so a token confirmed through one toolkit cannot be replayed
 * through another. `consume` resolves true exactly once per unexpired token.
 */
export interface ConsumedTokenStore {
  consume(token: string, expiresAt: number, now?: number): Promise<boolean>;
}

export class InMemoryConsumedTokenStore implements ConsumedTokenStore {
  private readonly consumed = new Map<string, number>();

  async consume(token: string, expiresAt: number, now: number = Date.now()): Promise<boolean> {
    for (const [t, exp] of this.consumed) if (exp <= now) this.consumed.delete(t);
    if (expiresAt <= now || this.consumed.has(token)) return false;
    this.consumed.set(token, expiresAt);
    return true;
  }
}

/** Process-wide default shared by every Meta + Google toolkit write path. */
export const defaultConsumedTokenStore: ConsumedTokenStore = new InMemoryConsumedTokenStore();

/** Toolkit deps accept the store, or a bare Map kept for existing test injection. */
export type ConsumedTokens = ConsumedTokenStore | Map<string, number>;

export async function consumeToken(store: ConsumedTokens, token: string, now: number): Promise<boolean> {
  const first = store instanceof Map ? consumePreviewToken(store, token, now) : await store.consume(token, Number(token.split('.')[1]), now);
  const use = tokenUse.getStore();
  if (first && use) use.token = token;
  return first;
}

const tokenUse = new AsyncLocalStorage<{ token?: string }>();

/**
 * ENG-3760: runs one call and says which preview token a tool verified and used in it, if any. A token in the arguments
 * proves nothing: some calls (creative uploads, a video check) ignore it, and then it can be old or made up.
 */
export async function withTokenUse<T>(run: () => Promise<T>): Promise<{ result: T; usedToken?: string }> {
  const use: { token?: string } = {};
  const result = await tokenUse.run(use, run);
  return { result, usedToken: use.token };
}

/**
 * ENG-3505: Meta's SDK runs JSON.parse on a text error body (an HTML or plain-text 5xx), which throws
 * and loses the HTTP status, so the parser's own message is all that is left. These are its wordings.
 * ENG-3658: on an answer that was cut off the SDK reads `error` of a missing body, the last one.
 */
const UNREADABLE_ANSWER = /is not valid JSON|unexpected end of JSON input|(?:in|after) JSON at position|Cannot read properties of undefined \(reading 'error'\)/i;

/**
 * ENG-3658: a failed call that carries a 2xx got the start of an answer and lost the rest (the connection dropped or
 * stalled), so the platform may have applied it. `code` here is the HTTP status, never Meta's own error code.
 */
export const isCutOffStatus = (status: number): boolean => status >= 200 && status < 300;

/**
 * ENG-2931: a provider wrapper that caught a transport failure (no response, timeout,
 * connection reset, 5xx/408) returns a plain failure, but the write may still have been
 * applied. Those are outcome-unknown, never a definite "did not apply".
 */
export function isOutcomeUnknownFailure(result: any): boolean {
  if (!result || result.success) return false;
  const code = Number(result.code ?? result.status_code);
  if (Number.isFinite(code) && code > 0) return code >= 500 || code === 408 || isCutOffStatus(code);
  const text = `${result.error ?? ''} ${result.message ?? ''}`;
  return /no response was received|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNABORTED|socket hang up|\baborted\b|network error|EPIPE|EAI_AGAIN/i.test(text)
    || UNREADABLE_ANSWER.test(text);
}

/** ENG-3616: why a call failed, as a plain code and an HTTP status. Anything that could be text is left out. */
export function failedCallReason(result: unknown): { errorCode?: string; httpStatus?: number } {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const refusal = (r as ReturnType<typeof metaReadRefusal>)[META_READ_REFUSAL];
  const errorCode = [r.errorClass, r.errorCode, r.errorType, r.error_type, r.authError === true ? 'auth' : undefined, refusal?.errorClass]
    .find((v): v is string => typeof v === 'string' && /^(?!.*\d{4})[A-Za-z][A-Za-z0-9_]{0,59}$/.test(v)); // four digits in a row could be an id
  const status = r.code ?? refusal?.status;
  const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  return { errorCode, httpStatus };
}

/** ENG-3645: why a change was not confirmed, for its write row; empty for a confirmed one. */
export const unconfirmedReason = (result: any) => (result?.verification === 'CONFIRMED' ? {} : failedCallReason(result));

/**
 * ENG-2931: outcome remembered per consumed preview token, so a client that lost the answer
 * and repeats its confirm gets that outcome back instead of a bare "already used". In-process
 * and TTL-bound like the consumed-token set (no durable store — data-plane gate).
 */
export function rememberTokenOutcome(outcomes: Map<string, { exp: number; outcome: any }>, token: string, outcome: any): any {
  const exp = Number(token.split('.')[1]);
  // Drops outcomes that had expired when this token was made; a replay alone would leave them in memory.
  for (const [t, v] of outcomes) if (v.exp <= exp - PREVIEW_TOKEN_TTL_MS) outcomes.delete(t);
  outcomes.set(token, { exp, outcome });
  return outcome;
}

export function replayTokenOutcome(outcomes: Map<string, { exp: number; outcome: any }>, token: string, now: number): any | null {
  for (const [t, v] of outcomes) if (v.exp <= now) outcomes.delete(t);
  const hit = outcomes.get(token);
  return hit ? { ...hit.outcome, replayed: true, note: 'This preview_token was already confirmed; this is the outcome of that confirm. Nothing new was sent, and the current state was not read: read the object if it may have changed since.' } : null;
}

/** The PREVIEW response every provider returns for an unconfirmed call. */
export function previewResponse(params: {
  secret: string; userId: string; now: number; fingerprint: string; preview: string; review?: ChangeReview;
  /** The tool proved at preview time that this change cannot raise spend (zomaDatabricksApproval spendCannotRise). */
  spendCannotRise?: boolean;
}) {
  const exp = params.now + PREVIEW_TOKEN_TTL_MS;
  return {
    status: 'PREVIEW',
    success: false,
    preview: params.preview,
    // For the approval page only (zomaChangeReview.ts); the gateway strips it from what an agent receives.
    review: params.review ?? reviewFromPreviewLines(params.preview.split('\n')),
    // Internal, like review: read by the gateway (Databricks approval) and stripped before any agent sees it.
    ...(params.spendCannotRise === true ? { spend_cannot_rise: true as const } : {}),
    preview_token: signPreviewToken(params.secret, params.userId, exp, params.fingerprint),
    expires_at: new Date(exp).toISOString(),
    next_step: 'Show this preview to the user. Only after they explicitly approve it, repeat this exact call with confirm=true and this preview_token (single use, 15 minutes).',
  };
}
