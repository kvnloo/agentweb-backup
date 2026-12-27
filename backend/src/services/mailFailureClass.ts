/**
 * ENG-3401 (B1-M): what a failed read of a mailbox, a LinkedIn conversation or our own reply records means, as one closed table.
 *
 * Every deferred reply check is classified here, so the enrollment it holds shows one reason (heldReason), the owner can be told the right thing, and the
 * retry time fits the cause. Nothing here ends an enrollment: a hold is never given up on by time (only ProfileNotCheckable is, in the worker).
 *
 * Rows are matched in order (see the design, section 1.1):
 *   1 our reply record (outreach stop store) failed            reply_record_unavailable
 *   2 the provider is busy or failing (429, 5xx, timeout, ...)  busy
 *   3 the mailbox cannot be read (revoked, short of scope, gone) disconnected / revoked | scope | missing
 *   4 the sent message or its conversation is gone (404, ...)  message / thread_missing
 *   5 a delivery notice could not be classified                 message / bounce_unclassified
 *   6 the send record has no mailbox account                    message / send_record_incomplete
 *   7 anything else                                              unknown
 *   L1 a LinkedIn account that cannot be read                    disconnected or busy, by the rules above
 *   L2 one LinkedIn conversation that cannot be read             message / linkedin_conversation
 */

export type MailFailureCls = 'reply_record_unavailable' | 'busy' | 'disconnected' | 'message' | 'unknown';
/**
 * `rate_limited` and `account_error` exist only on a LinkedIn account hold (L1), whose one reason covers busy and unknown too: the detail keeps the class.
 * `regex`: row 3 matched by the error's words alone (no typed error, no 401 or 403 on it). It may be a passing provider answer (a transient Graph
 * "unauthorized"), so the owner is told at once only when it fails again while already held disconnected (design v2.4, section 1.1).
 */
export type MailFailureDetail = 'revoked' | 'scope' | 'missing' | 'regex' | 'thread_missing' | 'bounce_unclassified' | 'send_record_incomplete' | 'linkedin_conversation' | 'rate_limited' | 'account_error';
export type MailFailureProvider = 'gmail' | 'outlook' | 'linkedin';

export interface MailFailure {
  cls: MailFailureCls;
  /** Only where the table gives one (disconnected and message rows). */
  detail?: MailFailureDetail;
}

/** The reason an enrollment shows while it is held. `mailbox_unreadable` is the value written before B1-M: still read, never written. */
export type MailHoldReason =
  | 'mailbox_disconnected' | 'mailbox_busy' | 'mailbox_unknown_error' | 'message_unreadable' | 'reply_record_unavailable' | 'linkedin_account_unreadable';

/** Every reason this module writes, and the legacy one: a hold for a failed read, whose run of holds (holdStartedAt) goes on across a change between them. */
export const MAILBOX_HOLD_REASONS: readonly string[] = [
  'mailbox_unreadable', 'mailbox_disconnected', 'mailbox_busy', 'mailbox_unknown_error', 'message_unreadable', 'reply_record_unavailable', 'linkedin_account_unreadable',
];
export const isMailboxHoldReason = (reason: unknown): boolean => typeof reason === 'string' && MAILBOX_HOLD_REASONS.includes(reason);

/** One reason per enrollment: the first of these that any of its failed reads has. */
export const CLASS_PRIORITY: readonly MailFailureCls[] = ['disconnected', 'busy', 'unknown', 'reply_record_unavailable', 'message'];

/** The failure that decides what an enrollment shows, of two (the earlier one on a tie). */
export function morePressing<T extends MailFailure>(a: T | null | undefined, b: T): T {
  if (!a) return b;
  return CLASS_PRIORITY.indexOf(b.cls) < CLASS_PRIORITY.indexOf(a.cls) ? b : a;
}

/** A class whose cause is the whole account (rows 2 and 3): siblings read in the next two minutes are not read again, and get this class. */
export const isAccountWide = (cls: MailFailureCls): boolean => cls === 'busy' || cls === 'disconnected';

const RATE_REASONS = /^(?:rateLimitExceeded|userRateLimitExceeded|dailyLimitExceeded|quotaExceeded|backendError)$/i;
const RATE_REASON_TEXT = /\b(?:rateLimitExceeded|userRateLimitExceeded|dailyLimitExceeded|quotaExceeded)\b/i;
const NETWORK_CODES = /^(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ESOCKETTIMEDOUT|ECONNABORTED)$/;
/**
 * The provider or the network failing, in the words Gmail, Graph and Node use when no status is attached: the pattern the check used before B1-M
 * (PROVIDER_OUTAGE) plus ENOTFOUND. Read only when the error carries no 401, 403 or 404 (Graph adds "try again" to a 403).
 */
const BUSY_TEXT = /\b(?:429|5\d\d)\b|backendError|rateLimitExceeded|userRateLimitExceeded|rate limit|quota exceeded|throttl|service is currently unavailable|service unavailable|temporarily unavailable|internal error encountered|backend error|try again|timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/i;
/** Row 3 in words: the pattern the check used before B1-M (ACCOUNT_LEVEL_PROBLEM) without "no mailbox account" (row 6), split by what fixes it. */
const MISSING_TEXT = /not connected|mail service not enabled|mailbox is either inactive|soft-deleted|hosted on-premise|cannot read sent threads/i;
const REVOKED_TEXT = /revoked|invalid_grant|unauthori[sz]ed|invalid (?:authentication )?credentials|reconnect|\b401\b/i;
const SCOPE_TEXT = /insufficient|permission|Mail\.Read|forbidden|access is denied|\b403\b/i;
const THREAD_MISSING_TEXT = /Gmail returned an empty thread|no conversation id|no thread id|Outlook sent item not found|Outlook returned an empty conversation|the sent message was not found|requested entity was not found/i;

/** The HTTP status an error carries: on the object first (Gaxios, axios, Graph), else as written in the message ("HTTP 403", "(403)", "Backend Error 503"). */
function statusOf(e: any, message: string): number {
  const own = Number(e?.response?.status ?? e?.status ?? e?.statusCode ?? (typeof e?.code === 'number' ? e.code : NaN));
  if (Number.isFinite(own) && own >= 100 && own < 600) return own;
  const written = /\bHTTP\s*(\d{3})\b/i.exec(message)?.[1] ?? /\b(401|403|404|429|5\d\d)\b/.exec(message)?.[1];
  return written ? Number(written) : NaN;
}

function reasonsOf(e: any): string[] {
  return [...(Array.isArray(e?.errors) ? e.errors : []), ...(Array.isArray(e?.response?.data?.error?.errors) ? e.response.data.error.errors : [])]
    .map((x: any) => String(x?.reason ?? ''));
}

const nameOf = (e: any): string => `${String(e?.name ?? '')} ${String(e?.constructor?.name ?? '')}`;

/** Rows 2 and 3 alone: busy, disconnected, or neither (null). */
function accountRows(e: any, message: string): MailFailure | null {
  const name = nameOf(e);
  const status = statusOf(e, message);
  // Row 2: the provider is busy or failing. A 403 is busy only with a rate reason (Gmail's quota answers); any other 403 is row 3.
  const rateReason = reasonsOf(e).some((r) => RATE_REASONS.test(r)) || RATE_REASON_TEXT.test(message);
  if (/QuotaError/.test(name)
    || status === 429 || (status >= 500 && status < 600)
    || (status === 403 && rateReason)
    || NETWORK_CODES.test(String(e?.code ?? ''))
    || /\b(?:TimeoutError|AbortError)\b/.test(name)
    || (status !== 401 && status !== 403 && status !== 404 && (BUSY_TEXT.test(message) || rateReason))) {
    return { cls: 'busy' };
  }
  // Row 3: the mailbox itself cannot be read. Reconnecting fixes it; waiting does not.
  // A typed error or a 401/403 status is sure; the words alone may be a passing answer (detail `regex`: told on a second failure in a row).
  if (/TokenRevokedError/.test(name)) return { cls: 'disconnected', detail: 'revoked' };
  if (/NotConnectedError/.test(name)) return { cls: 'disconnected', detail: 'missing' };
  if (status === 401) return { cls: 'disconnected', detail: 'revoked' };
  if (status === 403) return { cls: 'disconnected', detail: 'scope' };
  if (MISSING_TEXT.test(message) || REVOKED_TEXT.test(message) || SCOPE_TEXT.test(message)) return { cls: 'disconnected', detail: 'regex' };
  return null;
}

/**
 * The class of one failed read. `err` is whatever the read threw (an Error, a provider error with a status, a LinkedInReplyUnreadableError); an empty message
 * is still a failure (never "nothing wrong"). Pure: no I/O.
 */
export function classifyMailFailure(err: unknown, provider: MailFailureProvider): MailFailure {
  const e = err as any;
  const message = (typeof e?.message === 'string' && e.message.trim()) || '';
  const name = nameOf(e);

  // Row 1: our own record of a reply failed (the mailbox was read fine).
  if (/StopNotRecordedError/.test(name) || e?.stopStore === true || e?.cls === 'reply_record_unavailable') return { cls: 'reply_record_unavailable' };

  if (provider === 'linkedin' || /LinkedInReplyUnreadableError/.test(name)) return classifyLinkedIn(e, message);

  const account = accountRows(e, message);
  if (account) return account;
  // Rows 4 to 6: one message, not the mailbox.
  if (statusOf(e, message) === 404 || THREAD_MISSING_TEXT.test(message)) return { cls: 'message', detail: 'thread_missing' };
  if (/a bounce could not be classified/i.test(message)) return { cls: 'message', detail: 'bounce_unclassified' };
  if (/the sent email has no mailbox account/i.test(message)) return { cls: 'message', detail: 'send_record_incomplete' };
  return { cls: 'unknown' };
}

/**
 * L1 and L2 (design v2.2, mapped explicitly). A conversation that cannot be read is message-level. An account that cannot be read: "...is not connected" is
 * disconnected; "LinkedIn is not accepting requests from this account for now" (it carries the back-off) is busy; any other is unknown. The detail keeps the
 * class, as all three share one reason on the enrollment.
 */
function classifyLinkedIn(e: any, message: string): MailFailure {
  if (e?.accountLevel === false) return { cls: 'message', detail: 'linkedin_conversation' };
  if (/is not connected/i.test(message)) return { cls: 'disconnected', detail: 'missing' };
  if (/not accepting requests from this account for now/i.test(message)) return { cls: 'busy', detail: 'rate_limited' };
  return { cls: 'unknown', detail: 'account_error' };
}

/** The reason an enrollment held by this failure shows. A LinkedIn account has one reason whatever the class; a LinkedIn conversation is message-level. */
export function heldReasonFor(failure: MailFailure, provider: MailFailureProvider | 'none'): MailHoldReason {
  if (failure.cls === 'reply_record_unavailable') return 'reply_record_unavailable';
  if (failure.cls === 'message') return 'message_unreadable';
  if (provider === 'linkedin') return 'linkedin_account_unreadable';
  return failure.cls === 'disconnected' ? 'mailbox_disconnected' : failure.cls === 'busy' ? 'mailbox_busy' : 'mailbox_unknown_error';
}

/** What a held enrollment's own fields say its class is (the inverse of heldReasonFor; null for a reason this module does not write). */
export function heldClassOf(heldReason: unknown, heldDetail: unknown): MailFailureCls | null {
  switch (heldReason) {
    case 'mailbox_disconnected': return 'disconnected';
    case 'mailbox_busy': return 'busy';
    case 'mailbox_unknown_error': return 'unknown';
    case 'message_unreadable': return 'message';
    case 'reply_record_unavailable': return 'reply_record_unavailable';
    case 'linkedin_account_unreadable': return heldDetail === 'revoked' || heldDetail === 'scope' || heldDetail === 'missing' ? 'disconnected' : heldDetail === 'rate_limited' ? 'busy' : 'unknown';
    default: return null;
  }
}

/** The account a hold is about, on the enrollment (`heldAccount`). */
export interface HeldAccount {
  provider: MailFailureProvider;
  accountId: string;
  /** What the customer reads for it (the mailbox address, or a plain description). */
  label: string;
}

/** Classes about the whole account: a read of that account that succeeds proves them over (design v2.3, PR 2 "Exact behaviour" 4). */
export const ACCOUNT_CLASSES: readonly MailFailureCls[] = ['disconnected', 'busy', 'unknown'];

/**
 * The key of a hold on the sequence (`mailboxHolds`): `<cls>|<provider>|<accountId>`, with `-` for a part there is none of (design v2.3, section 1.2): our
 * reply record is `reply_record_unavailable|-|-`; a send with no mailbox account is `message|<provider>|-`. Built from the class and the account alone, so the
 * same key comes from the failure and from the enrollment it held.
 * Busy and unknown share one key per mailbox, `busy|<provider>|<accountId>` (coordinator's call, 2026-12-20): to the owner both are the same temporary or
 * unclear problem with one wording, so a lead flapping between the two is one problem, told once. A disconnection keeps a key of its own.
 */
export function mailboxHoldKey(cls: MailFailureCls, account?: { provider?: string | null; accountId?: string | null } | null): string {
  const clean = (s: string) => s.replace(/[|\s]/g, '_').slice(0, 200) || '-';
  return `${holdKeyClass(cls)}|${account?.provider ? clean(account.provider) : '-'}|${account?.accountId ? clean(account.accountId) : '-'}`;
}

/** The class part of a hold's key: unknown is keyed with busy (see mailboxHoldKey). */
export const holdKeyClass = (cls: MailFailureCls): MailFailureCls => (cls === 'unknown' ? 'busy' : cls);

/** The provider of the send a `send_record_incomplete` hold is about: the first mailbox send with no account (as checkNativeMailbox reads them, in order). */
export function incompleteSendProvider(emailSends: ReadonlyArray<{ provider?: string; accountId?: string }> | undefined): MailFailureProvider | undefined {
  const send = (emailSends ?? []).find((s) => s.provider !== 'resend' && !s.accountId);
  return send ? (send.provider === 'outlook' ? 'outlook' : 'gmail') : undefined;
}

/**
 * The key a held enrollment counts towards, or null when it is not held for one of these reasons. A hold with no account is matched by its reason and detail
 * (and, for a send with no mailbox account, that send's provider).
 */
export function mailboxHoldKeyOf(enrollment: {
  heldReason?: unknown; heldDetail?: unknown; heldAccount?: Partial<HeldAccount> | null; emailSends?: ReadonlyArray<{ provider?: string; accountId?: string }>;
}): string | null {
  const cls = heldClassOf(enrollment.heldReason, enrollment.heldDetail);
  if (!cls) return null;
  const account = enrollment.heldAccount;
  if (account?.provider && account?.accountId) return mailboxHoldKey(cls, account);
  // A LinkedIn hold whose account is not known is still LinkedIn's (`<cls>|linkedin|-`): told with the LinkedIn wording and timing, never a mailbox's.
  if (isLinkedInHold(enrollment.heldReason, enrollment.heldDetail) || account?.provider === 'linkedin') return mailboxHoldKey(cls, { provider: 'linkedin' });
  return mailboxHoldKey(cls, enrollment.heldDetail === 'send_record_incomplete' ? { provider: incompleteSendProvider(enrollment.emailSends) } : null);
}

/** Whether a hold is about LinkedIn by its reason and detail alone (an account-level LinkedIn hold, or an unreadable LinkedIn conversation). */
export const isLinkedInHold = (heldReason: unknown, heldDetail: unknown): boolean =>
  heldReason === 'linkedin_account_unreadable' || (heldReason === 'message_unreadable' && heldDetail === 'linkedin_conversation');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
export const REPLY_RECORD_RETRY_MS = 30 * MIN;
export const BUSY_RETRY_MS = 6 * HOUR;
export const DISCONNECTED_RETRY_MS = 6 * HOUR;
export const MESSAGE_RETRY_MS = 30 * MIN;
export const MESSAGE_LONG_RETRY_MS = 6 * HOUR;
/** A message-level hold older than this is looked at every six hours, not every half hour. */
export const MESSAGE_LONG_AFTER_MS = 24 * HOUR;

/** B2: the first look after a busy (or unknown) mailbox read; each look in a row that finds it so doubles it, up to BUSY_RETRY_MS. */
export const BUSY_FIRST_RETRY_MS = 30 * MIN;
/** B2: busyCount is kept at most this: 30 min·2^4 is already past the 6 h cap. */
export const BUSY_COUNT_MAX = 4;

/**
 * B2 (design v2.4, PR 3): the wait before the next look at a mailbox whose provider was busy (row 2) or failed in a way we do not recognise (row 7, "as
 * busy") `busyCount` looks in a row: min(6 h, 30 min·2^busyCount), times a random 0.8-1.2 so the leads of one busy mailbox do not all come back together.
 */
export function busyRetryMs(busyCount: number, random: () => number = Math.random): number {
  const n = Number.isFinite(busyCount) && busyCount > 0 ? Math.min(Math.floor(busyCount), BUSY_COUNT_MAX) : 0;
  const r = random();
  const spread = 0.8 + 0.4 * (Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0.5);
  return Math.round(Math.min(BUSY_RETRY_MS, BUSY_FIRST_RETRY_MS * 2 ** n) * spread);
}

/** B2: whether this failure waits by the busy back-off (a mailbox's busy or unknown failure; a LinkedIn account keeps its own retry time or 6 h, row L1). */
export const backsOffAsBusy = (failure: MailFailure, provider: MailFailureProvider | 'none'): boolean =>
  provider !== 'linkedin' && provider !== 'none' && (failure.cls === 'busy' || failure.cls === 'unknown');

/**
 * When to look again. `heldForMs`: how long the enrollment has been held for this same reason (0 for a new hold). `retryMs`: a time the source itself gave
 * (a LinkedIn account's back-off), used for a LinkedIn account hold. `busyCount` (B2): busy looks in a row before this one, for a mailbox's busy or unknown
 * failure (see busyRetryMs); without it, the flat 6 h of B1-M.
 */
export function retryAfterMs(failure: MailFailure, provider: MailFailureProvider | 'none', heldForMs: number, retryMs?: number, busyCount?: number): number {
  if (failure.cls === 'reply_record_unavailable') return REPLY_RECORD_RETRY_MS;
  if (failure.cls === 'message') return heldForMs > MESSAGE_LONG_AFTER_MS ? MESSAGE_LONG_RETRY_MS : MESSAGE_RETRY_MS;
  if (provider === 'linkedin' && typeof retryMs === 'number' && Number.isFinite(retryMs) && retryMs > 0) return retryMs;
  if (typeof busyCount === 'number' && backsOffAsBusy(failure, provider)) return busyRetryMs(busyCount);
  return failure.cls === 'disconnected' ? DISCONNECTED_RETRY_MS : BUSY_RETRY_MS;
}
