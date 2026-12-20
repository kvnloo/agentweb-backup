/**
 * ENG-2539, ENG-3401 (AR): the one classifier that says whether an inbound message is a person's reply. Every path that reacts to a reply asks it:
 * the sequence's own exit on reply (dripNativeMailCheck.evaluateSentThread), the stop rule and the unsubscribe reader (optOutReply.isPersonalMail),
 * Resend inbound mail (routes/webhooks.ts, read by dripEngagementExit) and Lemlist replies (lemlistEvents).
 *
 * THE RULE: a message is dropped only on machine evidence. When unsure, it counts as a reply. Wrongly stopping a sequence is the safe failure (it is
 * visible and can be undone); sending the next step to a person who answered is the bug this exists to prevent.
 *
 * Machine evidence, in the order it is checked (first match wins):
 *  1. bounce: a delivery-status report, or a mail-daemon / postmaster / Exchange sender;
 *  2. a calendar answer (owner decision D7): `text/calendar; method=REPLY`, or a subject that opens with "Accepted:", "Declined:", "Tentative:" (and a
 *     few translations). It COUNTS as a reply, whatever automatic-reply header it also carries: a person pressed the button;
 *  3. receipt: a disposition report (read receipt), or a "Read:" / "Not read:" / "Delivered:" subject with no text of the person's own;
 *  4. automatic-reply headers: Auto-Submitted (any value but "no"), X-Autoreply, X-Autorespond, Precedence junk/auto_reply. A header wins over the
 *     text: an automatic reply with a line typed above it is still dropped. NOT evidence: Precedence: list (a Google Group adds it to a person's reply),
 *     Precedence: bulk (Mailman puts it on list posts) and X-Auto-Response-Suppress (Outlook, helpdesks and CRMs put it on mail a person sent).
 *  5. an out-of-office SUBJECT. A reply repeats our subject, whose words may read like an absence notice, so a caller that removed our words passes
 *     `subjectScope: 'own'` and the whole subject is read; otherwise only a mail program's exact prefix with its colon counts ("Automatic reply:",
 *     "Out of Office:", "Abwesenheitsnotiz:"), never a person's phrase such as "On vacation - but interested".
 * Out-of-office words in the BODY alone never drop a message ("Interested, but I'm out of the office until Jan 5"; "Is this an auto-reply bot?"): the
 * result is `human` with the signal `ooo_body`, for callers that log it. A body with no words of the person's own (empty, or only quoted history) is
 * `unknown`, which counts as a reply everywhere: an image-only or bottom-posted answer has no readable text.
 *
 * Pure and linear-time: no persistence, no network. Every input is capped before a pattern runs on it, and only strings are read from the headers.
 */

/** Bumped whenever a rule changes, and stored next to each verdict, so a verdict can be traced to the rules that made it. */
export const CLASSIFIER_VERSION = 'v2-2026-12';

export type ReplyClass = 'human' | 'auto_reply' | 'bounce' | 'receipt' | 'unknown';

/** The Lemlist reply event's class (lemlistEvents.ts). */
export type InboundReplyKind = 'human_reply' | 'auto_reply' | 'out_of_office' | 'bounce' | 'unknown';

export interface InboundMessage {
  /** Header names are matched case-insensitively. Only string values (or arrays of strings) are read. */
  headers?: Record<string, unknown> | null;
  from?: string | null;
  subject?: string | null;
  bodyText?: string | null;
}

export interface ReplyInput extends InboundMessage {
  /**
   * 'own': the caller removed our own subject's words, so every out-of-office pattern is read in the whole subject. 'unknown' (default): the subject
   * may repeat ours, so only a mail program's exact automatic-reply prefix with its colon, at its very start, counts (AUTO_REPLY_PREFIX).
   */
  subjectScope?: 'own' | 'unknown';
  /**
   * 'lemlist': Lemlist's own wording filter (`vendorAutoReply`, lemlistEvents.looksLikeLemlistAutoReply) decides instead of rules 3-5 and the body,
   * in Lemlist's own order (wording, then a daemon sender), so its behaviour is unchanged except for D7 (a calendar answer counts). Any other value,
   * or none: every rule above.
   */
  source?: 'lemlist';
  /** Lemlist only: its wording filter called the message an automatic reply. */
  vendorAutoReply?: boolean;
}

export interface ReplyClassification {
  cls: ReplyClass;
  /** Why, in the order found: stable names, safe to log and store. */
  signals: string[];
  classifierVersion: string;
}

// ── Caps ───────────────────────────────────────────────────────────────────

const MAX_HEADERS = 500;
const MAX_HEADER_VALUE = 8 * 1024;
const MAX_SUBJECT = 2000;
const MAX_FROM = 1000;
/** A longer body is read only this far (the person's own words come first). */
const MAX_BODY = 200 * 1024;
const MAX_BODY_LINES = 5000;

// ── Patterns ───────────────────────────────────────────────────────────────

const BOUNCE_SENDER = /(^|[<\s"])(mailer-daemon|postmaster|microsoftexchange[0-9a-f]{20,})@/i; // Exchange Online sends its NDRs from MicrosoftExchange<guid>@tenant

const AUTO_PRECEDENCE = /^(junk|auto_reply)$/i;

/**
 * Automatic-reply labels (machine phrases), read in a subject. In a body they only add the `ooo_body` signal; the stop rule reads a body label only
 * when it opens the text (BODY_MACHINE_LABEL). NO first-person absence sentence belongs here ("I'm out of the office"): a person writes that.
 */
export const MACHINE_OOO_PATTERNS: RegExp[] = [
  /\bautomatic reply\b/i,
  /\bauto[- ]?reply\b/i,
  /\bautoreply\b/i,
  /\bauto[- ]?response\b/i,
  /\bthis is an automated\b/i,
  /\babwesenheitsnotiz\b/i, // de
  /\bautomatische antwort\b/i, // de
  /\bréponse automatique\b/i, // fr
  /\brespuesta automática\b/i, // es
  /\brisposta automatica\b/i, // it
  /\bresposta automática\b/i, // pt
  /\bautomatisch antwoord\b/i, // nl
  /自动回复/, // zh
  /自動回覆/, // zh-TW
  /自動返信/, // ja
  /不在通知/, // ja
];

/**
 * First-person absence sentences. Evidence in a SUBJECT; in a body they are a person writing ("I'm out of the office until Jan 5, but yes") and never
 * drop a message. Kept apart from the machine labels so no body rule can pick them up by accident.
 */
const FIRST_PERSON_OOO_PATTERNS: RegExp[] = [
  /\bi am (currently )?out of (the )?office\b/i,
  /\bi'?m (currently )?out of (the )?office\b/i,
];

/** Automatic-reply labels plus the first-person sentences: every one of these is out-of-office evidence in a subject. */
const STRONG_OOO_PATTERNS: RegExp[] = [...MACHINE_OOO_PATTERNS, ...FIRST_PERSON_OOO_PATTERNS];

/**
 * Ambiguous absence phrases ("on vacation", "out of office"): a human reply can say "I was on vacation, yes let's talk", so these match the SUBJECT only.
 */
export const SUBJECT_ONLY_OOO_PATTERNS: RegExp[] = [
  /\bout of (the )?office\b/i,
  /\bon (annual )?(leave|vacation|holiday)\b/i,
  /\bnicht im büro\b/i, // de
  /\babsence du bureau\b/i, // fr
  /\bhors du bureau\b/i, // fr
  /\bfuera de la oficina\b/i, // es
  /\bfuori sede\b/i, // it
  /\bfora do escritório\b/i, // pt
  /\bafwezig\b/i, // nl
  /不在办公室|不在公司|外出中|休假中|休暇中/, // zh/ja workplace absence
];

/** All subject markers (back-compat export). */
export const OUT_OF_OFFICE_PATTERNS: RegExp[] = [...STRONG_OOO_PATTERNS, ...SUBJECT_ONLY_OOO_PATTERNS];

/**
 * The person's own text OPENS with a machine's label (the stop rule's body test, optOutReply.isAbsenceNotice): the first non-empty line starts with the
 * label and a separator ("Automatic reply: ...", "Auto-Reply -", "Abwesenheitsnotiz" alone on its line) or with "This is an automated reply/message".
 * "Not interested. Is this an auto-reply bot?", "Please stop these auto-response emails" and "Auto-reply bots are annoying" are a person writing.
 * opensWithMachineLabel adds two more guards: an opening line with a question mark, and a label followed by a person's answer (HUMAN_AFTER_LABEL).
 */
const BODY_MACHINE_LABEL = /^\s*(?:(?:automatic reply|auto[- ]?reply|autoreply|auto[- ]?response|abwesenheitsnotiz|automatische antwort|réponse automatique|respuesta automática|risposta automatica|resposta automática|automatisch antwoord|自动回复|自動回覆|自動返信|不在通知)\s*(?:[:：\-–—.!]|$)|this is an automated (?:reply|response|message|e-?mail|notification)\s*(?:[.:：!]|$))/i;

/**
 * What a person writes right after typing the label as a joke or a jab ("Auto-response: no thanks", "Autoreply.\nJust kidding", "Auto reply - nope, I
 * am a human"). A responder's text after its label is a statement about absence ("I am out of the office", "Thank you for your email"), so these
 * openings mean a person. Deliberately broad: when unsure, it is a reply.
 */
const HUMAN_AFTER_LABEL = /^(?:no\b(?!\s+longer)|nope|nah|not\s+interested|no\s+thanks|thanks?\b(?!\s+(?:you\s+)?for\s+(?:your|contacting|reaching|writing))|thank\s+you\b(?!\s+for\s+(?:your|contacting|reaching|writing))|yes\b|yeah|yep|yup|sure\b|ok\b|okay|lol|lmao|haha|hah?\b|just\s+kidding|kidding|jk\b|joking|stop\b|remove\b|unsubscribe|take\s+me\s+off|i\s*(?:am|'m|’m)\s+(?:a\s+|not\s+a\s+)?(?:real\s+)?(?:human|person|bot|robot)|not\s+a\s+(?:bot|robot)|wrong)/i;

/** A mail program's own automatic-reply prefix, with its colon, at the start of a subject (rule 5 when our subject is not known). */
const AUTO_REPLY_PREFIX = /^(?:automatic reply|auto[- ]?reply|autoreply|auto[- ]?response|out of (?:the )?office|abwesenheitsnotiz|automatische antwort|réponse automatique|respuesta automática|risposta automatica|resposta automática|automatisch antwoord|自动回复|自動回覆|自動返信)\s*[:：]/i;

/** Gateway tags a mail server may put in front of a subject: "[EXTERNAL] ", "(Spam) ". Bounded, so a hostile run of brackets stays linear. */
const LEADING_TAGS = /^\s*(?:(?:\[[^\][]{0,40}\]|\([^()]{0,40}\))\s*){0,10}/;

/** A calendar program's answer. A person pressed accept or decline: it is a reply (D7). Never behind "Re:", which a calendar does not add. */
const CALENDAR_SUBJECT = /^(?:accepted|declined|tentative|tentatively accepted|zugesagt|abgelehnt|accepté|refusé|aceptado|rechazado)\s*:/i;

/** The prefix a mail program puts on a receipt for our message. */
const RECEIPT_SUBJECT = /^(?:read|not read|delivered)\s*:/i;
/** The whole text of a plain-text receipt (Outlook and Exchange write these when they do not send a report). Anchored at the start of the text. */
const RECEIPT_TEXT = /^\s*your message\b[\s\S]{0,1500}?\bwas (?:read|deleted without being read) on\b|^\s*your message has been delivered to the following recipients?\b/i;


// ── Helpers ────────────────────────────────────────────────────────────────

const capped = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

function headerMap(headers: InboundMessage['headers']): Map<string, string> {
  const map = new Map<string, string>();
  if (!headers || typeof headers !== 'object') return map;
  let n = 0;
  for (const [k, v] of Object.entries(headers)) {
    if (++n > MAX_HEADERS) break;
    const values = (Array.isArray(v) ? v.slice(0, 20) : [v]).filter((x): x is string => typeof x === 'string');
    if (values.length === 0) continue;
    const key = k.trim().toLowerCase();
    const value = values.join(', ').slice(0, MAX_HEADER_VALUE).trim();
    // The same header under two spellings ("Auto-Submitted" and "auto-submitted"): both values are read.
    const before = map.get(key);
    map.set(key, before === undefined ? value : `${before}, ${value}`.slice(0, MAX_HEADER_VALUE));
  }
  return map;
}

/** Strip quoted history ("> ..." lines and everything after an "On ... wrote:" marker). */
export function stripQuotedText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^on .+wrote:$/i.test(t) || /^-{2,}\s*original message\s*-{2,}$/i.test(t) || /^from:\s/i.test(t) && kept.length > 0) {
      break;
    }
    if (t.startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/** The person's own words: the first part of the body, its quoted history left out. */
export function ownText(bodyText: unknown): string {
  return stripQuotedText(capped(bodyText, MAX_BODY).split('\n').slice(0, MAX_BODY_LINES).join('\n'));
}

const withoutTags = (subject: string): string => subject.replace(LEADING_TAGS, '');

function bounceSignals(h: Map<string, string>, from: string): string[] {
  const signals: string[] = [];
  const contentType = h.get('content-type') ?? '';
  if (/multipart\/report/i.test(contentType) && /report-type\s*=\s*"?delivery-status/i.test(contentType)) signals.push('content_type_delivery_status');
  if (BOUNCE_SENDER.test(from) || /^(mailer-daemon|postmaster)$/i.test(from.trim())) signals.push('daemon_sender');
  return signals;
}

/** A calendar program's answer to an invitation (D7): it counts as a reply. Exported for the stop rule, which reads the subject only for this. */
export function calendarReplySignals(msg: Pick<InboundMessage, 'headers' | 'subject' | 'bodyText'>): string[] {
  const h = headerMap(msg.headers);
  const signals: string[] = [];
  const contentType = h.get('content-type') ?? '';
  if (/text\/calendar/i.test(contentType) && /method\s*=\s*"?reply\b/i.test(contentType)) signals.push('calendar_method_reply');
  const body = capped(msg.bodyText, 20 * 1024);
  if (/^BEGIN:VCALENDAR\s*$/m.test(body) && /^METHOD:REPLY\s*$/m.test(body)) signals.push('calendar_method_reply_body');
  if (CALENDAR_SUBJECT.test(withoutTags(capped(msg.subject, MAX_SUBJECT)))) signals.push('calendar_subject');
  return signals;
}

/**
 * Auto-Submitted says "automatic" unless its value is `no` (RFC 3834). Several headers, or two spellings, arrive joined by commas; a value may carry a
 * (comment) or `; parameters`. Only a value whose first word is something other than "no" is evidence.
 */
function autoSubmitted(value: string | undefined): boolean {
  if (value === undefined) return false;
  // Comments first (they may hold commas, and nest): innermost out, a bounded number of passes, then any stray bracket or quote is dropped.
  let v = value;
  for (let i = 0; i < 20; i++) {
    const next = v.replace(/\([^()]*\)/g, ' ');
    if (next === v) break;
    v = next;
  }
  v = v.replace(/[()"'`]/g, ' ');
  return v.split(',').some((part) => {
    const word = part.split(';')[0].trim().split(/\s+/)[0] ?? '';
    return word !== '' && word.toLowerCase() !== 'no';
  });
}

function autoHeaderSignals(h: Map<string, string>): string[] {
  const signals: string[] = [];
  if (autoSubmitted(h.get('auto-submitted'))) signals.push('auto_submitted');
  if (h.has('x-autoreply') || h.has('x-autorespond')) signals.push('x_autoreply');
  const precedence = h.get('precedence');
  if (precedence && AUTO_PRECEDENCE.test(precedence)) signals.push('precedence');
  return signals;
}

/** An out-of-office subject. `own`: the subject holds only the sender's words; otherwise only a mail program's exact prefix counts. */
function oooSubject(subject: string, scope: 'own' | 'unknown'): boolean {
  if (!subject) return false;
  if (scope === 'own') return OUT_OF_OFFICE_PATTERNS.some((p) => p.test(subject));
  return AUTO_REPLY_PREFIX.test(withoutTags(subject));
}

/** The person's own text opens with a machine's label ("Automatic reply", "This is an automated message"). Used by the stop rule. */
export function opensWithMachineLabel(bodyText: unknown): boolean {
  const own = ownText(bodyText);
  const start = own.search(/\S/);
  if (start < 0) return false;
  const end = own.indexOf('\n', start);
  const line = own.slice(start, end < 0 ? start + 500 : Math.min(end, start + 500));
  // A responder's opening line states; it never asks. "This is an automated email, right? Remove me." is a person.
  if (/[?？¿]/.test(line)) return false;
  const m = BODY_MACHINE_LABEL.exec(line);
  if (!m) return false;
  const after = own.slice(start + m[0].length, start + m[0].length + 300).replace(/^[\s:：\-–—.!,]+/, '');
  return !HUMAN_AFTER_LABEL.test(after);
}

const verdict = (cls: ReplyClass, signals: string[]): ReplyClassification => ({ cls, signals, classifierVersion: CLASSIFIER_VERSION });

// ── The classifier ─────────────────────────────────────────────────────────

export function classifyReply(msg: ReplyInput): ReplyClassification {
  const h = headerMap(msg.headers);
  const from = capped(msg.from, MAX_FROM);
  const subject = capped(msg.subject, MAX_SUBJECT);

  if (msg.source === 'lemlist') {
    // Lemlist's own wording filter decides, in its own order (wording, then a daemon sender), so its behaviour is unchanged (lemlistEvents.ts explains
    // why it is not the shared rules). The one exception is D7: a calendar answer is never dropped for its wording.
    const calendar = calendarReplySignals(msg);
    if (msg.vendorAutoReply && calendar.length === 0) return verdict('auto_reply', ['lemlist_wording']);
    const bounce = bounceSignals(new Map(), from);
    if (bounce.length) return verdict('bounce', bounce);
    return verdict('human', calendar.length ? calendar : ['lemlist_passed']);
  }

  // 1. Bounce.
  const bounce = bounceSignals(h, from);
  if (bounce.length) return verdict('bounce', bounce);

  // 2. A calendar answer counts, before any rule that could drop it (D7).
  const calendar = calendarReplySignals(msg);
  if (calendar.length) return verdict('human', calendar);

  const own = ownText(msg.bodyText);

  // 3. Receipts.
  const contentType = h.get('content-type') ?? '';
  if (/multipart\/report/i.test(contentType) && /report-type\s*=\s*"?disposition-notification/i.test(contentType)) return verdict('receipt', ['read_receipt']);
  if (RECEIPT_SUBJECT.test(withoutTags(subject)) && (own === '' || RECEIPT_TEXT.test(own))) return verdict('receipt', ['receipt_subject']);

  // 4. Automatic-reply headers. A header beats the text, so a line typed above an automatic reply does not make it a person's.
  const auto = autoHeaderSignals(h);
  if (auto.length) return verdict('auto_reply', auto);

  // 5. Out-of-office subject.
  if (oooSubject(subject, msg.subjectScope ?? 'unknown')) return verdict('auto_reply', ['ooo_subject']);

  // The body decides only between a reply with words and one without: both count.
  if (own === '') return verdict('unknown', [capped(msg.bodyText, MAX_BODY).trim() === '' ? 'empty_body' : 'quoted_only']);
  const signals = ['human_body'];
  if (MACHINE_OOO_PATTERNS.some((p) => p.test(own)) || FIRST_PERSON_OOO_PATTERNS.some((p) => p.test(own))) signals.push('ooo_body');
  return verdict('human', signals);
}

/** The classes that are not a person's reply: every path drops these and counts everything else. */
export const NOT_A_REPLY: ReadonlySet<ReplyClass> = new Set<ReplyClass>(['bounce', 'auto_reply', 'receipt']);
