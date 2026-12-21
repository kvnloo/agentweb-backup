/**
 * ENG-3401: did a lead reply to, or bounce, the emails a drip enrollment sent from the owner's
 * connected Gmail/Outlook mailbox?
 *
 * Reads only the conversations of the exact messages the enrollment sent, through the sequence
 * owner's own mailbox. Fails closed: if any of them cannot be read or understood, it throws
 * NativeMailCheckDeferredError and the caller must not send.
 */
import type { DripSequence, ExitCause, HeldSend, SequenceEmailSend, SequenceEnrollment } from './dripSequenceDb';
import { bootstrapEmailProviders, getEmailProvider, type ThreadMessage } from './emailProviderService';
import { classifyReply, CLASSIFIER_VERSION, NOT_A_REPLY } from './dripInboundReplyClassifier';
import { plainAddress, plainMailbox, plainMailboxList } from './strictAddress';
import { suppressAddress } from './bounceSuppression';
import { answeredMessageId, citedMessageIds } from './gmailOptOutSweep';
import { isAbsenceNotice, isPersonalMail, isSenderAuthenticated, readOptOut, readOutreachReply, senderOf } from './optOutReply';
import { markOutreachStop, type OutreachStopKind } from './outreachStop';
import { getReplyOptOutMode, getReplyStopModeForUsers, ReplyStopScopesUnreadableError, type ReplyOptOutMode } from './replyOptOutMode';
import { classifyMailFailure, isAccountWide, morePressing, type HeldAccount, type MailFailure, type MailFailureCls, type MailFailureDetail } from './mailFailureClass';
import { mailboxLabel } from './mailboxHoldWording';
export { plainMailbox } from './strictAddress';

export const NATIVE_MAIL_CHECK_TIMEOUT_MS = 30 * 1000;

/** What the mailbox check found that ends the enrollment. */
export type NativeMailExit = 'engagement' | 'unsubscribed' | 'bounced' | 'bounced_unproven';
/**
 * ENG-3401 (B1-S): the exit, and why beyond the reason when the reply rule decided it (`reply_stops_outreach_mode` = mark kept the person out and the sequence
 * itself is not set to end on a reply): written together, in one update, by the worker.
 */
export interface NativeMailVerdict { exit: NativeMailExit; cause?: ExitCause }
/** B1-S: an exit the reply rule decided, with the stop it wrote (the reply's time and the stop's kind) and the channel the reply came in by. */
type RuleOutcome = { exit: 'engagement' | 'unsubscribed'; stop?: { at: string; kind: OutreachStopKind; channel: string } };
/** Where a reply read from this send's mailbox came from, as the stop row keeps it (B1-S). */
const replyVia = (enrollment: SequenceEnrollment, send: Pick<SequenceEmailSend, 'provider' | 'accountId'>) => ({
  channel: send.provider, ...(send.accountId ? { viaAccount: send.accountId } : {}), answeredEnrollmentId: enrollment.enrollmentId, classifierVersion: CLASSIFIER_VERSION,
});
type ReplyVia = ReturnType<typeof replyVia>;
/** The kind a reading of the person's reply stops them with (B1-S: a request to stop is `asked_to_stop`, whatever `reply_opt_out_mode` says). */
const kindOfAnswer = (answer: 'stop' | 'not_interested' | 'other'): OutreachStopKind => (answer === 'other' ? 'replied' : answer === 'stop' ? 'asked_to_stop' : 'not_interested');

/**
 * `Final-Recipient: rfc822; a@b`. Spaces and tabs only between the pieces (never \s, which also matches the line break and made the two optional groups
 * ambiguous: a field followed by a long run of blanks took quadratic time, and a lead's own reply can be made to look like a delivery report).
 */
/** Where a bounce quotes the mail it is about: its words, and the addresses in its headers, are ours, not the server's. */
const ORIGINAL_MESSAGE = /^-{2,}\s*(?:original message|forwarded message)|^original message headers:|^[ \t]*(?:received|return-path|mime-version):/im;
/** Enrollments that began before this are not known to have every send recorded (the ids were first kept for the sends after the deploy). */
export const NATIVE_SENDS_RECORDED_FROM_MS = Date.parse('2026-12-17T00:00:00Z');
const FINAL_RECIPIENT_FIELD = /^final-recipient:[ \t]*(?:[\w-]+[ \t]*;[ \t]*)?(\S+)/gim;
const RECIPIENT_FIELD = /^(?:final|original)-recipient:[ \t]*(?:[\w-]+[ \t]*;[ \t]*)?(\S+)/gim;
/** The whole value of a Final-Recipient field (to the end of the line): read by plainAddress, never cut at a space-like character. */
const FINAL_RECIPIENT_LINE = /^final-recipient:[ \t]*(?:[\w-]+[ \t]*;[ \t]*)?([^\r\n]*)$/gim;
/** A delivery report is read up to this much: the status part of a real one is a few hundred characters. */
const MAX_STATUS_TEXT = 64 * 1024;
/** At most MAX_STATUS_TEXT of it, with folded header lines (a continuation starts with a blank) joined, so `Final-Recipient: rfc822;\n user@x.com` reads as one line. */
const cap = (text: string | undefined): string => (text ?? '').slice(0, MAX_STATUS_TEXT).replace(/\r(?!\n)|[\u2028\u2029\u0085\u000b\u000c]/g, '\uFFFD').replace(/\r?\n[ \t]+(?=\S)/g, ' ');

/** ENG-3401: a reply that stops automated outreach could not be recorded. The enrollment must neither exit nor send: it is deferred and read again. */
class StopNotRecordedError extends Error { constructor(what: string) { super(what); this.name = 'StopNotRecordedError'; } }

/**
 * CAN (r1 B1): the stop mode in the scopes the stop is written for (the sequence owner's). While some scope is listed in `reply_stops_outreach_mark_scopes` and these
 * scopes cannot be read, whether this reply is judged as mark cannot be told: it is held like a stop that cannot be recorded (never read as the global mode, which
 * would drop the reply of a listed organisation). Nothing is read, and nothing throws, while no scope is listed.
 */
async function stopModeOf(enrollment: SequenceEnrollment): Promise<ReplyOptOutMode | 'unknown'> {
  try {
    return await getReplyStopModeForUsers([enrollment.userId]);
  } catch (error) {
    if (error instanceof ReplyStopScopesUnreadableError) throw new StopNotRecordedError('a reply could not be judged: the scopes of the reply rule could not be read');
    throw error;
  }
}

/** ENG-3401 (B1-M): what a deferred check was about, beyond its words: its class (mailFailureClass), and the account whose read failed, when one did. */
export interface DeferredFailure extends MailFailure {
  account?: HeldAccount;
  /** For a send with no mailbox account (no `account`): its provider, for the key `message|<provider>|-`. */
  provider?: 'gmail' | 'outlook';
  /** B2: for a message failure about one sent email (thread_missing, bounce_unclassified): which send, and which delivery notices could not be read. */
  send?: HeldSend;
}

/** B2: the key of one recorded mailbox send (what an owner's Continue excuses): provider, mailbox account and the provider's message id. */
export const sendKeyOf = (send: Pick<SequenceEmailSend, 'provider' | 'accountId' | 'messageId'>): string => `${send.provider}|${send.accountId || '-'}|${send.messageId}`;

/** B2: at most this many unreadable notices are named on one hold (each is excused one by one; more come up on the next look). */
const MAX_HELD_NOTICES = 20;

export class NativeMailCheckDeferredError extends Error {
  /** The whole account cannot be read (rows 2 and 3 of the failure table: busy or disconnected), not one message of it. */
  readonly accountLevel: boolean;
  /** ENG-3401: a reply that stops outreach could not be recorded (our outreach stop store, not the mailbox). Set even when a more pressing failure decides the class. */
  readonly stopStore: boolean;
  /** B1-M: the failure class that decides the hold (see mailFailureClass). */
  readonly cls: MailFailureCls;
  readonly detail?: MailFailureDetail;
  /** B1-M: the account the hold is about (absent for our reply record, and for a send that has no mailbox account). */
  readonly account?: HeldAccount;
  readonly provider?: 'gmail' | 'outlook';
  /** B2: the one sent email a message hold is about (see DeferredFailure.send). */
  readonly send?: HeldSend;
  constructor(reason: string, accountLevel = false, stopStore = false, failure?: DeferredFailure) {
    super(stopStore ? `Could not record a reply that stops automated outreach (our outreach store, not the mailbox): ${reason}` : `Could not verify replies and bounces in the sending mailbox: ${reason}`);
    this.name = 'NativeMailCheckDeferredError';
    this.cls = failure?.cls ?? (stopStore ? 'reply_record_unavailable' : 'unknown');
    if (failure?.detail) this.detail = failure.detail;
    if (failure?.account) this.account = failure.account;
    if (failure?.provider) this.provider = failure.provider;
    if (failure?.send) this.send = failure.send;
    this.accountLevel = failure ? isAccountWide(this.cls) : accountLevel;
    this.stopStore = stopStore;
  }
}
let stopWriteFailures = 0;
/** ENG-3401: how many mailbox checks were deferred because a stop could not be recorded, since the process started (logged each time). */
export const nativeStopWriteFailures = (): number => stopWriteFailures;

/**
 * Mailboxes whose provider failed or timed out in the last couple of minutes (see checkNativeMailbox), with the class of that failure (busy or disconnected
 * only: B1-M row 2 and 3), so an enrollment skipped inside the window is held for the same reason as the one that failed.
 */
const accountDownUntil = new Map<string, { until: number; cls: MailFailureCls; detail?: MailFailureDetail }>();
/** Per owner, provider and mailbox: another AgentWeb user connecting the same address must not be held up by this one's failures. */
const downKey = (enrollment: SequenceEnrollment, send: SequenceEmailSend): string => `${enrollment.userId}|${send.provider}|${send.accountId}`;
const ACCOUNT_DOWN_MS = 2 * 60 * 1000;
export const __resetNativeMailOutagesForTests = (): void => accountDownUntil.clear();

/** What a failed read says, for the log and the error: never empty (an empty body is still a failed read, never "nothing wrong"). */
const failureText = (error: unknown): string => {
  const e = error as any;
  return (typeof e?.message === 'string' && e.message.trim()) || 'unknown error';
};

/** The account a send went out from, as the hold records it (the label is what the customer reads). */
function accountOfSend(send: SequenceEmailSend): HeldAccount | undefined {
  if (!send.accountId || send.provider === 'resend') return undefined;
  return { provider: send.provider, accountId: send.accountId, label: mailboxLabel(send.provider) };
}

/** `text` names the address, not a longer one that merely contains it (`ann@acme.com` is not in `joann@acme.com`). */
function mentions(text: string, address: string): boolean {
  if (!address) return false;
  const lower = text.toLowerCase();
  for (let at = lower.indexOf(address); at !== -1; at = lower.indexOf(address, at + 1)) {
    const before = lower[at - 1] ?? ' ';
    const after = lower[at + address.length] ?? ' ';
    const afterNext = lower[at + address.length + 1] ?? ' ';
    if (!/[\w.+-]/.test(before) && !(/[\w-]/.test(after) || (after === '.' && /\w/.test(afterNext)))) return true;
  }
  return false;
}

/**
 * Is one of the addresses in a To/Cc value the sending mailbox, one of its plus-tagged or Gmail-dotted spellings, or another address at the same domain (an alias,
 * a send-as address)? A message to nobody of ours (a promotion that BCC'd it) is not.
 */
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com']);
function addressedToMailbox(recipients: string, own: string): boolean {
  const norm = (a: string) => {
    const at = a.lastIndexOf('@');
    const local = at < 0 ? a : a.slice(0, at);
    let domain = at < 0 ? '' : a.slice(at + 1);
    if (domain === 'googlemail.com') domain = 'gmail.com';
    const base = local.split('+')[0];
    return { local: domain === 'gmail.com' ? base.replace(/\./g, '') : base, domain };
  };
  const mine = norm(own.toLowerCase());
  // Split into tokens and read the text around each at-sign: a scan for the whole address shape is quadratic on a long run with no at-sign, and a header is the lead's to write.
  return recipients.slice(0, 8192).toLowerCase().split(/[\s,;:<>"()]+/).some((token) => {
    if (token.lastIndexOf('@') <= 0) return false;
    const r = norm(token);
    if (r.domain !== mine.domain) return false;
    // On a mail provider's own domain "the same domain" means nothing: it must be the mailbox itself (or its plus-tag / dotted spelling).
    return FREE_MAIL.has(mine.domain) ? r.local === mine.local : true;
  });
}

const addressOf = (value: string): string => {
  // The last `<...>` that holds an address (not a `<mailto:...>` or a name like `<Front Desk>`), else the text without a trailing comment. No leading `\s*` in the comment pattern: the header is the lead's to write, and a
  // pattern that starts with white space is quadratic on a long run of it.
  const withoutComment = value.replace(/\([^()]*\)\s*$/, ''); // first: `Pat <lead@x.com> (via <me@ourco.com>)` is the lead, not the address in the comment
  const bracketed = [...withoutComment.matchAll(/<([^<>]+)>/g)].map((m) => m[1]).filter((x) => x.includes('@') && !/^\s*mailto:/i.test(x));
  return (bracketed.pop() ?? withoutComment).trim().toLowerCase();
};

// ── Bounce classification ──────────────────────────────────────────────────

/**
 * hard: the address cannot receive mail. policy: the receiver refused this sender or message, which
 * says nothing about the address. soft: temporary, or specific to this message. unknown: unreadable.
 */
export type NativeBounceKind = 'hard' | 'policy' | 'soft' | 'unknown';

const POLICY_TEXT = /\b(spam|blocked|block ?list(ed)?|black ?list(ed)?|polic(y|ies)|reputation|dmarc|dkim|spf|unsolicited|not authori[sz]ed)\b/i;
const HARD_TEXT = /\b(user unknown|unknown user|no such (user|recipient|mailbox)|recipient unknown|does(n't| not) exist|address not found|(address|user|mailbox|recipient|account) (wasn't|was not|couldn't be|could not be|can ?not be|not) found|invalid recipient|no longer (valid|in use)|account (is )?(disabled|deactivated))\b/i;
const SOFT_TEXT = /\b(mailbox (is )?full|over quota|quota exceeded|temporar(y|ily)|try again later|greylist(ed)?|delivery incomplete|delayed|message too large|daily (user )?sending limit|reached a limit for sending|sending limit exceeded)\b/i;

function kindOfStatus(code: string, text: string): NativeBounceKind | null {
  if (text.length > 65536) text = text.slice(0, 65536); // a notice's body is written by whoever sent it
  if (code.startsWith('4.')) return 'soft';
  if (/^5\.7\.|^5\.1\.[78]$/.test(code)) return 'policy'; // 5.1.7/5.1.8 reject the SENDER's address
  // 5.4.x is a routing or relay failure ("unable to route", "relay access denied"): it names the path to the domain, not the
  // recipient, and Exchange uses 5.4.1 for a missing recipient and for a misconfigured server alike. Treated as a soft failure
  // (the address is not written off; nothing exits), unless the message text says the recipient does not exist. Microsoft 365's own wording for a recipient
  // that is not in the tenant (Microsoft's documented directory-based edge blocking) is "550 5.4.1 Recipient address rejected: Access denied": 10 of the 27
  // bounces from Keensight's first send were that answer under Gmail's "Message blocked" heading. Treated as a dead address (blocks of the sender are normally
  // 5.7.x policy codes); the other reading, a recipient server refusing us, is not provable from the notice alone.
  if (/^5\.4\.(1|4)$/.test(code)) return HARD_TEXT.test(text) || /recipient\s+address(?:es)?\s+rejected\s*(?::\s*)?access\s+denied/i.test(text) ? 'hard' : 'soft';
  // Gmail answers 5.2.1 for a mailbox that is receiving too fast as well as for one that is disabled: the rate wording decides.
  if (/^5\.2\.1$/.test(code) && /rate that prevents|receiving mail at a rate|too many|rate limit/i.test(text)) return 'soft';
  if (/^5\.1\.(1|2|3|6|10)$|^5\.2\.1$|^5\.4\.310$/.test(code)) return 'hard';
  if (/^5\.4\.(6|7|300|316|317)$|^5\.2\.12[12]$/.test(code)) return 'soft'; // expired in queue, hop count, a receive limit: the path or the limit, not a dead address
  if (/^5\.(4\.5|1\.90)$/.test(code)) return 'soft'; // the SENDING account's daily limit (Gmail 5.4.5, Exchange Online 5.1.90): nothing is wrong with the recipient
  if (/^5\.(2\.0|4\.14)$/.test(code)) return 'soft'; // a store or loop problem on their side (STOREDRV, hop count), not proof of a dead address
  if (/^5\.2\.[23]$|^5\.3\.4$/.test(code)) return 'soft'; // full mailbox, message too large
  return null; // generic (5.0.0, 5.5.0 ...): the text decides
}

/**
 * One delivery report can hold a block per recipient. Only the block that names `to` may decide this lead's outcome: another
 * recipient's 5.1.1 must not make a policy refusal of this lead look like a dead address. With no block naming `to`, the whole report is used.
 */
export function reportForRecipient(report: string, to?: string): string {
  if (!to) return report;
  const blocks = report.split(/\r?\n[ \t]*\r?\n/);
  const recipientOf = (block: string) => {
    // A block's recipient is its Final-Recipient; Original-Recipient (where the message was addressed) counts only for a block with no Final-Recipient at all.
    const finals = [...block.matchAll(FINAL_RECIPIENT_FIELD)].map((m) => m[1]).filter((a) => a.includes('@')).map(addressOf);
    return finals.length > 0 ? finals : [...block.matchAll(RECIPIENT_FIELD)].map((m) => m[1]).filter((a) => a.includes('@')).map(addressOf);
  };
  const mine = blocks.filter((b) => recipientOf(b).includes(to));
  if (!mine.length || blocks.every((b) => recipientOf(b).length === 0)) return report;
  // The per-message fields before the first recipient block (reporting MTA, arrival date) come along; they carry no status.
  return mine.join('\n\n');
}

/**
 * The ONE block of a delivery report whose Final-Recipient (a single field, read whole and strictly) is `to`, or null. Only that block may prove the lead dead: another recipient's block
 * (even one that LOOKS like it names the lead, such as a quoted local part holding the lead's address), a header of the notice (X-Failed-Recipients) or the body are not the server's word
 * about this address.
 */
function leadBlock(report: string, to: string): string | null {
  const mine = report.split(/\r?\n[ \t]*\r?\n/).filter((block) => {
    const finals = [...block.matchAll(FINAL_RECIPIENT_LINE)].map((m) => plainAddress(m[1]));
    return finals.length === 1 && finals[0] === to;
  });
  return mine.length === 1 ? mine[0] : null;
}

/** Whether this block (the lead's own) carries a status code that names a missing recipient, read from the block alone. */
function provenFromBlock(block: string): boolean {
  if (!/^action:[ \t]*failed\b/im.test(block)) return false; // a delayed or relayed block says nothing final
  const diagnostic = /^diagnostic-code:(.*(?:\r?\n[ \t].*)*)/im.exec(block)?.[1] ?? '';
  // The FIRST status code of the server's diagnostic (or, with none, of the block) decides: a later number in free text (a scanner's version) never does.
  for (const source of [diagnostic, block]) {
    const first = /(?<![\d.])[45]\.\d{1,3}\.\d{1,3}(?!\.?\d)/.exec(source)?.[0];
    if (!first) continue;
    return kindOfStatus(first, block) === 'hard' && explicitHardCode(first, block);
  }
  return false;
}

/** A hard verdict that comes from an enhanced status code that names a missing recipient (not from words in the notice): the only kind that is written down as do-not-contact. */
function explicitHardCode(code: string, text: string): boolean {
  if (/^5\.1\.(1|2|3|6|10)$|^5\.4\.310$/.test(code)) return true;
  if (/^5\.2\.1$/.test(code)) return true; // kindOfStatus already routed the "receiving too fast" wording to soft
  if (/^5\.4\.(1|4)$/.test(code)) return /recipient\s+address(?:es)?\s+rejected\s*(?::\s*)?access\s+denied/i.test(text); // Microsoft's documented wording for a recipient that is not in the tenant
  return false;
}

const escapeForRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether this notice is Gmail's own: sent from Google's bounce address, passed DKIM for googlemail.com according to the FIRST Authentication-Results header (the one Google's own
 * server added; a sender can write later ones), and not in Spam or Trash. Anyone who has seen a Message-ID we sent (every recipient has) can write a mail that looks like a
 * notice for it, so only a notice that passes this may write a lead off as do-not-contact. A notice from another system (Exchange, Yahoo ...) still ends the enrollment; it
 * just does not write the lead off.
 */
export function isAuthenticGmailNotice(m: Pick<ThreadMessage, 'from' | 'labelIds' | 'authenticationResults' | 'toHeaders'>, expectedTo: readonly string[]): boolean {
  // The raw From header, strictly: `Name <mailer-daemon@googlemail.com>` or the bare address, with no comment or second address around it (a parser that reads "the last <...>"
  // would take it out of `(<mailer-daemon@googlemail.com>) postmaster@attacker.example`).
  if (!/^(?:[^()<>@,;:\\"\[\]]*|\s*"[^"\\]*"\s*)<mailer-daemon@googlemail\.com>\s*$|^\s*mailer-daemon@googlemail\.com\s*$/i.test(String(m.from ?? ''))) return false;
  if ((m.labelIds ?? []).some((l) => l === 'SPAM' || l === 'TRASH')) return false;
  // A genuine notice is addressed to whoever sent the email it is about. A real notice that was sent on to us unchanged (a DKIM signature stays valid when a message is re-sent) is addressed to someone else.
  // Exactly one To header holding exactly one address, and it is the mailbox or the From of the email the notice is about.
  const toHeaders = m.toHeaders ?? [];
  if (toHeaders.length !== 1 || expectedTo.length === 0) return false;
  const addressed = plainMailbox(toHeaders[0]); // one plainly written mailbox (a quoted local part such as `"x<us@ourco.com>"@evil.example` is not read as `us@ourco.com`)
  if (!addressed || !expectedTo.map((a) => plainMailbox(a)).includes(addressed)) return false;
  // Google's own first result, DKIM first, signed for exactly googlemail.com (not a longer domain that starts with it).
  return /^\s*mx\.google\.com\s*;\s*dkim=pass\s+header\.i=@googlemail\.com(?=[\s;])/i.test(String(m.authenticationResults ?? ''));
}

/** The verdict and whether a hard one rests on a status code (`byCode`) or only on words in the notice. */
export function classifyNativeBounceWithBasis(
  message: Pick<ThreadMessage, 'subject' | 'bodyText' | 'deliveryStatusText'>,
  to?: string,
  /** The subject of the email we sent (its base form): an NDR echoes it, in the Subject header AND in an "Original Message Details" block of the body. Its words say nothing about why the mail failed. */
  sentSubject?: string,
): { kind: NativeBounceKind; byCode: boolean } {
  // Some bounces append the original mail as text. Its words are ours, not the server's.
  const body = message.bodyText.split(ORIGINAL_MESSAGE)[0];
  const report = reportForRecipient(cap(message.deliveryStatusText), to ? addressOf(to) : undefined);
  // The subject is not read: an NDR echoes OUR subject ("Undeliverable: Your website doesn't exist on ChatGPT"), whose words say nothing about why it bounced.
  let text = `${report}\n${body}`.replace(/\u2019/g, "'");
  // ...and neither is a labelled `Subject:` line of the body, nor our subject wherever else it is echoed.
  text = text.replace(/^[ \t>]*(?:subject|betreff|objet|asunto|oggetto|assunto)[ \t]*:.*$/gim, ' ');
  const echoed = String(sentSubject ?? '').replace(/\u2019/g, "'").replace(/\s+/g, ' ').trim();
  if (echoed.length >= 10 && echoed.length <= 300 && /\s/.test(echoed)) text = text.replace(/\s+/g, ' ').replace(new RegExp(escapeForRegExp(echoed), 'gi'), ' '); // a phrase only: a one-word subject would delete words from the server's own text

  // A refusal of OUR sender address (Exim's sender callout: "Verification failed for <me@ourco.com> ... 550 5.1.1 ... User unknown") quotes a status code that says
  // nothing about the recipient: it is a policy refusal, whatever code it quotes.
  const calloutAbout = /verification failed for\s*<([^>\s]+)>/i.exec(`${report}\n${text}`)?.[1]?.toLowerCase();
  if (/sender verify failed|sender address rejected/i.test(`${report}\n${text}`) || (calloutAbout && calloutAbout !== (to ? addressOf(to) : undefined))) return { kind: 'policy', byCode: false };

  // The server's own diagnostic outranks a relay's summary Status field, which is often generic.
  const diagnostic = /^diagnostic-code:(.*(?:\r?\n[ \t].*)*)/im.exec(report)?.[1] ?? '';
  for (const source of [diagnostic, report, text]) {
    for (const match of source.matchAll(/(?<![\d.])[45]\.\d{1,3}\.\d{1,3}(?!\.?\d)/g)) {
      const code = match[0];
      const kind = kindOfStatus(code, text);
      if (!kind) continue;
      // A dotted triple is the SERVER's word only when it comes from the delivery-status part of the notice, or, with no such part, right after an SMTP reply code ("550 5.1.1").
      // A version number or a clause number in a body that quotes our own email ("WordPress 5.2.1") is not a status code.
      const at = match.index ?? 0;
      const serverSaid = source !== text || (!report && /(?:^|\D)5\d\d[ -]$/.test(source.slice(Math.max(0, at - 5), at)));
      // With a lead named, the proof comes from THAT lead's own report block alone (a co-recipient's block, the body and the notice's headers never supply it); with none (a caller that only
      // wants the verdict) the old reading applies.
      if (!to) return { kind, byCode: kind === 'hard' && serverSaid && explicitHardCode(code, report || text) };
      const own = leadBlock(cap(message.deliveryStatusText), addressOf(to));
      return { kind, byCode: kind === 'hard' && !!own && provenFromBlock(own) };
    }
  }
  if (POLICY_TEXT.test(text)) return { kind: 'policy', byCode: false };
  if (HARD_TEXT.test(text)) return { kind: 'hard', byCode: false };
  if (SOFT_TEXT.test(text)) return { kind: 'soft', byCode: false };
  return { kind: 'unknown', byCode: false };
}

export function classifyNativeBounce(
  message: Pick<ThreadMessage, 'subject' | 'bodyText' | 'deliveryStatusText'>,
  to?: string,
  sentSubject?: string,
): NativeBounceKind {
  return classifyNativeBounceWithBasis(message, to, sentSubject).kind;
}

// ── Conversation evaluation ────────────────────────────────────────────────

const headerOf = (m: ThreadMessage, name: string) => [m.headers[name] ?? ''].flat().join(' ');

/** The addresses a bounce names as failed, where it names any. */
export function failedRecipients(m: ThreadMessage): string[] {
  // Final-Recipient only: Original-Recipient is where the message was ADDRESSED (a list or alias that expanded to several people), not who it failed for.
  const named = [...cap(m.deliveryStatusText).matchAll(FINAL_RECIPIENT_FIELD)].map((r) => r[1]).filter((a) => a.includes('@'));
  return [...headerOf(m, 'x-failed-recipients').split(','), ...named].map(addressOf).filter(Boolean);
}

/** The addresses a notice names as failed, read strictly (see plainMailbox): the only list that may write a lead off. */
export function provableFailedRecipients(m: ThreadMessage): string[] {
  const named = [...cap(m.deliveryStatusText).matchAll(FINAL_RECIPIENT_LINE)].map((r) => plainAddress(r[1]));
  const header = headerOf(m, 'x-failed-recipients').slice(0, 8192).split(',').slice(0, 100).map((t) => plainMailbox(t));
  return [...new Set([...named, ...header].filter((a): a is string => !!a))];
}

export interface ThreadVerdict {
  replied: boolean;
  bounce: NativeBounceKind | null;
  /** Present (true) when a hard bounce rests on a status code that names a missing recipient, not only on words in the notice. */
  bounceProven?: true;
  /** Why, for the log: one short entry per message that counted as a reply or a bounce (message ids only, never addresses or text). */
  why: string[];
  /** B2: the ids of this lead's delivery notices that could not be classified (present only when there are some). */
  unknownBounceIds?: string[];
  /** B2: with ExcusedReading.sentMissing only, the ids of the messages that counted as the lead's reply (present only when there are some). */
  replyIds?: string[];
}

/** B2: how a conversation is read past what the owner chose to continue past (an owner's Continue on a held lead). */
export interface ExcusedReading {
  /** Messages not read at all (delivery notices the owner continued past). */
  skip?: ReadonlySet<string>;
  /**
   * The sent message's own conversation cannot be found and the owner continued past it: there is no sent message. Only mail found by searching for the lead
   * counts, from the enrollment's start; a reply that answers some other message counts too (we cannot tell whether it answers ours, and stopping is the safe reading).
   */
  sentMissing?: boolean;
}

/** `Re:`/`Fwd:` prefixes and a gateway's `[EXTERNAL]` tag (in any order) are not part of the subject. */
const baseSubject = (subject: string) => subject.replace(/^\s*(?:(?:re|fw|fwd|aw|sv|antw)\s*:\s*|\[(?:ext(?:ernal)?\b|caution\b|warning\b)[^\]]{0,30}\]\s*)+/i, '').trim().toLowerCase();

/** Pure: what the conversation of one sent message says about the person it was sent to. */
export function evaluateSentThread(
  messages: ThreadMessage[],
  sentTo: string,
  ownAddress?: string,
  searchOnly: ReadonlySet<string> = new Set(),
  /** Some of the enrollment's earlier sends were not recorded (it began before ids were kept): a reply to one of those cites a message we do not know, and must still count. */
  repliesToOtherMessagesCount = false,
  /** With repliesToOtherMessagesCount: the lead's replies since the enrollment began count, not only those after the first send we recorded. */
  enrolledAtMs = NaN,
  /** B2: what the owner continued past (see ExcusedReading). */
  excused: ExcusedReading = {},
): ThreadVerdict {
  const to = addressOf(sentTo);
  const sent = excused.sentMissing ? undefined : messages.find((m) => m.isCorrelatedSend);
  if (!sent && !excused.sentMissing) throw new Error('the sent message was not found in the conversation');
  if (excused.sentMissing) { searchOnly = new Set(messages.map((m) => m.id)); repliesToOtherMessagesCount = true; }
  const sentMessageId = sent ? headerOf(sent, 'message-id').trim() : '';
  const sentAt = sent?.receivedAt ? Date.parse(sent.receivedAt) : excused.sentMissing ? enrolledAtMs : NaN;
  const sentSubject = sent ? baseSubject(sent.subject) : '';
  const own = ownAddress ? addressOf(ownAddress) : '';
  const bounces: NativeBounceKind[] = [];
  let proven = false; // some hard bounce rests on a status code (see classifyNativeBounceWithBasis)
  const why: string[] = [];
  let replied = false;
  const unknownBounceIds: string[] = [];
  const replyIds: string[] = [];

  for (const m of messages) {
    if (m.isCorrelatedSend || m.fromMailbox) continue;
    if (excused.skip?.has(m.id)) continue; // B2: a delivery notice the owner continued past
    // Written from the sending mailbox itself (a copy of our own mail, a forward, another alias of the owner): never the lead's reply.
    if (own && addressOf(m.from) === own) continue;
    // A message that cites our Message-ID answers our email, whatever its timestamp says (clocks differ); any other message must come after the send.
    const answersOurs = !!sentMessageId && headerOf(m, 'in-reply-to').includes(sentMessageId);
    const citesOurs = answersOurs || (!!sentMessageId && headerOf(m, 'references').includes(sentMessageId));
    const lowerBound = repliesToOtherMessagesCount && addressOf(m.from) === to && Number.isFinite(enrolledAtMs) ? Math.min(sentAt, enrolledAtMs) : sentAt; // a reply to an unrecorded first step may predate the first send we recorded
    if (!citesOurs && m.receivedAt && Date.parse(m.receivedAt) < lowerBound) continue;
    // Mail that was found only by searching for the lead's address (not in our conversation) does not count when it answers something else (it replies to, or
    // references, another message) or is bulk mail (a list header): a newsletter or a reply to another sequence from the same address is not this lead answering
    // this email. A fresh message with neither ("please stop emailing me") still counts.
    if (searchOnly.has(m.id) && !citesOurs && (((headerOf(m, 'in-reply-to') || headerOf(m, 'references')) && !repliesToOtherMessagesCount) || headerOf(m, 'list-id') || headerOf(m, 'list-unsubscribe'))) continue;
    // ...and it must be addressed to the sending mailbox (a promotion that BCC'd it is not a message to us).
    if (searchOnly.has(m.id) && !citesOurs && own) {
      const recipients = `${headerOf(m, 'to')} ${headerOf(m, 'cc')}`;
      const sentFrom = sent ? addressOf(sent.from) : ''; // a send-as address the account writes from
      if (!addressedToMailbox(recipients, own) && !(sentFrom.includes('@') && addressedToMailbox(recipients, sentFrom))) continue;
    }

    // A reply keeps our subject ("Re: Never miss a call when you're out of the office"), so our own words must not make a human reply look like an
    // automatic one: the classifier takes every copy of ours out, then counts only a mail program's exact prefix ("Automatic reply: ..."). A person's
    // subject ("Out of office until Monday - interested though", "Re: Quick q (on leave till Mon)") is a reply (AR, ENG-3401).
    // The shared classifier (dripInboundReplyClassifier.ts) decides, on machine evidence only. It ignores what is set on mail people send:
    // X-Auto-Response-Suppress (Outlook, helpdesks, CRMs) and Precedence: list or bulk (a Google Group or a Mailman list adds them to a person's reply).
    const fromLeadOrAnswer = addressOf(m.from) === to || answersOurs;
    const { cls } = classifyReply({ ...m, ourSubject: sentSubject });
    if (cls === 'bounce') {
      // A delivery RECEIPT (`Action: delivered`) is a delivery-status message too, and says the opposite of a failure.
      const report = cap(m.deliveryStatusText);
      if (/^action:\s*(?:delivered|relayed|expanded)\b/im.test(report) && !/^action:\s*(?:failed|delayed)\b/im.test(report)) continue;
      if (!report && (/^\s*(?:delivered|relayed):/i.test(m.subject) || /has been delivered to the following recipients/i.test(m.bodyText))) continue; // Exchange's own receipt has no status part
      const failed = failedRecipients(m);
      // A report that names no recipient (Outlook's carry no machine-readable one) is this lead's only if it mentions the address;
      // the owner may have forwarded the thread to someone else, and THAT copy bounced.
      const ours = failed.length > 0 ? failed.includes(to) : mentions(`${m.bodyText.split(ORIGINAL_MESSAGE)[0]}\n${cap(m.deliveryStatusText)}`, to);
      if (ours) { const c = classifyNativeBounceWithBasis(m, to, sentSubject); bounces.push(c.kind); if (c.kind === 'unknown') unknownBounceIds.push(m.id); if (c.kind === 'hard' && c.byCode && isAuthenticGmailNotice(m, [own, sent?.from ?? ''].filter(Boolean))) proven = true; why.push(`bounce:${m.id}`); }
      continue;
    }
    // An automatic reply (by a header or an out-of-office SUBJECT) or a receipt ("Read:" with no words of their own, a read report) is not the lead answering.
    // Out-of-office wording in the BODY alone does not drop a message from the lead or one that answers ours ("Interested, but I'm out of the office until
    // Jan 5, call me then"; "Remove me. Is this an auto-reply bot?"): the classifier calls it `human`. Stopping for a rare responder that has no header and no
    // such subject is safe; sending the next step to someone who answered is the bug this exists to prevent. A calendar accept or decline counts (D7).
    if (cls === 'auto_reply' || cls === 'receipt') continue;

    // 'unknown' (an image-only or bottom-posted reply has no readable new text) still counts: it is
    // not an auto-reply, and stopping is the safe reading. Someone else in the thread counts only
    // when their message answers ours, which covers a lead replying from a second address.
    if (fromLeadOrAnswer) {
      replied = true;
      replyIds.push(m.id);
      why.push(`reply:${m.id}:${cls}:${addressOf(m.from) === to ? 'from-lead' : 'cites-our-message'}`);
    }
  }

  const bounce = (['hard', 'unknown', 'policy', 'soft'] as const).find((k) => bounces.includes(k)) ?? null;
  return { replied, bounce, ...(proven && bounce === 'hard' ? { bounceProven: true as const } : {}), why, ...(unknownBounceIds.length ? { unknownBounceIds } : {}), ...(excused.sentMissing && replyIds.length ? { replyIds } : {}) };
}

/**
 * ENG-3401: mail from the lead that Gmail filed in Spam and that was found only by searching for the lead's address (the sent conversation of read 1 did not hold it). Searching used to
 * leave Spam out, so a reply in Spam was never seen and the sequence kept writing to someone who had answered; it now lists Spam too.
 *
 * Nothing that was read before changes: a message of the sent conversation (whatever its labels) and a search result outside Spam are returned in `rest` exactly as the search gave them.
 * A Spam message found only by the search has no behaviour before this, so it is held to proof: it counts as the lead's reply (`counted`, for the sequence's own exit on a reply and nothing
 * else) only when ALL hold, and is otherwise `ignored` (no exit, no write, nothing read of it again):
 *  - it answers the exact email this enrollment sent (the Message-ID of the correlated send of the sent conversation equals the one it answers: its In-Reply-To, or the last id of its
 *    References when it has no In-Reply-To; never a substring, never an older step's id);
 *  - the one plainly written From address is the lead's own address;
 *  - the receiving provider's own verdict ties the mail to the lead's domain (isSenderAuthenticated), since Spam is where forged mail lands;
 *  - the shared classifier does not drop it (not a bounce, an automatic reply or a receipt), the same reading evaluateSentThread gives a reply in the conversation.
 * It is never a stop, an opt-out or a bounce: those paths keep rejecting Spam (optOutReply.isPersonalMail) and are not given these messages.
 * Pure; ids only in the results (never an address or text).
 */
export function readSpamSearchResults(
  found: ThreadMessage[],
  thread: ThreadMessage[],
  sentTo: string,
  ownAddress?: string,
): { rest: ThreadMessage[]; counted: string[]; ignored: string[] } {
  const isSpam = (m: ThreadMessage) => !!m.labelIds?.includes('SPAM');
  const rest = found.filter((m) => !isSpam(m));
  const counted: string[] = [];
  const ignored: string[] = [];
  const spam = found.filter(isSpam);
  if (spam.length === 0) return { rest, counted, ignored };
  const sent = thread.find((m) => m.isCorrelatedSend);
  const sentId = sent ? headerOf(sent, 'message-id').trim().replace(/^<|>$/g, '') : '';
  const sentSubject = sent ? baseSubject(sent.subject) : '';
  const person = plainMailbox(sentTo);
  const own = ownAddress ? addressOf(ownAddress) : '';
  for (const m of spam) {
    let proven = false;
    try {
      proven = /^[^<>\s]{1,300}$/.test(sentId) && !!person
        && !m.fromMailbox
        && !(own && addressOf(m.from) === own)
        && answeredMessageId(m) === sentId
        && senderOf(m) === person
        && isSenderAuthenticated(m.authenticationResults, person)
        && !NOT_A_REPLY.has(classifyReply({ ...m, ourSubject: sentSubject }).cls);
    } catch { proven = false; } // a message that cannot be read is ignored, never a reason to hold the enrollment (it had no behaviour before)
    (proven ? counted : ignored).push(m.id);
  }
  return { rest, counted, ignored };
}

// ── Mailbox reads ──────────────────────────────────────────────────────────

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('mailbox read timed out')), NATIVE_MAIL_CHECK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The mailbox messages this enrollment sent, in the provider's own ids (recorded when each step went out). */
function mailboxSends(enrollment: SequenceEnrollment): SequenceEmailSend[] {
  if (enrollment.emailSends) return enrollment.emailSends.filter((s) => s.provider !== 'resend');
  if (!enrollment.lastEmailSentAt) return []; // nothing sent yet: nothing to read
  // Started before send ids were recorded. Its last email cannot be told from any other mail the owner sent that person in the same
  // minutes (a hand-written note would be read as its reply), and which step sent it is not stored either, so it is not guessed:
  // such an enrollment is left as it was before ENG-3401 (no mailbox check) and says so in the log, once per enrollment pass.
  console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId} predates send ids; mailbox replies are not checked for it`);
  return [];
}

/**
 * The reply in which the person this email was sent to asks to stop, with the same proofs the inbox pass needs (gmailOptOutSweep): it cites an email in the conversation that this mailbox sent to
 * them, their provider-verified address wrote it, and their own words are as a whole a request to stop. Null for anything less; Outlook mail carries no such proof.
 */
export function provenOptOutReply(messages: ThreadMessage[], sentTo: string, enrolledAtMs: number): { address: string; message: ThreadMessage } | null {
  const person = plainMailbox(sentTo);
  const message = person && provenReplies(messages, person, enrolledAtMs, () => true).find((m) => readOptOut(m.bodyText, m.from) === 'opt_out');
  return message ? { address: person, message } : null;
}

/** The replies the person wrote, with those proofs, to the emails sent to them that `which` accepts. `answeredOnly`: the reply must answer such an email itself, not only cite it further back. */
function provenReplies(messages: ThreadMessage[], person: string, enrolledAtMs: number, which: (sent: ThreadMessage) => boolean, answeredOnly = false): ThreadMessage[] {
  const sentToThem = new Set(messages
    .filter((m) => m.labelIds?.includes('SENT') && which(m) && [...(m.toHeaders ?? []), headerOf(m, 'cc'), headerOf(m, 'bcc')].some((h) => plainMailboxList(h).includes(person)))
    .map((m) => headerOf(m, 'message-id').trim().replace(/^<|>$/g, '')).filter(Boolean));
  return messages.filter((m) => senderOf(m) === person
    && !(Date.parse(m.receivedAt ?? '') < enrolledAtMs) // a request made before this enrollment was the earlier one's
    && isPersonalMail(m)
    && (answeredOnly ? sentToThem.has(answeredMessageId(m) ?? '') : citedMessageIds(m).some((id) => sentToThem.has(id)))
    && isSenderAuthenticated(m.authenticationResults, person));
}

/**
 * The person answered the very email this enrollment sent (its recorded id): they are kept out of automated outreach, whatever they wrote and whatever this sequence does on a reply
 * (setting `reply_stops_outreach_mode` = mark). Throws when that could not be recorded, so that nothing more is sent until it is.
 */
async function stopAfterReply(enrollment: SequenceEnrollment, send: SequenceEmailSend, messages: ThreadMessage[]): Promise<RuleOutcome | null> {
  const person = plainMailbox(send.to);
  const sent = messages.find((m) => m.id === send.messageId);
  if (!person || !sent) return null;
  const replies = provenReplies(messages, person, Date.parse(enrollment.enrolledAt), (m) => m.id === send.messageId, true).filter((m) => !isAbsenceNotice(m.subject, sent.subject));
  return stopForReplies(enrollment, person, replies, replyVia(enrollment, send));
}

/**
 * B2: the sent message's own conversation cannot be found and the owner continued past it (ExcusedReading.sentMissing). A reply from the lead found by
 * searching their address is then read as the reply to that email: the proofs of provenReplies, except citing our email (there is none left to cite): the
 * person wrote it, their provider verified their address, it is personal mail, it came after the enrollment began, and evaluateSentThread counted it (it is
 * addressed to our mailbox and is not bulk mail). An out-of-office notice is not one.
 */
function searchedReplies(messages: ThreadMessage[], person: string, enrolledAtMs: number, counted: readonly string[]): ThreadMessage[] {
  const ids = new Set(counted);
  return messages.filter((m) => ids.has(m.id)
    && senderOf(m) === person
    && !(Date.parse(m.receivedAt ?? '') < enrolledAtMs)
    && isPersonalMail(m)
    && isSenderAuthenticated(m.authenticationResults, person)
    && !isAbsenceNotice(m.subject, ''));
}

/** What the person's proven replies do (see stopAfterReply): kept out of automated outreach under `reply_stops_outreach_mode` = mark; a request to stop is an opt-out under `reply_opt_out_mode` = mark. */
async function stopForReplies(enrollment: SequenceEnrollment, person: string, replies: ThreadMessage[], via: ReplyVia): Promise<RuleOutcome | null> {
  const mode = replies.length > 0 ? await stopModeOf(enrollment) : 'off'; // CAN: in the scopes the stop is written for (the sequence owner's)
  if (mode === 'detect') console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: ${replies.length} reply(ies) would stop automated outreach to this person (detect only, nobody marked)`);
  if (mode !== 'mark') return null;
  const answers = replies.map((m) => readOutreachReply(m.bodyText, m.from));
  const stop = replies[answers.indexOf('stop')];
  if (stop && (await getReplyOptOutMode()) === 'mark') return optOutOrStop(enrollment, person, stop, via);
  let inForce: RuleOutcome['stop'] | undefined;
  for (const [i, m] of replies.entries()) {
    const kind = kindOfAnswer(answers[i]);
    const marked = await markOutreachStop(enrollment.userId, person, { receivedAt: m.receivedAt, kind, replyId: m.id, ...via }); // never throws: a failure of our database is `failed`, not an outage of the mailbox
    if (marked.failed) throw new StopNotRecordedError('a reply could not be recorded');
    if (marked.stopped) console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: a reply stops automated outreach to this person`);
    if (!marked.lifted && !marked.skipped) inForce = latestStop(inForce, { at: String(m.receivedAt ?? ''), kind, channel: via.channel });
  }
  return inForce ? { exit: 'engagement', stop: inForce } : null;
}

/** Of the replies that keep the person out, what the exit's cause records: the latest reply's time and the strongest kind. */
function latestStop(a: RuleOutcome['stop'] | undefined, b: NonNullable<RuleOutcome['stop']>): NonNullable<RuleOutcome['stop']> {
  if (!a) return b;
  const rank = { replied: 0, not_interested: 1, asked_to_stop: 2 } as const;
  return { at: (Date.parse(b.at) || 0) > (Date.parse(a.at) || 0) ? b.at : a.at, kind: rank[b.kind] > rank[a.kind] ? b.kind : a.kind, channel: a.channel };
}

/**
 * B1-S: the verdict the worker writes for an exit the reply rule decided. The cause `reply_rule` only when the sequence is not itself set to end on a reply (then
 * the exit is the customer's own setting, as before) and a stop was written; an unsubscribe never carries one.
 */
function ruleVerdict(outcome: RuleOutcome, exitOnReply: boolean): NativeMailVerdict {
  if (outcome.exit !== 'engagement' || !outcome.stop || exitOnReply) return { exit: outcome.exit };
  const stopAt = Number.isFinite(Date.parse(outcome.stop.at)) ? new Date(Date.parse(outcome.stop.at)).toISOString() : undefined;
  return { exit: 'engagement', cause: { cause: 'reply_rule', at: new Date().toISOString(), ...(stopAt ? { stopAt } : {}), stopKind: outcome.stop.kind, channel: outcome.stop.channel } };
}

/** Marks the person do-not-contact everywhere, trying up to three times. False when it did not succeed. */
async function markOptedOut(enrollment: SequenceEnrollment, address: string, message: ThreadMessage): Promise<boolean> {
  const note = `Asked to unsubscribe in a reply to a sequence email sent from a connected mailbox (sequence ${enrollment.sequenceId}, enrollment ${enrollment.enrollmentId})`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let failed = 1;
    try {
      const r = await suppressAddress({ userId: enrollment.userId, listId: enrollment.listId, leadId: enrollment.leadId }, address, { reason: 'opted-out', note, askedAt: message.receivedAt });
      failed = r.failed;
      console.log(`[dripNativeMailCheck] opt-out reply of ${enrollment.enrollmentId}: ${r.flagged} lead(s) marked do-not-contact${failed ? `, ${failed} step(s) failed (attempt ${attempt})` : ''}`);
    } catch (error) {
      console.error(`[dripNativeMailCheck] opt-out reply of ${enrollment.enrollmentId}: could not mark the lead do-not-contact (attempt ${attempt}):`, (error as Error).message);
    }
    if (failed === 0) return true;
    if (attempt < 3) await new Promise((r) => setTimeout(r, 150 * attempt));
  }
  return false;
}

/**
 * A request to stop: do-not-contact. When replies stop outreach (`reply_stops_outreach_mode` = mark) the person is also kept out of automated outreach, as `asked_to_stop`
 * (only a person brings them back): do-not-contact marks the list owner's rows only, while the stop row covers everyone in the organisation, as a plain reply's does.
 * In that mode the stop row is written FIRST: when it cannot be written this throws while the lead is still active, so the reply is read again on the next pass
 * (written the other way round, a do-not-contact that had succeeded made the next pass end the enrollment before it re-read the reply, and the stop row was never written).
 * When do-not-contact then cannot be written, the stop row alone keeps them out and the enrollment leaves as engagement. With the stop setting at anything else the
 * enrollment exits as before this setting: do-not-contact only, nothing else is written.
 */
async function optOutOrStop(enrollment: SequenceEnrollment, address: string, message: ThreadMessage, via: ReplyVia): Promise<RuleOutcome> {
  if ((await stopModeOf(enrollment)) !== 'mark') {
    await markOptedOut(enrollment, address, message);
    return { exit: 'unsubscribed' };
  }
  // B1-S: kept out as a request to stop (asked_to_stop), the strongest kind.
  const kept = await markOutreachStop(enrollment.userId, address, { receivedAt: message.receivedAt, kind: 'asked_to_stop', replyId: message.id, ...via });
  if (kept.failed) throw new StopNotRecordedError('a request to stop could not be recorded');
  if (await markOptedOut(enrollment, address, message)) return { exit: 'unsubscribed' };
  console.warn(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: do-not-contact could not be written; kept out of automated outreach instead`);
  return { exit: 'engagement', ...(!kept.lifted && !kept.skipped ? { stop: { at: String(message.receivedAt ?? ''), kind: 'asked_to_stop' as const, channel: via.channel } } : {}) };
}

/**
 * Returns the exit this enrollment has earned, or null when it is verified safe to continue.
 * A reply exits only if the sequence asks for it; a hard bounce always does. Policy and temporary
 * bounces never exit, because the address may be perfectly good. A reply that asks to unsubscribe (setting `reply_opt_out_mode` = mark) also exits, whatever the sequence
 * asks for, after the person was marked do-not-contact.
 */
export async function checkNativeMailbox(
  enrollment: SequenceEnrollment,
  sequence: DripSequence,
  /** Where the lead is reached now. An email that went to an address since corrected says nothing about the corrected one. */
  currentRecipient?: string,
): Promise<NativeMailVerdict | null> {
  const exitOnReply = !!sequence.exitConditions.onEmailEngagement?.includes('replied');
  let hardBounce = false;
  let provenHardBounce = false; // a status code names a missing recipient (see ThreadVerdict.bounceProven)
  // B1-M: the failure that decides the hold, of every read that failed (mailFailureClass: disconnected > busy > unknown > reply record > message), and its words.
  let failure: (DeferredFailure & { message: string }) | null = null;
  const noteFailure = (f: DeferredFailure, message: string) => { failure = morePressing(failure, { ...f, message }); };
  let stopNotRecorded: string | null = null; // ENG-3401: see StopNotRecordedError
  // ENG-3401: a proven reply in Gmail Spam was counted on some send (see the end of this function: it ends the enrollment only where nothing else was decided).
  let spamReplied = false;
  const newlyDown = new Map<string, MailFailure>();

  // B2: what the owner continued past (Continue on a held lead): a send whose conversation cannot be found, or single delivery notices that cannot be read.
  const excusedThreads = new Set<string>();
  const excusedNotices = new Map<string, Set<string>>();
  for (const x of Array.isArray(enrollment.excusedSends) ? enrollment.excusedSends : []) {
    if (!x || typeof x.sendKey !== 'string') continue;
    if (typeof x.noticeId === 'string' && x.noticeId) excusedNotices.set(x.sendKey, (excusedNotices.get(x.sendKey) ?? new Set()).add(x.noticeId));
    else if (x.noticeId === undefined) excusedThreads.add(x.sendKey);
  }

  try {
    const timedOut = new Map<string, MailFailure>(); // a hanging mailbox is not read again for this enrollment's other sends (each wait is 30 s)
    for (const [sendIndex, send] of mailboxSends(enrollment).entries()) {
      const sendKey = sendKeyOf(send);
      const threadExcused = excusedThreads.has(sendKey);
      // An email that went to an address since corrected still counts for a REPLY (the lead may have answered 'use my other address'); only its bounce says
      // nothing about the address the lead is reached at now.
      const superseded = !!currentRecipient && currentRecipient.includes('@') && addressOf(send.to) !== addressOf(currentRecipient);
      const account = accountOfSend(send);
      let searching = false; // B2 (M2): the failing call was the search for the lead's mail, not the read of this email's own conversation
      try {
        // B1-M row 6: one send record without its mailbox is about that message, not the account: the other sends are still read, and no sibling is skipped.
        if (!send.accountId) throw new Error('the sent email has no mailbox account');
        // A mailbox whose provider just failed or timed out is not read again by every other enrollment in this pass: one slow account would hold up every customer's drip.
        // The enrollment skipped is held for the same reason as the one whose read failed.
        const down = timedOut.get(downKey(enrollment, send)) ?? ((accountDownUntil.get(downKey(enrollment, send))?.until ?? 0) > Date.now() ? accountDownUntil.get(downKey(enrollment, send)) : undefined);
        if (down) {
          noteFailure({ cls: down.cls, ...(down.detail ? { detail: down.detail } : {}), account }, 'the mailbox provider failed a moment ago; not read again yet');
          continue;
        }
        await bootstrapEmailProviders();
        const provider = getEmailProvider(send.provider);
        if (!provider.getSentThread) throw new Error(`${send.provider} cannot read sent threads`);
        // enrollment.userId is the sequence owner; the account lookup is scoped to them.
        // B2: a conversation the owner continued past (it cannot be found) is not read; mail from the lead found by searching still counts (below).
        const thread = threadExcused ? [] : await withTimeout(provider.getSentThread(enrollment.userId, send.accountId, send));
        // A reply that changed the subject is a new conversation and not in that thread: also look for mail from the lead since the enrollment began.
        const known = new Set(thread.map((m) => m.id));
        searching = true;
        const found = provider.findInboundFrom
          ? (await withTimeout(provider.findInboundFrom(enrollment.userId, send.accountId, { from: addressOf(send.to), after: new Date(Date.parse(enrollment.enrolledAt) || 0) })))
              .filter((m) => !known.has(m.id))
          : [];
        // ENG-3401: a Spam message found only by the search is held to proof (readSpamSearchResults) and never enters the reading below; everything else is read exactly as before.
        const { rest: more, counted: spamCounted, ignored: spamIgnored } = readSpamSearchResults(found, thread, send.to, send.accountId.includes('@') ? send.accountId : undefined);
        if (spamCounted.length || spamIgnored.length) {
          console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: send #${sendIndex + 1}: spamRepliesCounted=${spamCounted.length}${spamCounted.length ? ` (${spamCounted.join(',')})` : ''} spamRepliesIgnored=${spamIgnored.length}${spamIgnored.length ? ` (${spamIgnored.join(',')})` : ''}`);
        }
        const messages = [...thread, ...more];
        searching = false;
        const verdict = evaluateSentThread(messages, send.to, send.accountId.includes('@') ? send.accountId : undefined, new Set(more.map((m) => m.id)), Date.parse(enrollment.enrolledAt) < NATIVE_SENDS_RECORDED_FROM_MS, Date.parse(enrollment.enrolledAt), {
          ...(excusedNotices.has(sendKey) ? { skip: excusedNotices.get(sendKey) } : {}), ...(threadExcused ? { sentMissing: true } : {}),
        });
        if (verdict.why.length) {
          console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: send #${sendIndex + 1} has ${messages.length} message(s); ${verdict.why.join(', ')}`);
        }

        if (verdict.replied && threadExcused) {
          // B2 (M1): the owner continued past this email because its conversation cannot be found, and the lead's reply turned up by searching their address.
          // It is handled as a proven reply to that email would be (the proofs, less citing our email: searchedReplies): a request to stop is an opt-out, and
          // under reply_stops_outreach_mode = mark the person is kept out of automated outreach.
          const person = plainMailbox(send.to);
          const replies = person ? searchedReplies(messages, person, Date.parse(enrollment.enrolledAt), verdict.replyIds ?? []) : [];
          const optOut = replies.find((m) => readOptOut(m.bodyText, m.from) === 'opt_out');
          const mode = optOut ? await getReplyOptOutMode() : 'off';
          if (optOut && person && mode === 'mark') return ruleVerdict(await optOutOrStop(enrollment, person, optOut, replyVia(enrollment, send)), exitOnReply);
          if (optOut && mode === 'detect') console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: a reply asks to unsubscribe (detect only, nobody marked)`);
          const stopped = person ? await stopForReplies(enrollment, person, replies, replyVia(enrollment, send)) : null;
          if (stopped) return ruleVerdict(stopped, exitOnReply);
          if (exitOnReply) return { exit: 'engagement' };
        } else if (verdict.replied) {
          const optOut = provenOptOutReply(messages, send.to, Date.parse(enrollment.enrolledAt));
          const mode = optOut ? await getReplyOptOutMode() : 'off';
          if (optOut && mode === 'mark') return ruleVerdict(await optOutOrStop(enrollment, optOut.address, optOut.message, replyVia(enrollment, send)), exitOnReply);
          if (optOut && mode === 'detect') console.log(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: a reply asks to unsubscribe (detect only, nobody marked)`);
          const stopped = await stopAfterReply(enrollment, send, messages);
          if (stopped) return ruleVerdict(stopped, exitOnReply);
          if (exitOnReply) return { exit: 'engagement' };
        }
        // ENG-3401: the lead's proven reply that Gmail filed in Spam ends a sequence that is set to end on a reply, and does nothing else (no stop, no opt-out, no write: those keep rejecting Spam).
        // It is only noted here and decided after every send was read: it may add an exit where main has none, and never replaces or pre-empts one main produces (a later send's reply that asks to stop,
        // a hard bounce, a read that must be held, a stop that could not be recorded).
        if (spamCounted.length && exitOnReply) spamReplied = true;
        if (superseded) continue;
        if (verdict.bounce === 'hard') { hardBounce = true; if (verdict.bounceProven) provenHardBounce = true; }
        else if (verdict.bounce === 'unknown') {
          noteFailure({ cls: 'message', detail: 'bounce_unclassified', account, send: { sendKey, noticeIds: (verdict.unknownBounceIds ?? []).slice(0, MAX_HELD_NOTICES) } }, 'a bounce could not be classified');
        }
        else if (verdict.bounce) {
          console.warn(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: ${verdict.bounce} bounce, address not treated as dead`);
        }
      } catch (error) {
        // ENG-3401: a stop that could not be written ends this check at once: no later thread may exit the enrollment (as engagement or a bounce) without it.
        if (error instanceof StopNotRecordedError) { stopNotRecorded = error.message; break; }
        const message = failureText(error);
        const read = classifyMailFailure(error, send.provider === 'outlook' ? 'outlook' : 'gmail');
        // B2 (M2): a message-level failure of the search (a message that vanished between Gmail's list and get) says nothing about this email's conversation,
        // which was read fine: it is a read failure we do not recognise (unknown), never "conversation missing", and it names no email to continue past.
        const cls: MailFailure = searching && read.cls === 'message' ? { cls: 'unknown' } : read;
        // A send with no mailbox account keeps its provider for the key (message|<provider>|-).
        noteFailure({
          ...cls, ...(account ? { account } : { provider: send.provider === 'outlook' ? 'outlook' as const : 'gmail' as const }),
          ...(!searching && cls.cls === 'message' && cls.detail === 'thread_missing' ? { send: { sendKey } } : {}), // B2: the email the owner may continue past
        }, message); // a later thread may still hold a definite answer
        // Marked after the loop: this enrollment still reads its other threads. Only a failure of the whole account (busy, disconnected) is remembered for siblings.
        if (isAccountWide(cls.cls) && send.accountId) { newlyDown.set(downKey(enrollment, send), cls); if (/timed out/i.test(message)) timedOut.set(downKey(enrollment, send), cls); }
        console.warn(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: could not read the thread of send #${sendIndex + 1} (${cls.cls}${cls.detail ? `/${cls.detail}` : ''}): ${message}`);
      }
    }
  } catch (error) {
    noteFailure(classifyMailFailure(error, 'gmail'), failureText(error));
  }

  for (const [key, cls] of newlyDown) accountDownUntil.set(key, { until: Date.now() + ACCOUNT_DOWN_MS, cls: cls.cls, ...(cls.detail ? { detail: cls.detail } : {}) });
  const decided = failure as (DeferredFailure & { message: string }) | null;
  if (stopNotRecorded) {
    stopWriteFailures++;
    console.error(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: a reply that stops automated outreach could not be recorded in the outreach store (the mailbox was read fine); nothing is sent, read again next pass (${stopWriteFailures} since start)`);
    // The hold shows the more pressing of this and any failed read before it (a disconnected mailbox outranks our own record); stopStore stays set either way.
    const top = morePressing<DeferredFailure & { message: string }>(decided, { cls: 'reply_record_unavailable', message: stopNotRecorded });
    throw new NativeMailCheckDeferredError(stopNotRecorded, false, true, top);
  }

  // `bounced_unproven`: the notice reads like a dead address only from its words. The enrollment still stops (nothing more is sent to it), but the lead is not written off.
  if (hardBounce) return { exit: provenHardBounce ? 'bounced' : 'bounced_unproven' };
  if (decided) throw new NativeMailCheckDeferredError(decided.message, isAccountWide(decided.cls), false, decided);
  // ENG-3401: nothing else decided this enrollment (every exit main takes returned above or in the loop, every hold threw), so a proven reply in Spam ends it as a reply in the inbox does.
  if (spamReplied) return { exit: 'engagement' };
  return null;
}
