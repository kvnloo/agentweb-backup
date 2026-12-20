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
 *  5. an automatic-reply SUBJECT: only a mail program's exact prefix with its colon at the start ("Automatic reply:", "Out of Office:",
 *     "Abwesenheitsnotiz:"), read after every copy of our own subject (`ourSubject`, when the caller knows it) is taken out, so our words never count.
 *     Never a person's phrase: "On vacation - but interested", "Out of office until Monday - interested though", "Re: Quick q (on leave till Mon)".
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
  /** Our own email's subject, when the caller knows it: every copy is taken out of the reply's subject before rule 5 reads it (autoReplySubject). */
  ourSubject?: string | null;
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
 * Automatic-reply labels (machine phrases), read in a subject. In a body they only add the `ooo_body` signal and never drop a message, on any path
 * (the stop rule included). NO first-person absence sentence belongs here ("I'm out of the office"): a person writes that.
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
 * First-person absence sentences. Only the `ooo_body` signal: a person writes them ("I'm out of the office until Jan 5, but yes"), in a body or a
 * subject, and they never drop a message.
 */
const FIRST_PERSON_OOO_PATTERNS: RegExp[] = [
  /\bi am (currently )?out of (the )?office\b/i,
  /\bi'?m (currently )?out of (the )?office\b/i,
];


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

/**
 * The labels of the header block Outlook writes under its divider (sender, time, recipients, subject), in the languages it writes it in: "From:", French "De :",
 * German "Von:", Russian "От:" / "Отправлено:", Turkish "Kimden:", Japanese "差出人:", Chinese "发件人:" / "寄件者:". Letters only, so the list joins into one pattern;
 * no one-letter label ("A:" is also an answer). The colon may be the full-width one ("：") that CJK Outlook writes.
 */
const QUOTE_HEADER_LABELS = [
  'from', 'sent', 'to', 'cc', 'subject', 'date',
  'de', 'envoyé', 'objet', 'enviado', 'para', 'asunto', 'assunto', 'fecha',
  'von', 'gesendet', 'an', 'betreff', 'datum',
  'da', 'inviato', 'oggetto',
  'van', 'verzonden', 'aan', 'onderwerp',
  'från', 'skickat', 'till', 'ämne',
  'fra', 'sendt', 'til', 'emne',
  'od', 'wysłano', 'do', 'temat',
  'от', 'отправлено', 'кому', 'тема', 'дата',
  'kimden', 'gönderildi', 'kime', 'konu',
  '差出人', '送信日時', '宛先', '件名',
  '发件人', '发送时间', '收件人', '主题', '寄件者', '傳送時間', '收件者', '主旨',
];
/**
 * A line of that header block: a label with its colon, and whatever follows, or nothing (an HTML table puts the label in a cell of its own, so the text
 * line is the bare "From:" with the value on the next line, or "From:Manan" with the cells run together). A conversion from HTML may bold the label
 * ("*From:* x", "**From**: x"); the markers are bounded, so the pattern stays linear. Group 1 is the label.
 */
const QUOTE_HEADER_LINE = new RegExp(`^\\*{0,2}(${QUOTE_HEADER_LABELS.join('|')})\\*{0,2}\\s*[:：]`, 'i');
const headerLabelOf = (line: string): string | null => QUOTE_HEADER_LINE.exec(line)?.[1].toLowerCase() ?? null;
/** The labels a header block starts with: the sender (From, De, Von, От ...) or the time (Sent, Date ...). A block that starts with To: or Subject: is not read as one. */
const FIRST_HEADER_LABELS = new Set([
  'from', 'de', 'von', 'da', 'van', 'från', 'fra', 'od', 'от',
  'sent', 'date', 'envoyé', 'enviado', 'fecha', 'gesendet', 'datum', 'inviato', 'verzonden', 'skickat', 'sendt', 'wysłano', 'отправлено', 'дата',
  'kimden', 'gönderildi', '差出人', '送信日時', '发件人', '发送时间', '寄件者', '傳送時間',
]);
/** A rule line an HTML mail's <hr> may leave behind, or Outlook's divider: nothing the person wrote. */
const RULE_LINE = /^[-_=*~─━—]{3,}$/;
/** How far under a divider a header line is looked for: the next few non-empty lines, inside a fixed window so a hostile body stays linear. */
const HEADER_LOOKAHEAD_NON_EMPTY = 6;
const HEADER_LOOKAHEAD_LINES = 20;

/**
 * Is `lines[i]` Outlook's reply divider (a line of ten or more underscores, "________________________________") with a quoted header block under it?
 * A row of underscores a person typed as a separator has no header after it. A converter that joins the lines of an HTML mail may leave the divider and
 * the first header label on one line ("____ From: Manan ..."): that counts too.
 */
function startsOutlookQuote(lines: string[], i: number): boolean {
  const t = lines[i].trim();
  const run = /^_{10,}/.exec(t);
  if (!run) return false;
  const rest = t.slice(run[0].length).trim();
  if (rest !== '') return headerLabelOf(rest) !== null;
  let seen = 0;
  for (let j = i + 1; j < lines.length && j <= i + HEADER_LOOKAHEAD_LINES; j++) {
    const next = lines[j].trim();
    if (next === '') continue;
    if (headerLabelOf(next) !== null) return true;
    if (++seen >= HEADER_LOOKAHEAD_NON_EMPTY) break;
  }
  return false;
}

/**
 * Does the header block of an earlier message start at `lines[i]`? An HTML-only Outlook reply has an <hr> where the plain-text one has the underscore divider,
 * so after the conversion the quote starts straight with its header block ("From: ..." / "Sent: ..." / "To: ..." / "Subject: ...", or each label alone on its
 * line with the value under it). Read as a block only when the first label is the sender or the time and a second, different label follows within the first 6
 * non-empty lines: a person who writes "From: me, interested!" is not quoting anything.
 */
function startsHeaderBlock(lines: string[], i: number): boolean {
  const first = headerLabelOf(lines[i].trim());
  if (first === null || !FIRST_HEADER_LABELS.has(first)) return false;
  const labels = new Set([first]);
  let seen = 1;
  for (let j = i + 1; j < lines.length && j <= i + HEADER_LOOKAHEAD_LINES && seen < HEADER_LOOKAHEAD_NON_EMPTY; j++) {
    const t = lines[j].trim();
    if (t === '') continue;
    seen++;
    const label = headerLabelOf(t);
    if (label !== null) labels.add(label);
    if (labels.size >= 2) return true;
  }
  return false;
}

/**
 * Strip quoted history ("> ..." lines and everything after an "On ... wrote:" marker). With `outlookDivider`, also everything from an Outlook divider with a
 * header block under it, or from a header block that is itself the start of the quote (startsHeaderBlock). Only the drip classifier asks for that (ownText);
 * Lemlist's reader (lemlistEvents) calls stripQuotedText, which never does, so its results are exactly what they were: there, an answer typed inside or
 * below Outlook's quote has no ">" lines to tell it from our mail.
 */
function stripQuoted(body: string, outlookDivider: boolean): string {
  const text = body.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  // A plain-text receipt lays its own header block out in the middle of the sentence ("Your message / Sent: ... / To: ... / was read on ..."): that block is
  // part of the receipt, not an earlier message, so it is not cut as quoted history. Only a text that is a receipt as a whole (RECEIPT_TEXT) gets this.
  const receipt = outlookDivider && RECEIPT_TEXT.test(text);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (/^on .+wrote:$/i.test(t) || /^-{2,}\s*original message\s*-{2,}$/i.test(t) || /^from:\s/i.test(t) && kept.length > 0 || (outlookDivider && (startsOutlookQuote(lines, i) || (!receipt && startsHeaderBlock(lines, i))))) {
      break;
    }
    if (t.startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/** Strip quoted history ("> ..." lines and everything after an "On ... wrote:" marker). Unchanged for its other callers (lemlistEvents). */
export function stripQuotedText(body: string): string {
  return stripQuoted(body, false);
}

/** The person's own words: the first part of the body, its quoted history left out. A text of nothing but divider or rule lines is no words at all. */
export function ownText(bodyText: unknown): string {
  const text = stripQuoted(capped(bodyText, MAX_BODY).split('\n').slice(0, MAX_BODY_LINES).join('\n'), true);
  return text.split('\n').every((line) => line.trim() === '' || RULE_LINE.test(line.trim())) ? '' : text;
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

/**
 * A mail program's exact automatic-reply prefix with its colon at the start of the subject ("Automatic reply: ...", "Abwesenheitsnotiz: ..."), after
 * leading [tags]. With `ourSubject`, every copy of our own subject is taken out first, so a subject of ours that holds such words is never read as
 * one. Used by rule 5 and by the stop rule (optOutReply.isPersonalMail, isAbsenceNotice). Never reads the body.
 */
export function autoReplySubject(subject: unknown, ourSubject?: unknown): boolean {
  let theirs = capped(subject, MAX_SUBJECT);
  const ours = capped(ourSubject, MAX_SUBJECT).trim().toLowerCase();
  if (ours) theirs = theirs.toLowerCase().split(ours).join(' ');
  return AUTO_REPLY_PREFIX.test(withoutTags(theirs));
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
  if (subject && autoReplySubject(subject, msg.ourSubject)) return verdict('auto_reply', ['ooo_subject']);

  // The body decides only between a reply with words and one without: both count.
  if (own === '') return verdict('unknown', [capped(msg.bodyText, MAX_BODY).trim() === '' ? 'empty_body' : 'quoted_only']);
  const signals = ['human_body'];
  if (MACHINE_OOO_PATTERNS.some((p) => p.test(own)) || FIRST_PERSON_OOO_PATTERNS.some((p) => p.test(own))) signals.push('ooo_body');
  return verdict('human', signals);
}

/** The classes that are not a person's reply: every path drops these and counts everything else. */
export const NOT_A_REPLY: ReadonlySet<ReplyClass> = new Set<ReplyClass>(['bounce', 'auto_reply', 'receipt']);
