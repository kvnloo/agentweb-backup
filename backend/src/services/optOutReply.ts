/**
 * ENG-3401: is this inbound mail a person's own, provable request to stop emailing them?
 *
 * Every field of the mail is written by a stranger, so each question is answered by a closed list and "not sure" is never "yes":
 *  - `senderOf` / `isSenderAuthenticated`: who wrote it, according to the receiving provider (Google), not according to the mail;
 *  - `isPersonalMail`: not Spam, Trash, an automatic reply, a bounce or list mail;
 *  - `readOptOut`: the person's own words are, as a whole, a request to stop;
 *  - `readOutreachReply`: the same for an answer to our own outreach, where a bare "stop" and "not interested" have one meaning.
 * Whether it answers an email we sent to them is the caller's question (gmailOptOutSweep, dripNativeMailCheck).
 * Pure and linear-time; every input is capped before a pattern runs on it.
 */
import { calendarReplySignals, classifyReply, opensWithMachineLabel, OUT_OF_OFFICE_PATTERNS } from './dripInboundReplyClassifier';
import type { ThreadMessage } from './emailProviderService';
import { plainMailbox } from './strictAddress';

// ── Who wrote it ───────────────────────────────────────────────────────────

/** The one plainly written From address of a mail with exactly one From header; null otherwise (also when the provider does not say how many there were). */
export function senderOf(m: Pick<ThreadMessage, 'fromHeaders'>): string | null {
  return m.fromHeaders?.length === 1 ? plainMailbox(m.fromHeaders[0]) : null;
}

/** The text without its (comments), which may nest; null when they are not balanced. One pass. */
function withoutComments(text: string): string | null {
  let out = '';
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')') { if (--depth < 0) return null; } else if (depth === 0) out += ch;
  }
  return depth === 0 ? out : null;
}

const MAX_AUTH_HEADER = 8 * 1024;
const AUTH_METHODS = new Set(['dkim', 'spf', 'dmarc', 'arc', 'dara', 'auth', 'iprev', 'bimi', 'compauth']);
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

interface AuthEntry { method: string; result: string; props: Map<string, string> }

/**
 * The results Google's own server wrote, or null when the header is not exactly the shape it writes. Parts of it repeat what the sender chose (the envelope address, the DKIM identity), so a
 * quote, a backslash, an unbalanced comment, an unknown method, a token that is not `name=value` or a repeated property refuses the whole header.
 */
function readGoogleResults(header: string | undefined): AuthEntry[] | null {
  const given = String(header ?? '');
  if (!given || given.length > MAX_AUTH_HEADER) return null;
  // The one value that may stand in quotes: the first characters of the signature, which are base64 and can hold a "/" or "=" (RFC 8601 wants those quoted). Nothing in it can end an entry or a comment.
  const raw = given.replace(/(\sheader\.b=)"([a-z0-9+/=]{1,64})"/gi, '$1$2');
  if (/["\\]|[^\x20-\x7E\t\r\n]/.test(raw)) return null;
  const text = withoutComments(raw);
  if (text === null) return null;
  const [server, ...parts] = text.toLowerCase().split(';').map((p) => p.trim());
  if (server !== 'mx.google.com') return null;
  if (parts[parts.length - 1] === '') parts.pop();
  const entries: AuthEntry[] = [];
  for (const part of parts) {
    const [head, ...rest] = part.split(/[ \t\r\n]+/);
    const m = /^([a-z]+)=([a-z]+)$/.exec(head);
    if (!m || !AUTH_METHODS.has(m[1])) return null;
    const props = new Map<string, string>();
    for (const token of rest) {
      const eq = token.indexOf('=');
      const name = token.slice(0, Math.max(eq, 0));
      if (!/^[a-z]+(?:\.[a-z-]+)?$/.test(name) || props.has(name)) return null;
      props.set(name, token.slice(eq + 1));
    }
    entries.push({ method: m[1], result: m[2], props });
  }
  return entries.length ? entries : null;
}

/**
 * Does the receiving server's own verdict tie the mail to the domain of `address`?
 * A DMARC result decides alone: it must be a pass for exactly that domain, be the only one, and stand where Google writes it (after the results that repeat sender-chosen text; only Google's `dara`
 * result for the same domain may follow). With no DMARC result (the domain publishes no policy; about half of small practices) one of the two proofs DMARC itself rests on must hold:
 *  - the mail's one and only DKIM result is a pass signed by that domain or a parent of it, and it stands before every other result: Google writes DKIM first, so one that comes after the ARC or SPF
 *    result can only be text the sender chose; or
 *  - the one and only SPF result is a pass whose envelope address is at exactly that domain, it is the last result (Google writes it after the DKIM results, which repeat sender-chosen text), and
 *    no DKIM result is anything but a pass. Microsoft 365 and Google Workspace sign with their own domain until the customer sets up DKIM, so for their mail this is the only proof there is.
 */
export function isSenderAuthenticated(authenticationResults: string | undefined, address: string): boolean {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  if (!DOMAIN.test(domain)) return false;
  const entries = readGoogleResults(authenticationResults);
  if (!entries) return false;
  const signer = (e: AuthEntry) => { const i = e.props.get('header.i') ?? ''; return i.slice(i.lastIndexOf('@') + 1); };
  const last = entries[entries.length - 1];
  if (last.method === 'dara') {
    if (signer(last) !== domain) return false;
    entries.pop();
  }
  const dmarc = entries.filter((e) => e.method === 'dmarc');
  if (dmarc.length > 0) {
    return dmarc.length === 1 && entries[entries.length - 1] === dmarc[0] && dmarc[0].result === 'pass' && dmarc[0].props.size === 1 && dmarc[0].props.get('header.from') === domain;
  }
  const dkim = entries.filter((e) => e.method === 'dkim');
  if (dkim.some((e) => e.result !== 'pass') || entries.slice(0, dkim.length).some((e) => e.method !== 'dkim')) return false;
  const d = dkim.length === 1 ? signer(dkim[0]) : '';
  if (DOMAIN.test(d) && (d === domain || domain.endsWith(`.${d}`))) return true;
  const spf = entries.filter((e) => e.method === 'spf');
  if (spf.length !== 1 || entries[entries.length - 1] !== spf[0] || spf[0].result !== 'pass' || spf[0].props.size !== 1) return false;
  const envelope = /^[a-z0-9.!#$%&'*+/=?^_{|}~-]{1,128}@([a-z0-9.-]{1,253})$/.exec(spf[0].props.get('smtp.mailfrom') ?? '');
  return envelope?.[1] === domain;
}

/** Written by a person to this mailbox: not in Spam or Trash, not sent by the mailbox itself, not an automatic reply, a bounce, a receipt or list mail. */
export function isPersonalMail(m: Pick<ThreadMessage, 'labelIds' | 'fromMailbox' | 'headers' | 'from' | 'subject'>): boolean {
  if (!m.labelIds || m.fromMailbox || m.labelIds.some((l) => l === 'SPAM' || l === 'TRASH' || l === 'SENT' || l === 'DRAFT')) return false;
  const value = (name: string) => [m.headers[name] ?? ''].flat().join(' ').trim();
  if (['list-id', 'list-unsubscribe', 'list-post'].some(value) || /^list$/i.test(value('precedence'))) return false;
  // The shared classifier on the headers only (X-Auto-Response-Suppress and Precedence: bulk are not evidence there: people's mail carries them). The subject
  // is left out: it repeats ours, whose words may read like an absence notice; isAbsenceNotice reads it with ours taken out.
  const { cls } = classifyReply({ headers: m.headers, from: m.from, subject: '', bodyText: '' });
  if (cls === 'bounce') return false;
  // A calendar program's answer is a person's (owner decision D7): no automatic-reply rule below may drop it. Its subject is read only for this.
  if (calendarReplySignals({ headers: m.headers, subject: m.subject }).length > 0) return true;
  if (/^\s*(?:(?:re|aw|fwd?)\s*:\s*)?(?:auto(?:matic|mated)?[ -]?(?:reply|response)|autoreply|out of (?:the )?office)\b/i.test(m.subject.slice(0, 300))) return false;
  return cls === 'unknown' || cls === 'human';
}

/** An absence notice that only its subject gives away (no header says so). Our own subject, which a reply repeats, is taken out first: its words may read like one. */
export function isAbsenceSubject(subject: string, ourSubject: string): boolean {
  const ours = ourSubject.trim().toLowerCase().slice(0, 1000);
  const theirs = subject.toLowerCase().slice(0, 2000);
  return OUT_OF_OFFICE_PATTERNS.some((p) => p.test(ours ? theirs.split(ours).join(' ') : theirs));
}

/**
 * An absence notice that no header gives away: by its subject (isAbsenceSubject), or by its own text (the quoted history left out), which some mail programs send
 * under a plain "Re:" subject. In the text only a machine's label that OPENS it counts ("Automatic reply: ...", "This is an automated message"), never a person's
 * sentence or a mention of the words: "I'm out of the office until Jan 5, but yes, interested" and "Not interested. Is this an auto-reply bot?" are replies (AR,
 * ENG-3401). A calendar answer is never one (owner decision D7), whatever its subject says.
 */
export function isAbsenceNotice(subject: string, ourSubject: string, bodyText: string): boolean {
  if (calendarReplySignals({ subject }).length > 0) return false;
  if (isAbsenceSubject(subject, ourSubject)) return true;
  return opensWithMachineLabel(String(bodyText ?? '').slice(0, MAX_BODY).split('\n').slice(0, MAX_LINES).join('\n'));
}

// ── What they wrote ────────────────────────────────────────────────────────

/** A longer mail is not read: its end, which could change the meaning of its start, would be out of sight. */
const MAX_BODY = 200 * 1024;
const MAX_LINES = 5000;
/** The person's own lines with their signature and notice, which often run to fifty or more; what is left after those are removed is capped by MAX_WORDS_TEXT. */
const MAX_OWN_LINES = 250;
/** A request to stop is short. */
const MAX_WORDS_TEXT = 400;

const WROTE = /(?:wrote|writes|schrieb|a écrit|escribió|ha scritto|escreveu|schreef)\s*:$/i;
const ATTRIBUTION_START = /^(?:on|am|le|el|il|em|op)\s/i;
const FORWARD_MARK = /^(?:-{2,}\s*(?:original message|forwarded message|ursprüngliche nachricht|message d'origine|mensaje original)\s*-{2,}|begin forwarded message:)$/i;
const HEADER_LINE = /^\*?(?:from|sent|to|cc|subject|date|von|gesendet|an|betreff|datum|de|envoyé|à|objet|enviado|para|asunto|fecha)\s?:\*?\s?/i;
const HEADER_FROM = /^\*?(?:from|von|de)\s?:\*?\s?\S/i;

/** Where an attribution ("On <date> <name> wrote:", often wrapped over up to three lines) that starts at line i ends; -1 when there is none. */
function attributionEnd(lines: string[], i: number): number {
  if (!ATTRIBUTION_START.test(lines[i])) return -1;
  let joined = '';
  for (let j = i; j < Math.min(i + 4, lines.length); j++) {
    if (!lines[j] || lines[j].length > 300) return -1;
    joined += ` ${lines[j]}`;
    if (WROTE.test(lines[j])) return /[\d@]/.test(joined) ? j : -1;
  }
  return -1;
}

/** The lines the person wrote: without `>` lines, and without what follows an attribution, a forward mark or an Outlook header block. */
function withoutQuotedMail(lines: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('>')) continue;
    if (FORWARD_MARK.test(line.slice(0, 100))) break;
    if (HEADER_FROM.test(line.slice(0, 20)) && lines.slice(i + 1, i + 7).filter((l) => HEADER_LINE.test(l.slice(0, 20))).length >= 2) break;
    const end = attributionEnd(lines, i);
    if (end !== -1) {
      const next = lines.slice(end + 1, end + 6).find((l) => l !== '');
      if (!next?.startsWith('>')) break; // the quoted mail is not marked line by line: everything below is it
      i = end; // it is: what the person wrote below or between the quoted lines still counts
      continue;
    }
    kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].length <= 200 && /^[_\-=*\s]*$/.test(kept[kept.length - 1])) kept.pop(); // blank lines and the rule above a header block
  while (kept.length && kept[0] === '') kept.shift();
  return kept;
}

const DEVICE_LINE = /^(?:sent from (?:my |the )?[\w][\w .'-]{0,40}|sent via [\w .'-]{1,40}|get outlook for (?:ios|android|mac|windows)\b.{0,100})$/i;
const NOTICE_LINE = /^\W{0,5}(?:confidentiality (?:notice|note|statement)|confidential(?:ity)?\s*:|disclaimer\b|hipaa (?:notice|confidentiality)|this (?:e-?mail|message|communication|transmission)[^.]{0,60}\b(?:confidential|intended|privileged|may contain|contains))/i;
const SIGN_OFF = /^(?:thanks|thank you|many thanks|thx|regards|best|best regards|kind regards|warm regards|with regards|best wishes|cheers|sincerely|sincerely yours|yours truly|respectfully)[,.!]?$/i;
/** A word that belongs to a sentence, not to a name, a title or an address. */
const SENTENCE_WORD = /^(?:maybe|perhaps|later|instead|i|i'm|im|i'll|i'd|me|my|you|your|we|us|our|it|they|he|she|not|no|don't|dont|do|does|did|is|are|was|if|when|but|until|unless|except|because|please|just|only|yes|ok|okay|can|could|will|would|should|let|call|reply|wait|actually|unsubscribe|remove|stop)$/i;

/** A line of a signature: a name, a title, a company, an address, a phone number, a link. Never a sentence. */
function isSignatureLine(line: string): boolean {
  if (line === '') return true;
  if (line.length > 120 || line.includes('?')) return false;
  const words = line.split(/[\s|•·,]+/).filter(Boolean);
  if (words.length > 12 || words.some((w) => SENTENCE_WORD.test(w.replace(/[.!:;]+$/, '').replace(/’/g, "'")))) return false;
  if (/^(?:https?:\/\/|www\.)\S+$|^\S+@\S+\.\S+$/i.test(line) || (line.match(/\d/g) ?? []).length >= 7) return true;
  return words.every((w) => /^[^a-z]/.test(w) || /^(?:of|and|the|for|de|del|la|van|von|der|at|in|&)$/.test(w));
}

/** The words of the sender's display name and of their address before the `@`: a closing "pat" is their name, not a sentence. */
function nameWords(from: string): Set<string> {
  const raw = from.slice(0, 300).toLowerCase();
  const local = (plainMailbox(from) ?? '').split('@')[0];
  return new Set([...raw.split('<')[0].split(/[^\p{L}'-]+/u), ...local.split(/[^a-z]+/)].filter((w) => w.length > 1 && !SENTENCE_WORD.test(w)));
}

function withoutSignature(lines: string[], names: Set<string>): string[] {
  let body = lines;
  const notice = body.findIndex((l) => NOTICE_LINE.test(l.slice(0, 200)));
  if (notice > 0) body = body.slice(0, notice);
  const dashes = body.findIndex((l) => l === '--' || l === '—');
  if (dashes > 0) body = body.slice(0, dashes);
  body = body.filter((l) => !DEVICE_LINE.test(l.slice(0, 160)));
  const isName = (line: string) => {
    const words = line.toLowerCase().split(/[^\p{L}'-]+/u).filter(Boolean);
    return words.length > 0 && words.length <= 5 && words.some((w) => names.has(w));
  };
  for (let i = 1; i < body.length; i++) {
    const signOff = SIGN_OFF.test(body[i].slice(0, 40));
    if (!signOff && !(isName(body[i]) && (isSignatureLine(body[i]) || names.has(body[i].toLowerCase())))) continue;
    const rest = body.slice(i + 1);
    const firstRest = rest.findIndex((l) => l !== '');
    if (rest.every((l, k) => isSignatureLine(l) || (signOff && k === firstRest && isName(l) && l.split(/\s+/).length <= 3))) return body.slice(0, i);
  }
  return body;
}

// The closed list. Each clause of the person's words must match one of these from start to end. Words are lower-case, single-spaced, letters, digits and apostrophes only.
const ME = "(?:me|us)";
const ADDRESS = "(?:(?:my|our) (?:email address|email|address|name|contact info|contact information|contact details|contact|information|info|details)|this (?:email address|email|address))";
const LIST_WORD = "(?:list|lists|mailing list|mailing lists|email list|email lists|contact list|contact lists|distribution list|call list|marketing list|emailing list|database|records|system|mailings|newsletter|newsletters|emails|messages|mails|outreach|communications|correspondence)";
const KIND = "(?:(?:future|further|more|marketing|sales|promotional|unsolicited|cold|entire) ){0,2}";
const LIST = `(?:(?:your|the|this|that|these|those|any|all|all of your|all your|any of your) )?${KIND}${LIST_WORD}`;
const END = "(?: (?:please|now|immediately|asap|today|right away|at once|again|anymore|any more|any further|further|ever|ever again|in the future|going forward|permanently|completely|thanks|thank you|thx)){0,3}";
// Each names the writer (me, us, my address) or the sender's own mail ("your emails"), or is a word with no other use ("unsubscribe", "opt out"): "stop the emails" or "remove from the list" may be an
// instruction about a campaign or about somebody else, so it is only counted.
const REQUEST = [
  `(?:unsubscribe|unsubcribe|unsuscribe|unsub)(?: (?:${ME}|${ADDRESS}))?(?: from (?:${LIST}|this email|this))?`,
  `(?:remove|delete|take) (?:${ME}|${ADDRESS}) (?:from|off|off of|out of) ${LIST}`,
  `(?:remove|delete) ${ME}`,
  `remove (?:my|our) (?:email address|email)`,
  `remove from your ${KIND}${LIST_WORD}`,
  `take ${ME} off`,
  `opt (?:${ME} )?out(?: (?:of|from) (?:${LIST}|this))?`,
  `(?:stop|quit|cease) (?:emailing|e mailing|mailing|contacting|messaging|spamming|writing|writing to) (?:${ME}|${ADDRESS})`,
  `(?:stop|quit|cease) sending ${ME}(?: (?:${LIST}|these|this|spam))?`,
  `(?:stop|quit|cease) sending (?:your|these|this) ${KIND}${LIST_WORD}(?: to ${ME})?`,
  `stop (?:your|these) ${KIND}${LIST_WORD}`,
  `(?:do not|don't|dont|never) (?:email|contact|message|mail|write|write to|spam) (?:${ME}|${ADDRESS})`,
  `(?:do not|don't|dont|never) send ${ME} (?:anything|${LIST})`,
  `no (?:more|further) (?:emails|messages|mails)`,
].join('|');
const WANT = `(?:i|we) (?:want|wish|would like|need|ask) to (?:unsubscribe|opt out|be removed|be unsubscribed|be taken off)(?: (?:of|from) ${LIST}| ${LIST})?|(?:i'd|we'd) like to (?:unsubscribe|opt out|be removed|be unsubscribed)(?: (?:of|from) ${LIST})?`;
const PLEASE = "(?:(?:please|pls|plz|kindly|just|again|and|so) ){0,3}";
const YOU_TO = "(?:(?:i|we) (?:want|need|would like|am asking|ask|asked) you to |(?:i'd|we'd) like you to )?";
const REQUEST_CLAUSE = new RegExp(`^${PLEASE}(?:${YOU_TO}(?:${REQUEST})|${WANT})${END}$`);
/** "Can you take me off your list?": the one form that may carry a question mark, and it must name the person ("can you unsubscribe?" asks about a feature). */
const ASK_CLAUSE = new RegExp(`^${PLEASE}(?:can|could|would|will) you ${PLEASE}(?=[a-z' ]* (?:me|us|my|our)\\b)(?:${REQUEST})${END}$`);
/** Clauses that may stand next to a request without changing it. */
const NEUTRAL_CLAUSE = new RegExp(`^(?:please|pls|thanks|thank you|thx|ty|many thanks|thanks in advance|thank you in advance|thank you very much|thanks so much|no|nope|no thanks|no thank you|sorry|(?:i am|i'm|we are|we're) (?:all set|good)|hi|hello|hey|hi there|hello there|good morning|good afternoon|good evening|regards|best|best regards|kind regards|cheers|sincerely|(?:(?:i'm|im|i am|we're|we are) )?not interested(?: (?:at this time|right now|at all|in this|in your (?:services|service|product|products|offer|emails)))?|(?:this is )?spam|(?:i|we) (?:never|did not|didn't|do not|don't) (?:sign|signed|subscribe|subscribed)(?: up)?(?: (?:for|to) (?:this|it|these|your emails|these emails|your list|this list|your newsletter))?|have a (?:good|great|nice) (?:day|one|week|weekend))$`);

/** One clause: a request, words that change nothing, or neither (null). "Remove me from your list and do not contact me again" is read part by part: every part must be one of the two. */
function readClause(clause: string): 'request' | 'neutral' | null {
  const one = (c: string) => (ASK_CLAUSE.test(c) || REQUEST_CLAUSE.test(c) ? 'request' as const : NEUTRAL_CLAUSE.test(c) ? 'neutral' as const : null);
  const whole = one(clause);
  if (whole || !clause.includes(' and ')) return whole;
  const parts = clause.split(' and ').map(one);
  return parts.includes(null) ? null : parts.includes('request') ? 'request' : 'neutral';
}

export type OptOutReading =
  /** The whole message is a request to stop. */
  | 'opt_out'
  /** It has opt-out words, but it says something else as well, or is not understood: for counting only. */
  | 'unclear'
  | 'none';

const HINT = /unsub|opt[ -]?out|\b(?:remove|delete|take) (?:me|us|my)\b|\bstop\b|\b(?:do not|don't|dont) (?:email|contact|message|send)\b|\bno more emails?\b/;

interface Words {
  /** 'unclear' when the text has opt-out words, else 'none': the answer for anything that is not understood. */
  hinted: OptOutReading;
  /** The clauses of the person's own words, without greeting, signature and quoted mail; null when they cannot be read as a short message of plain words. */
  clauses: Array<{ text: string; question: boolean }> | null;
  names: Set<string>;
}

function readWords(bodyText: string, from: string): Words {
  const nothing: Words = { hinted: 'none', clauses: null, names: new Set() };
  const body = String(bodyText ?? '');
  if (body.length > MAX_BODY) return nothing;
  const all = body.split(/\r\n|\r|\n/);
  if (all.length > MAX_LINES) return nothing;
  const blank = (l: string) => l.replace(/[\u00A0\u202F]/g, ' ').replace(/[\u200B\u200E\u200F\uFEFF]/g, '').replace(/’|‘/g, "'").trim();
  const own = withoutQuotedMail(all.map((l) => (l.length > 2000 ? l : blank(l))));
  if (own.length === 0) return nothing;
  const hinted: OptOutReading = HINT.test(own.slice(0, 200).join(' ').slice(0, 5000).toLowerCase()) ? 'unclear' : 'none';
  const names = nameWords(from);
  if (own.length > MAX_OWN_LINES || own.some((l) => l.length > 2000)) return { hinted, clauses: null, names };

  const lines = withoutSignature(own, names).filter((l) => l !== '');
  // A line that was wrapped by the mail program goes on in the next one; a short line ends where the person ended it.
  let text = lines.map((l) => (l.length >= 60 ? `${l} ` : `${l}\n`)).join('').trim().toLowerCase();
  if (!text || text.length > MAX_WORDS_TEXT) return { hinted, clauses: null, names };
  text = text.replace(/^(?:hi|hello|hey|dear|good morning|good afternoon|good evening)(?: [\p{L}.'-]{1,30}){0,3} ?[,!.\n]/u, '').trim();

  const clauses: Array<{ text: string; question: boolean }> = [];
  for (const m of text.matchAll(/([^.,!?;\n–—]*)([.,!?;\n–—]+|$)/g)) {
    const clause = m[1].replace(/["“”*]/g, ' ').replace(/\bopt-out\b/g, 'opt out').replace(/\be-mail/g, 'email').replace(/ - /g, ' ').replace(/ +/g, ' ').trim();
    const question = m[2].includes('?');
    if (!clause) { if (question) return { hinted, clauses: null, names }; continue; }
    if (!/^[\p{L}\d' ]+$/u.test(clause)) return { hinted, clauses: null, names }; // a link, a symbol, anything this list was not written for
    clauses.push({ text: clause, question });
  }
  return { hinted, clauses, names };
}

const isOwnName = (clause: string, names: Set<string>): boolean => clause.split(' ').length <= 4 && clause.split(' ').every((w) => names.has(w));

/** What the person's own words ask for. `from` is the From header as written (only to recognise their name under the message). */
export function readOptOut(bodyText: string, from = ''): OptOutReading {
  const { hinted, clauses, names } = readWords(bodyText, from);
  let request = false;
  for (const { text, question } of clauses ?? []) {
    if (ASK_CLAUSE.test(text)) { request = true; continue; }
    if (question) return hinted;
    const kind = readClause(text);
    if (kind === 'request') request = true;
    if (!kind && !isOwnName(text, names)) return hinted;
  }
  return request ? 'opt_out' : hinted;
}

// Only for a proven reply to our own outreach, where these can mean nothing else: in other mail "stop" may be about something in that conversation.
const BARE_STOP = new RegExp(`^${PLEASE}stop(?: (?:it|this|all|emailing|mailing|messaging|contacting|writing|spamming|sending emails|the emails|all emails))?${END}$`);
const NOT_INTERESTED = /^(?:sorry |thanks but |thank you but |but )?(?:no thanks|no thank you|(?:(?:i'm|im|i am|we're|we are) )?(?:really |just )?not interested(?: (?:at this time|at the moment|right now|at all|in this|in your (?:services|service|product|products|offer|emails)))?|(?:i'll|we'll|i will|we will) pass|not for (?:me|us))$/;

/** What a person answers to our outreach: a request to stop, clearly not interested, or anything else. Every clause must be on a list; "not sure" is `other`. */
export type OutreachReplyReading = 'stop' | 'not_interested' | 'other';

export function readOutreachReply(bodyText: string, from = ''): OutreachReplyReading {
  const { clauses, names } = readWords(bodyText, from);
  let reading: OutreachReplyReading = 'other';
  for (const { text, question } of clauses ?? []) {
    if (ASK_CLAUSE.test(text)) { reading = 'stop'; continue; }
    if (question) return 'other';
    const known = BARE_STOP.test(text) || NOT_INTERESTED.test(text) || readClause(text) !== null || isOwnName(text, names);
    for (const part of known ? [text] : text.split(' and ')) {
      if (BARE_STOP.test(part) || readClause(part) === 'request') reading = 'stop';
      else if (NOT_INTERESTED.test(part)) { if (reading === 'other') reading = 'not_interested'; } else if (readClause(part) === null && !isOwnName(part, names)) return 'other';
    }
  }
  return reading;
}
