import { classifyReply, stripQuotedText, type InboundReplyKind } from "./dripInboundReplyClassifier";
import { sliceSafe, stripUnsafeChars } from "./smartleadSafeText";
import { replyExcerpt } from "./smartleadEvents";
import type { LemlistInboxMessage } from "./lemlistService";

/**
 * Reading one Lemlist event: a webhook delivery or a row of `GET /activities` (the poll). Both carry the activity record: `_id` (act_...),
 * `type`, `campaignId`, `leadEmail`/`email`, `createdAt`, and for email events `subject`. Pure.
 *
 * A reply only counts when it is a person's. Lemlist's own out-of-office detection reports `outOfOffice` instead of `emailsReplied`; that type is
 * ignored here. For the replies that do arrive as `emailsReplied`, `looksLikeLemlistAutoReply` (below) drops an auto-reply or out-of-office on the
 * words of its subject or the start of its body. It is Lemlist's own filter: the shared classifier (dripInboundReplyClassifier.classifyReply) runs it
 * in its Lemlist mode instead of its own text rules, which are built for mail with headers (Lemlist sends none), and only overrides it for a calendar
 * answer (owner decision D7: a calendar accept or decline is a reply). A real reply is what stops a sequence. A delivery with no reply text and a plain subject (including
 * "Re: <our subject>") IS a reply: Lemlist does not always include the text, the poll's activity rows never do, and a lead wrongly kept in a
 * sequence is worse than a lead wrongly paused (which Lemlist can resume). The out-of-office cross-check against Lemlist's own activity log
 * (lemlistEventService.ts) covers what the words miss.
 */

/** The webhook subscriptions AgentWeb registers (one URL each), and what each means. */
export const LEMLIST_EVENT_TYPES = [
  "emailsReplied",
  "emailsBounced",
  "emailsUnsubscribed",
  "entityUnsubscribed",
  "variableUnsubscribed",
  "emailsInterested",
  "emailsNotInterested",
] as const;
export type LemlistEventType = (typeof LEMLIST_EVENT_TYPES)[number];

export type LemlistEventKind = "reply" | "bounce" | "unsubscribe" | "interested" | "not_interested";

const KIND_OF_TYPE: Record<string, LemlistEventKind> = {
  emailsReplied: "reply",
  emailsBounced: "bounce",
  // The emailsUnsubscribed subscription also delivers apiUnsubscribed and manualUnsubscribed activities.
  emailsUnsubscribed: "unsubscribe",
  apiUnsubscribed: "unsubscribe",
  manualUnsubscribed: "unsubscribe",
  entityUnsubscribed: "unsubscribe",
  variableUnsubscribed: "unsubscribe",
  emailsInterested: "interested",
  emailsNotInterested: "not_interested",
};

export const kindOfLemlistType = (type: unknown): LemlistEventKind | undefined => (typeof type === "string" && Object.prototype.hasOwnProperty.call(KIND_OF_TYPE, type) ? KIND_OF_TYPE[type] : undefined);

export interface LemlistEvent {
  kind: LemlistEventKind;
  /** Lemlist's activity id: the same on every delivery of one event and in the activity history, so the webhook and the poll dedupe together. */
  eventKey: string;
  type: string;
  email: string;
  campaignId?: string;
  campaignName?: string;
  leadId?: string;
  /** Lemlist's contact id (ctc_...), when the event carries it: the key of the contact's inbox. */
  contactId?: string;
  occurredAt?: string;
  subject?: string;
  /** The reply's text when the event carried it: shown in the list owner's alert, never stored on the contact. */
  replyText?: string;
  /** The person's own words for the owner's alert (see replyForAlert); empty when none can be told apart from quoted mail. */
  replyWords?: string;
  /** Set for a reply: what the classifier decided. */
  replyClass?: InboundReplyKind;
  /** True when it came from the poll rather than a webhook. */
  polled?: boolean;
}

export type ParseResult = { ok: true; event: LemlistEvent } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = sliceSafe(stripUnsafeChars(v).trim(), max);
  return t || undefined;
};
/** One line: every kind of line break and run of space (U+0085, U+2028 and U+2029 included) becomes a single space. For a subject or a campaign name, which end up in a plain-text alert. */
const oneLine = (v: unknown, max: number): string | undefined => (typeof v === "string" ? text(v.replace(/[\s\u0085\u2028\u2029]+/g, " "), max) : undefined);
// No `/`, `?`, `#` or `\`: the address becomes part of a Lemlist URL (GET /leads/{email}), where those characters change the request, and normalizeEmail in
// lemlistService refuses them. An event carrying one is ignored here (invalid_email) rather than reaching the stop and failing on every retry for ever.
const EMAIL = /^[^\s@<>/?#\\]{1,200}@[^\s@<>/?#\\]{1,200}\.[^\s@<>/?#\\]{2,63}$/;
const LEMLIST_ID = /^[A-Za-z]{2,5}_[A-Za-z0-9]{4,40}$/;

/** How much of a reply body is read at all: the filter looks at the first 600 characters of what is left, and a hostile body can be megabytes. */
const BODY_RAW_MAX = 200_000;
const BODY_KEPT = 4000;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "'", lsquo: "'", sbquo: "'", rdquo: '"', ldquo: '"', bdquo: '"', ndash: "-", mdash: "-", hellip: "...", shy: "",
};
/** One pass, so "&amp;lt;" becomes "&lt;" and not "<". Numeric references (decimal and hex) of a real character are decoded; the rest is left as it is. */
function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name.toLowerCase()) ? NAMED_ENTITIES[name.toLowerCase()] : whole;
    const code = dec !== undefined ? Number(dec) : parseInt(hex as string, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

/**
 * The text between a tag's opening and closing marks, removed with the tags: the CSS an Outlook reply carries in its <style> block, or a script. Linear: each pass
 * moves forward, and an opening with no closing stops the search (the tag itself is then left to the tag pattern).
 */
function dropBlocks(html: string, tag: "style" | "script"): string {
  const lower = html.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}`;
  let out = "";
  let from = 0;
  for (;;) {
    const start = lower.indexOf(open, from);
    if (start < 0) break;
    const end = lower.indexOf(close, start + open.length);
    if (end < 0) break;
    const closeEnd = lower.indexOf(">", end);
    out += html.slice(from, start);
    from = closeEnd < 0 ? html.length : closeEnd + 1;
  }
  return out + html.slice(from);
}

/**
 * Plain text from an HTML or text reply body, cut short. Every pattern here is linear: a tag is `<` then up to 2000 characters that are not `<` or `>`
 * then `>`, so a `<` that never closes costs the length of its own run, not 2000 characters for each of the 250,000 `<` a hostile body can hold. Only the first
 * 200 KB is read; style and script blocks are dropped with their content; character references are decoded (after the tags, so an escaped "<b>" stays text).
 */
function replyBody(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const plain = decodeEntities(
    dropBlocks(dropBlocks(v.slice(0, BODY_RAW_MAX), "style"), "script")
      .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr)>/gi, "\n").replace(/<[^<>]{0,2000}>/g, ""),
  )
    .replace(/[ \t]+/g, " ").replace(/ *\n[ \n]*/g, "\n");
  // A bottom-posted answer sits after the whole quoted email, which the cut would take away with it: keep the answer instead.
  const bottomPosted = plain.length > BODY_KEPT && !stripQuotedText(plain.slice(0, BODY_KEPT));
  return text((bottomPosted && belowQuote(plain)) || plain, BODY_KEPT);
}

// ─── Auto-reply and out-of-office filter ────────────────────────────────
//
// Two customer requirements pull against each other: a real reply must stop a sequence, and an out-of-office or other automatic reply must not.
// A real reply lost is worse than an out-of-office counted (the stop is a pause, which can be undone), so the rule is: WHEN IN DOUBT, COUNT.
//
//   1. A STRONG machine label ignores the message whatever else it says: "Automatic reply:", "Auto-Reply:", "Automated response:", "Out of Office
//      AutoReply:", "Automatische Antwort:", "Undelivered Mail Returned to Sender" ... as the label of the subject (after Re:/AW:/Fwd: prefixes and the
//      tags a mail gateway puts in front: "[EXTERNAL]", "***SPAM***", "(External)", "CAUTION:"), or the opening words of the body ("This is an automatic
//      reply"). The label counts only as a label: followed by a separator (":", "-", a closing bracket, the end), not as the first words of a sentence
//      ("Fwd: Automatic reply tools for clinics" is a campaign subject echoed back).
//      BEHIND "Re:" / "AW:" / "Fwd:" the subject may be OURS coming back ("Re: A question about your auto-reply", "Re: Auto: your fleet renewal",
//      "Re: Declined: ..."), so there a subject label is not enough: the message must also have no text or the shape of a notice, and the labels that
//      only mail servers and calendars write (undeliverable, accepted, declined...), "Auto:", and a label that merely ends a sentence do not count at all.
//   2. A WEAK signal only ignores the message when it is a NOTICE, and in the body the signal must be the writer's OWN absence, not a mention of the topic:
//        - a first-person absence statement ("I am out of the office", "I'll be on leave", "we are travelling", "our office will be closed", "Away until
//          Dec 14", "Annual leave until Monday"), or a mailbox statement ("this inbox is unattended", "no longer monitored"), a departure notice ("has left the
//          company"), an acknowledgement ("a member of our team will get back to you within one business day"), a closure with a reopening ("closed for the
//          holidays and will reopen on January 2"), or a ticket or receipt reference;
//        - AND the message has the shape of a notice: 600 characters at most, no question mark, and nothing that talks back to us (a CONVERSATIONAL marker:
//          "can we", "let's", "sounds interesting", "send over", "email me", "pricing", "interested", "yes", "but I can ...", "appelez-moi").
//      Hand-off phrases ("please call", "call me", "let me know", "happy to help when I return", "for urgent matters") are what a notice says too: they only
//      count as talking back when the message gives NO return date or duration.
//   3. A person's REFUSAL or OPT-OUT ("No thank you.", "Take us off your list.", "No more emails.") counts, whatever absence line or signature follows
//      it: it overrides everything above except a machine's own statement (an unprefixed label, or a body that opens "This is an automatic reply").
//      Third-person or topical mentions ("our out-of-office policy", "your out-of-office feature", "our HR manager is on leave until January") are real replies.
//      In a subject a weak phrase must also open it ("Out of Office: Intro"; "Re: Out of office coverage for your practice" and "Re: OOO tracking for HR" are our
//      own campaign subjects coming back); in the middle of a subject only "OOO / out of office / on leave ... until <date>" counts. A subject with NO reply
//      prefix that is nothing but a generic notice ("Annual leave", "Thank you for your email") is a notice too: a person's reply keeps the "Re:".
//
// Messages that cannot be decided stay replies; the cases we count although they may be automatic are listed in lemlistEvents.reviewers.test.ts and
// lemlistEvents.test.ts, with the verdict for every string of the reviewers' tables.

const REPLY_PREFIX_RE = /^\s*(?:(?:re|aw|fw|fwd|wg|sv|vs|rv|enc|tr|res|antw|odp)\s*:\s*)+/i;

/**
 * The tags a mail gateway puts in front of a subject: "[EXTERNAL]", "(External)", "***SPAM***", "EXTERNAL:", "CAUTION:". Only these words: a bracket in front of a
 * subject can also be ours ("[Ticket #48213]", "(OOO) Intro" must keep what they say).
 */
const GATEWAY_WORD = String.raw`(?:external(?:\s+(?:email|sender|mail|message))?|ext|secure|encrypted|spam|suspected\s+spam|bulk|caution|warning|phish(?:ing)?|untrusted|unverified|insecure)`;
const GATEWAY_TAG_RE = new RegExp(String.raw`^\s*(?:\[\s*${GATEWAY_WORD}\s*\]|\(\s*${GATEWAY_WORD}\s*\)|\*{2,}\s*${GATEWAY_WORD}\s*\*{2,}|${GATEWAY_WORD}\s*:)\s*`, "i");

/** The subject without reply prefixes and gateway tags (in any order), and whether it was a reply or forward (had a prefix). Linear: each step removes a prefix or a tag. */
function cleanSubject(subject: string): { core: string; prefixed: boolean } {
  let core = subject;
  let prefixed = false;
  for (let i = 0; i < 10; i++) {
    const reply = core.replace(REPLY_PREFIX_RE, "");
    if (reply !== core) { core = reply; prefixed = true; continue; }
    const tag = core.replace(GATEWAY_TAG_RE, "");
    if (tag === core) break;
    core = tag;
  }
  return { core: core.trim(), prefixed };
}

const AUTO_WORDS = String.raw`(?:auto(?:matic(?:ally[\s-]generated)?|mated)\s+(?:reply|response|message|e-?mail|answer)|auto[\s-]?(?:reply|response|generated|responder)|autoreply|autoresponse|autoresponder)`;
const DATE = String.raw`(?:the\s+)?(?:\d|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|next\b|tomorrow\b|today\b|end\s+of\b|early\b|mid\b|late\b)`;
const LEAVE = String.raw`(?:vacation|holidays?|annual\s+leave|(?:maternity\s+|paternity\s+|parental\s+|sick\s+|medical\s+)?leave|sabbatical|pto)`;
const OUT_OF_OFFICE = String.raw`out[\s-]of[\s-](?:the[\s-])?(?:office|town)`;
const AWAY_FROM = String.raw`away\s+from\s+(?:my\s+|the\s+)?(?:desk|office|e-?mail|computer)`;
const SEP = String.raw`(?=\s*(?:[:\-–—\])>]|$))`; // what may follow a label: a colon or dash, a closing bracket, the end
const ci = (source: string): RegExp => new RegExp(source, "i");

/** Automatic-reply and out-of-office labels. In a subject, at its start (after the reply prefixes) and followed by a separator. */
const AUTO_LABEL = String.raw`(?:automatic\s+(?:reply|response)|auto[\s-]?(?:reply|response)|autoreply|autoresponse|autoresponder|automated\s+(?:reply|response|message)|vacation\s+(?:auto[\s-]?reply|reply|responder|response)|out[\s-]of[\s-]office\s+(?:auto[\s-]?reply|autoresponder|automatic\s+reply)|automatische\s+antwort|abwesenheitsnotiz|r[ée]ponse\s+automatique|respuesta\s+autom[aá]tica|risposta\s+automatica|automatisch\s+antwoord|resposta\s+autom[aá]tica|autosvar|automatisk\s+svar|автоответ|автоматический\s+ответ|odpowied[zź]\s+automatyczna)`;
/** Labels of mail servers and calendars. They never put "Re:" in front, so behind one these words are the subject we sent. */
const SYSTEM_LABEL = String.raw`(?:undeliverable|undelivered(?:\s+mail(?:\s+returned\s+to\s+sender)?)?|delivery\s+status\s+notification(?:\s*\([^)]*\))?|mail\s+delivery\s+(?:failed|failure|subsystem|system)|returned\s+mail|returned\s+to\s+sender|failure\s+notice|delivery\s+failure|accepted|declined|tentatively\s+accepted|tentative)`;
const AUTO_LAST = String.raw`(?:automatic\s+reply|auto[\s-]?reply|autoreply)\s*[\])]?$`;
const CJK_AUTO = /自动回复|自動回覆|自動返信|不在通知/;
const labelAtStart = (label: string): RegExp => ci(String.raw`^[\[(<\s]*${label}${SEP}`);
const SUBJECT_STRONG: RegExp[] = [
  labelAtStart(String.raw`(?:${AUTO_LABEL}|${SYSTEM_LABEL})`),
  ci(String.raw`(?:^|[\s:\-–—\[(])${AUTO_LAST}`), // the label last: "Zoho Mail Auto-Reply"
  ci(String.raw`^auto\s*:`), // Lotus Notes: "Auto: ..."
  CJK_AUTO,
];
/** The same behind a reply prefix, where the label must be set off as one: "Intro - Automatic reply", never "about your auto-reply". */
const SUBJECT_STRONG_BEHIND_PREFIX: RegExp[] = [labelAtStart(AUTO_LABEL), ci(String.raw`(?:[:\[(]|\s[\-–—])\s*${AUTO_LAST}`), CJK_AUTO];

/** A subject that is nothing but a generic notice. Only with no reply prefix (a person's reply keeps "Re:", and the echo of OUR subject is not a notice). */
const GENERIC_NOTICE_SUBJECT = ci(
  String.raw`^(?:annual\s+leave|holiday\s+notice|vacation\s+notice|(?:christmas|holiday|easter|summer|bank\s+holiday)\s+(?:opening\s+hours|closure|closing(?:\s+times)?)|(?:thank\s+you|thanks)\s+for\s+(?:your|the)\s+(?:e-?mail|message|enquiry|inquiry|submission)|we\s+have\s+received\s+your\s+(?:enquiry|inquiry|message|request|e-?mail)|your\s+(?:request|enquiry|inquiry|message|e-?mail|submission)\s+(?:has\s+been|was)\s+received)\s*[.!]?$`,
);

/** Absence phrases. In a subject they must open it ("Out of Office: Intro"): they are what a campaign subject coming back may also say. */
const WEAK_PHRASE = String.raw`(?:o\.?o\.?o|${OUT_OF_OFFICE}|${AWAY_FROM}|on\s+${LEAVE}|absence(?:\s+du\s+bureau|\s+temporaire)?|abwesen(?:d|heit)|ausente|afwezig(?:heid)?|fuori\s+(?:sede|ufficio)|fuera\s+de\s+(?:la\s+)?oficina|hors\s+du\s+bureau|nicht\s+im\s+b(?:ü|ue)ro|fora\s+do\s+escrit[óo]rio|limited\s+(?:access\s+to\s+)?(?:e-?mail|internet))`;
const SUBJECT_WEAK: RegExp[] = [
  ci(String.raw`^[\[(<\s]*${WEAK_PHRASE}(?:${SEP}|(?=\s+(?:until|till|through|thru|from|back|returning|returns?|and\s+will)\b))`),
  ci(String.raw`\b(?:o\.?o\.?o|out\s+of\s+(?:the\s+)?office|on\s+${LEAVE}|away)\s+(?:until|till|through|thru)\s+${DATE}`),
];

/**
 * What a person says to US: markers of a conversation. Their presence makes the message an answer, whatever absence it also states ("Sounds interesting.
 * I'm out of the office but back Monday." is a person answering).
 */
const CONVERSATIONAL = ci(
  [
    String.raw`\b(?:can|could|would|shall|will)\s+(?:we|you)\b`,
    String.raw`\blet(?:'s|s|\s+us)\b|\blet\s+me\s+(?!know\b)`,
    String.raw`\b(?:sounds?|looks?)\s+(?:good|great|interesting|promising|useful|helpful|like\s+a)\b`,
    String.raw`\b(?:send|email|e-?mail|write|message|dm|ping)\s+(?:me|over|us)\b`,
    String.raw`\b(?:tell|show|give|get)\s+me\b`,
    String.raw`\bhow\s+about\b`,
    String.raw`\bhappy\s+to\s+(?:chat|talk|speak|meet|connect|discuss|catch|jump|hop|set|schedule|walk|see|hear|take|look|review|learn)`,
    String.raw`\b(?:i'd|i\s+would|we'd|we\s+would)\s+(?:love|like)\b`,
    String.raw`\blooking\s+forward\b`,
    String.raw`\b(?:yes|yeah|yep|go\s+ahead)\b|(?:^|[.!?]\s+)(?:sure|ok(?:ay)?)\b`,
    String.raw`\b(?:not\s+)?interested\b`,
    String.raw`\b(?:pric(?:e|es|ing)|quote|demo|proposal|brochure|brief(?:ing)?|more\s+(?:info|information|details))\b`,
    String.raw`\b(?:want|wish|like)\s+to\s+(?:talk|chat|speak|meet|connect|discuss|catch\s+up|see|hear|know)\b`,
    String.raw`\b(?:we|you|i)\s+can\s+(?:talk|chat|speak|meet|connect|catch\s+up|discuss)\b`,
    String.raw`\bbut\s+(?:i\s+|we\s+|you\s+)?(?:am\s+|'m\s+)?(?:happy|glad|keen|available|free|reachable|can|could|yes|do|would|love|interested|we)\b`,
    String.raw`\b(?:unsubscribe|remove\s+me|take\s+me\s+off|stop\s+(?:sending|emailing|contacting)|do\s+not\s+(?:email|contact)|don'?t\s+(?:email|contact))\b`,
    String.raw`\bplease\s+(?:resend|reply|schedule|book|remove|stop)\b|\bplease\s+send\b(?![^.]{0,40}\bto\s+(?:my|our|the|a)\b)`,
    String.raw`\b(?:send|forward)\s+(?:the\s+|your\s+|some\s+|any\s+)?(?:details|info|information|deck|brochure|pricing|proposal|case\s+stud(?:y|ies)|materials?|documentation)\b`,
    // a person doing something about it
    String.raw`\bi(?:'ve|\s+have)\s+(?:forwarded|passed|cc'?d|copied|looped)\b|\b(?:forwarding|looping\s+in|copying|cc'?ing)\b`,
    // other languages: "call me" and "let's talk"
    String.raw`\b(?:appelez|rappelez|contactez)[\s-]moi\b|\brufen\s+sie\s+mich\b|\bll[aá]me(?:me|nos)?\b|\bchiam(?:ami|atemi)\b|\bligue[\s-]me\b|\bbel\s+me\b`,
  ].join("|"),
);

/**
 * Hand-offs. A notice says them too ("for urgent matters please call ...", "call me on my mobile", "I'll be happy to help when I return", "let me know if it is
 * urgent"), so they only make the message talk back to us when it gives no return date or duration. A request to contact SOMEONE ELSE (a colleague, reception,
 * an address, a number) or to call in an emergency is never talking back.
 */
const HAND_OFF_TO_US = ci(
  String.raw`\b(?:call|ring|text|phone|reach|contact)\s+me\b|\blet\s+me\s+know\b|\bget\s+in\s+touch\b|\bhappy\s+to\s+help\b|\bfeel\s+free\b|\b(?:do\s+not|don'?t)\s+hesitate\b|\bplease\s+do\b`,
);

/** A return date or duration: what turns "call me" from a request into a hand-off. */
const RETURN_CUE = ci(
  String.raw`\b(?:until|till|through|thru)\b|\b(?:return(?:ing|s)?|re-?open(?:ing|s)?|resum(?:e|es|ing)|back)(?:\s+(?:on|in|at|by|from|next|this|tomorrow|today|the\s+\d|\d|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)|[,.]|$)|\b(?:today|tomorrow)\b|\b(?:on|upon|after)\s+my\s+return\b|\bfrom\s+\S+(?:\s+\S+){0,3}\s+(?:to|until|till|through)\s+\S`,
);

/** Where a short refusal word has to stand to be one: at the start, or after punctuation or a dash. */
const CLAUSE = String.raw`(?:^|[.!?,;:]\s+|\s[\-–—]+\s+)`;
const CLAUSE_END = String.raw`(?=\s*(?:[.,!;]|$))`;
const MESSAGES = String.raw`(?:e-?mails?|messages?|contact|follow[\s-]?ups?)`;
/** "Do not send further messages to this address" is an unmonitored mailbox speaking, not a person opting out. */
const NOT_THIS_MAILBOX = String.raw`(?![^.]{0,40}\bto\s+(?:this|the)\s+(?:address|mailbox|inbox|account|e-?mail))`;
/**
 * A refusal or an opt-out. Narrow on purpose: a notice's own words ("no more than a day", "no more email access", "I will pass it on", "no further
 * action is needed") are none of these.
 */
const REFUSAL = ci(
  [
    // A person declining ("we'll pass", "not right now") counts wherever it stands: no notice says it.
    String.raw`\b(?:i|we)(?:'ll|\s+will)?\s+pass(?:${CLAUSE_END}|(?=\s+(?:thanks\b|thank\s+you\b|for\s+now\b|on\s+this(?:\s+one)?${CLAUSE_END})))`,
    String.raw`${CLAUSE}pass(?=\s*(?:[.!]|$|,?\s*thank))`,
    String.raw`${CLAUSE}(?:not\s+(?:right\s+)?now|not\s+at\s+(?:this|the)\s+(?:time|moment))(?=\s*(?:[.,!;]|$|thank))`,
    // Ends its sentence, so it is the person speaking: "no further emails will be monitored" goes on, and does not match.
    String.raw`(?:${CLAUSE}|\b(?:please|and)\s+)no\s+(?:more|further)\s+(?:e-?mails?|messages?)(?:\s+(?:please|thanks|thank\s+you))?(?=\s*(?:[.!]|$))`,
    String.raw`\bno[,.!]?\s+thank(?:s\b|\s+you\b)`,
    String.raw`\bnot\s+(?:really\s+|something\s+)?for\s+(?:us|me)\b(?!\s+to\b)`,
    String.raw`\b(?:take\s+us\s+off|remove\s+us)\b`,
    String.raw`\bremove\s+(?:my|our)\s+(?:name|address|e-?mail|details|number)\b`,
    String.raw`\b(?:delete|erase)\s+(?:me\b|us\b|(?:my|our)\s+(?:details|data|address|e-?mail|information|info|number)\b)`,
    String.raw`\bopt\s+(?:me|us)\s+out\b`,
    String.raw`\bstop\s+(?:the|these|your|all)\s+(?:e-?mails?|messages?)\b`,
    String.raw`\b(?:i|we)\s+(?:do\s+not|don'?t)\s+(?:need|want)\s+(?:this|that|it|these|your)\b`,
    String.raw`\bwe(?:'re|\s+are)\s+(?:all\s+set|not\s+looking)\b`,
    String.raw`\b(?:nein[,.]?\s+danke|non[,.]?\s+merci|no[,.]?\s+(?:muchas\s+)?gracias|no[,.]?\s+grazie|nee[,.]?\s+(?:dank|bedankt)|n[ãa]o[,.]?\s+obrigad|nej[,.]?\s+tack|kein\s+interesse|pas\s+int[ée]ress|geen\s+interesse)`,
  ].join("|"),
);
/**
 * Short or "do not contact" forms. A person leads with them; a notice carries them AFTER its absence line ("please do not call until then",
 * "no further emails will be monitored", "No. 5, Park Street" in the signature, a footer), so they only count when they come first.
 */
const SOFT_REFUSAL = ci(
  [
    String.raw`${CLAUSE}(?:stop|remove|unsubscribe)${CLAUSE_END}`,
    String.raw`(?:${CLAUSE}|\b(?:please|want|and)\s+)no\s+(?:more|further)\s+(?:(?:of\s+)?(?:these|your)\s+)?${MESSAGES}\b(?!\s+access)${NOT_THIS_MAILBOX}`,
    String.raw`\b(?:do\s+not|don'?t)\s+(?:send\s+(?:me|us|any\s*more|more|further)|(?:write\s+to|message|call)\s+(?:me|us)|follow\s+up)\b${NOT_THIS_MAILBOX}`,
    String.raw`^no\s*[.!](?!\s*\d)(?=\s|$)`,
  ].join("|"),
);
const ABSENCE_CUE = ci(
  String.raw`\b(?:out\s+of\s+(?:the\s+)?office|ooo|pto|sabbatical|not\s+in\s+the\s+office|(?:i\s+am|i.m)\s+out\s+(?:until|till|through|from|on\s+(?!this\b))|away|on\s+(?:annual\s+|parental\s+|maternity\s+|paternity\s+|sick\s+)?leave|on\s+(?:holiday|vacation)|travell?ing|(?:not|un)\s*(?:be\s+)?available|offline|closed|limited\s+access|abwesend|absent)\b`,
);

const NOTICE_MAX = 600;
/** "For urgent matters email me at ..." is a notice's own hand-over, not the writer asking us for something. */
/** Only where it opens a line or a sentence (a capital, or punctuation before it): "so in my absence please email me the pricing" is a person asking. */
const URGENT_SENTENCE = /(?:(?<=^|[.!?;:,(\-–—]\s{0,3})(?:[Ff]or\s+(?:any\s+)?[Uu]rgent\s+(?:[Mm]atters?|[Ee]nquir(?:y|ies)|[Ii]nquir(?:y|ies)|[Rr]equests?|[Ii]ssues?)|[Ii]n\s+my\s+absence)|(?<=\band\s{1,3})(?:[Ff]or\s+(?:any\s+)?[Uu]rgent\s+(?:[Mm]atters?|[Ee]nquir(?:y|ies)|[Ii]nquir(?:y|ies)|[Rr]equests?|[Ii]ssues?))|(?=[FI])(?:[Ff]or\s+(?:any\s+)?[Uu]rgent\s+(?:[Mm]atters?|[Ee]nquir(?:y|ies)|[Ii]nquir(?:y|ies)|[Rr]equests?|[Ii]ssues?)|[Ii]n\s+my\s+absence)|(?:[Ff]or\s+(?:any\s+)?[Uu]rgent\s+(?:[Mm]atters?|[Ee]nquir(?:y|ies)|[Ii]nquir(?:y|ies)|[Rr]equests?|[Ii]ssues?)|[Ii]n\s+my\s+absence)(?=[^.!?]{0,80}?\b(?:[Ee]-?mail|[Cc]ontact|[Rr]each(?:\s+out\s+to)?|[Ww]rite\s+to)\s+(?:me|us)\s+at\s{1,3}[^\s@]{1,80}@))\b.*?(?:[.!](?=\s|$)|$)/g;
/**
 * The shape of a notice: short, no question mark (the body is NFKC-normalised first, which turns a full-width one into an ordinary one), nothing conversational,
 * and no hand-off to us unless the message says when the writer returns.
 */
const isNoticeLike = (body: string): boolean => {
  if (body.length > NOTICE_MAX || /\?/.test(body)) return false;
  const rest = body.replace(URGENT_SENTENCE, " ");
  return !CONVERSATIONAL.test(rest) && (RETURN_CUE.test(body) || !HAND_OFF_TO_US.test(rest));
};

/** A notice under a long signature or disclaimer: past the length limit, but it opens as an absence notice. Only used where the subject is already labelled. */
const opensAsNotice = (body: string): boolean => {
  const head = body.slice(0, NOTICE_MAX);
  return body.length > NOTICE_MAX && isNoticeLike(head) && BODY_WEAK.some(p => p.test(head));
};

/**
 * The automatic-reply labels as the opening words of a body: either a statement ("This is an automatic reply") or the bare label followed by a
 * separator ("Automatic reply: ..."), so that a real reply that merely STARTS with those words ("Automatic reply tools sound interesting") is not one.
 */
const BODY_SEP = String.raw`(?=\s*(?:[:\-–—.,!\])>]|$))`;
const BODY_STRONG: RegExp[] = [
  ci(String.raw`^[\s\W]{0,6}(?:this|it)\s+(?:is|was)\s+(?:an?\s+)?${AUTO_WORDS}\b`),
  ci(String.raw`^[\s\W]{0,6}(?:please\s+note[:,]?\s+(?:this\s+is\s+an?\s+)?|thank\s+you\s+for\s+(?:your|the)\s+(?:e-?mail|message)[.,!]?\s+(?:this\s+is\s+an?\s+)?)?${AUTO_WORDS}${BODY_SEP}`),
  ci(String.raw`^[\s\W]{0,6}(?:abwesenheitsnotiz|automatische\s+antwort|r[ée]ponse\s+automatique|respuesta\s+autom[aá]tica|risposta\s+automatica|resposta\s+autom[aá]tica|automatisch\s+antwoord|autosvar|automatisk\s+svar)${BODY_SEP}`),
  /^[\s\W]{0,6}(?:自动回复|自動回覆|自動返信|不在通知)/,
];

/**
 * What a person is when they are away: used after "I am", "I'll be", "we are", and on its own at the start of a sentence ("Away until Dec 14."). "out" and "off"
 * need a time after them: "I'm out" alone is a person declining.
 */
const TIME_AFTER = String.raw`(?=\s+(?:until|till|through|thru|today|tomorrow|for\s+the|from|on\s+[a-z0-9]|next|this|at\s+the|over|and\s+will|with)\b)`;
const ABSENT_STATE = String.raw`(?:out[\s-]of[\s-](?:the[\s-])?(?:office|town)|out${TIME_AFTER}|off${TIME_AFTER}|away|absent|unavailable|abroad|o\.?o\.?o|travell?ing|on\s+(?:vacation|holidays?|annual\s+leave|(?:maternity|paternity|parental|sick|medical|study|compassionate)\s+leave|leave|sabbatical|pto|a\s+break|a\s+business\s+trip|business(?:\s+trip)?|a\s+trip|a\s+training(?:\s+course)?|a\s+course)|not\s+(?:in\s+the\s+office|in|available|at\s+my\s+desk|checking\s+(?:my\s+)?e-?mail)|taking\s+(?:some\s+)?time\s+off|attending\s+(?:a\s+)?(?:conference|training|workshop|course|event|offsite|off-?site)|in\s+(?:meetings?|training|a\s+workshop)\s+(?:all\s+day|until))`;
const ME_ABSENT = String.raw`\b(?:(?:i|we)(?:'m|'re|\s+am|\s+are|'ll\s+be|\s+will\s+be)|our\s+(?:team|office|offices|practice|clinic|studio|shop|store|staff|company)\s+(?:is|are|will\s+be))\s+(?:(?:currently|now|temporarily|also|still|presently)\s+)*${ABSENT_STATE}`;
/** The writer's absence as a bare phrase at the start of a sentence, with a time or a stop after it: "Away until Dec 14.", "Out of the office, back Monday." */
const FRAGMENT_START = String.raw`(?:^|[.!?]\s+)(?:(?:hi|hello|hey|dear\s+\w+)[,!.\s]+)?(?:thanks?(?:\s+you)?(?:\s+for\s+(?:your\s+)?(?:e-?mail|message|note))?[,.!]?\s+)?(?:currently\s+)?`;
const FRAGMENT_END = String.raw`(?=\s*[,.:;!\-–—]|\s*$|\s+(?:until|till|through|thru|back|returning|returns?|from\s+(?:\d|(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)|today|tomorrow|with|and|for|to\s+e-?mail)\b)`;
const FRAGMENT = String.raw`${FRAGMENT_START}(?:(?:out[\s-]of[\s-](?:the[\s-])?office|on\s+(?:vacation|holidays?|annual\s+leave|leave|pto|sabbatical|(?:maternity|paternity|parental|sick)\s+leave|a\s+break|a\s+business\s+trip)|annual\s+leave|o\.?o\.?o|taking\s+(?:some\s+)?time\s+off|no\s+(?:e-?mail\s+)?access|limited\s+(?:access\s+to\s+)?(?:my\s+)?(?:e-?mail|internet))${FRAGMENT_END}|(?:away|out|off)(?=\s+(?:until|till|through|thru|back|returning|returns?|from\s+(?:\d|(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)|today|tomorrow|for\s+the)\b))`;
/** A closure that says when it ends. */
const CLOSED_WITH_RETURN = String.raw`\b(?:we|the\s+\w+|our\s+\w+)\s+(?:is|are|will\s+be)\s+(?:currently\s+)?closed\b[^.\n]{0,80}?(?:\bre-?open|\bresum|\breturn|\buntil\b|\btill\b|\bthrough\b|\bfrom\s+\S+(?:\s+\S+){0,3}\s+(?:to|until|till|through)\b|\bover\s+the\b)`;

/** Absence, mailbox, departure and acknowledgement notices. Only a NOTICE (see above) is ignored for them. */
const BODY_WEAK: RegExp[] = [
  ci(ME_ABSENT),
  ci(FRAGMENT),
  ci(CLOSED_WITH_RETURN),
  ci(String.raw`\b(?:i|we)(?:'ll|\s+will)\s+be\s+(?:back|returning|return)\b(?!\s+(?:to|with|at)\s+you\b|\s+in\s+touch\b)[^.\n]{0,60}?\b(?:on|until|by|from|in)\s+${DATE}`),
  ci(String.raw`\b(?:i|we)(?:\s+am|\s+are|'m|'re)\s+(?:back|returning)\b[^.\n]{0,60}?\b(?:on|until|by|from)\s+${DATE}`),
  ci(String.raw`(?:^|[.!?]\s+)(?:returning|return|back)\s+(?:to\s+(?:the\s+)?office\s+|in\s+(?:the\s+)?office\s+)?(?:on|by|from)\s+${DATE}`),
  ci(String.raw`\b(?:upon|on|after)\s+my\s+return\b`),
  ci(String.raw`\b(?:respond|reply|answer|get\s+back\s+to\s+you|be\s+in\s+touch)\b[^.\n]{0,50}\b(?:when|once|upon|after)\s+(?:i|we)\s*(?:'m|am|'re|are)?\s*(?:return(?:ed|ing)?\b|back\s+in\s+(?:the\s+)?office\b)`),
  ci(String.raw`\blimited\s+(?:access\s+to\s+(?:my\s+)?)?(?:e-?mails?|internet|inbox|connectivity)\b|\brestricted\s+(?:e-?mail\s+)?access\b`),
  ci(String.raw`\b(?:no|without)\s+access\s+to\s+(?:my\s+)?e-?mail`),
  // a mailbox that nobody reads
  ci(String.raw`\b(?:this\s+)?(?:mailbox|inbox|e-?mail\s+(?:address|account))\s+(?:is|are|was)\s+(?:now\s+)?(?:no\s+longer\s+|not\s+)?(?:monitored|attended|checked|in\s+use|being\s+monitored)\b|\bunmonitored\b|\bunattended\b|\bnot\s+monitored\b`),
  // someone who has left
  ci(String.raw`\b(?:i|he|she|they)\s+(?:no\s+longer\s+work\s+(?:at|for)|(?:has|have|had)\s+left\s+(?:the\s+)?(?:company|organi[sz]ation|firm|practice|business))|\bno\s+longer\s+(?:with|at|works?\s+(?:at|for))\b`),
  /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s+has\s+left\s+(?:the\s+)?(?:company|organi[sz]ation|firm|practice|business)\b/, // a NAMED person (case matters here)
  // an acknowledgement in a machine's voice
  ci(String.raw`\b(?:a\s+member\s+of\s+(?:our|the)\s+(?:\w+\s+)?team|one\s+of\s+our\s+\w+|someone\s+(?:from|on)\s+our\s+(?:\w+\s+)?team)\s+will\s+(?:get\s+back|be\s+in\s+touch|respond|reply|contact|reach)\b`),
  ci(String.raw`\bwe\s+have\s+received\s+your\s+(?:message|e-?mail|request|inquiry|enquiry)\b|\byour\s+(?:message|e-?mail|request|inquiry|enquiry)\s+has\s+been\s+received\b`),
  ci(String.raw`\b(?:ticket|case|reference)\s*(?:#|no\.?|number)\s*\w*\d`),
  // somebody else is away, said in the voice of whoever answers for them: "Thank you for contacting Dr Patel's practice. Dr Patel is on leave until 12 January."
  ci(String.raw`^(?:(?:hi|hello|dear\s+\w+)[,!.\s]+)?thank(?:s| you)\s+for\s+(?:contacting|your\s+(?:e-?mail|message|enquiry|inquiry|call))[^.]{0,80}\.[^.]{0,120}\b(?:is|are|will\s+be)\s+(?:currently\s+)?(?:on\s+(?:annual\s+|sick\s+|maternity\s+|paternity\s+|parental\s+)?leave|on\s+(?:vacation|holiday)|out\s+of\s+(?:the\s+)?office|away)\s+(?:until|till|through|from|and)\b`),
  // other languages (the same notice rule applies)
  ci(String.raw`\bje\s+(?:suis|serai)\s+(?:actuellement\s+)?(?:absent(?:e)?|en\s+cong[ée]s?|en\s+vacances|hors\s+du\s+bureau)(?=\W|$)|\babsent(?:e)?\s+du\s+bureau\b`),
  ci(String.raw`\bich\s+bin\b[^\n]{0,70}?\b(?:nicht\s+im\s+b(?:ü|ue)ro|im\s+urlaub|abwesend|nicht\s+erreichbar)(?=\W|$)`),
  ci(String.raw`\b(?:estoy|estar[eé])\s+(?:fuera\s+de\s+la\s+oficina|fuera|de\s+vacaciones|ausente)\b`),
  ci(String.raw`\bsono\s+(?:fuori\s+(?:sede|ufficio)|in\s+ferie|assente)\b`),
  ci(String.raw`\bik\s+(?:ben|zit)\b[^\n]{0,50}?\b(?:niet\s+aanwezig|afwezig|met\s+verlof|op\s+vakantie|verlof)\b`),
  ci(String.raw`\bestou\s+(?:fora\s+do\s+escrit[óo]rio|de\s+f[ée]rias|ausente)\b`),
  ci(String.raw`\bjag\s+[äa]r\s+(?:tj[äa]nstledig|p[åa]\s+semester|borta)\b`),
  /不在办公室|不在公司|不在(?:办公)?室|外出中|休假中|休暇中/,
];

const BODY_WINDOW = 600;
const normalizeForFilter = (v: string): string => v.normalize("NFKC").replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();

const isRefusal = (words: string, body: string): boolean => {
  if (REFUSAL.test(body)) return true;
  if (SOFT_REFUSAL.test(body.slice(0, ABSENCE_CUE.exec(body)?.index ?? body.length))) return true;
  for (const line of words.split("\n")) {
    const l = normalizeForFilter(line);
    const at = ABSENCE_CUE.exec(l)?.index;
    if (SOFT_REFUSAL.test(l.slice(0, at ?? l.length))) return true;
    if (at !== undefined) break;
  }
  return false;
};

/**
 * Mail clients wrap a long "On <date> at <time>, <name> <address> wrote:" over two or three lines. The shared quote stripper reads
 * one line only, so the quoted email under it (with our own question in it) would be read as the writer's words and an out-of-office
 * would count as a reply. A date AND a time are required on the first line, so a person's own "On Monday..." is not cut.
 */
const WRAPPED_ATTRIBUTION = /^[ \t]*On\b[^\n]{0,200}\b20\d\d\b[^\n]{0,100}\b\d{1,2}[:.]\d{2}\b[^\n]{0,200}(?:\n[^\n]{0,200})?\n[^\n]{0,200}wrote:[ \t]*$/im;
const cutWrappedAttribution = (body: string): string => {
  const unix = body.replace(/\r\n/g, "\n");
  const m = WRAPPED_ATTRIBUTION.exec(unix);
  return m ? unix.slice(0, m.index) : unix;
};

/**
 * What the person wrote: the text above the quoted history. When nothing stands above it (a bottom-posted reply: the quote header, ">" lines, then the
 * answer), the unquoted lines after the quoted text begins. Without ">" lines the two cannot be told apart, so there is nothing of the person's own.
 */
const ownWords = (body: string): string => stripQuotedText(cutWrappedAttribution(body)) || belowQuote(body);

/** Where a mail client starts the earlier message in an HTML reply: a quote block, or the wrapper Gmail, Thunderbird, Yahoo or Outlook put around it. */
const HTML_QUOTE = /<blockquote|<[^<>]{0,300}(?:gmail_quote|moz-cite-prefix|yahoo_quoted|divRplyFwdMsg|appendonsend|mail-editor-reference-message-container|border-top:\s*solid\s+#)/i;

/** A real HTML tag or comment. An address in angle brackets, or "<5", is not one. */
const IS_HTML = /<(?:!--|\/?(?:!doctype|html|head|body|div|p|br|span|table|blockquote|a|b|i|u|em|strong|font|ul|ol|li|meta|style)(?=[\s/>]))/i;

/**
 * What the list owner's alert quotes: the person's own words. Everything from the first quoted part on is left out, then the quote headers
 * Smartlead's excerpt knows (several languages). Undefined when nothing stands above the quote: better no words than our own email shown as theirs.
 */
export const replyForAlert = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const at = raw.search(HTML_QUOTE);
  const top = at < 0 ? raw : raw.slice(0, at);
  // Plain text keeps its "<" and ">": only HTML has its tags taken out and its character references decoded.
  const body = IS_HTML.test(raw) ? replyBody(top) : top;
  return body ? replyExcerpt({ preview_text: body }) : undefined;
};

/** The unquoted lines after the first ">" line; nothing when there is none. Linear. */
function belowQuote(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const firstQuoted = lines.findIndex(l => l.trim().startsWith(">"));
  return firstQuoted < 0 ? "" : stripQuotedText(lines.slice(firstQuoted + 1).join("\n"));
}

/**
 * True when the message is an automatic reply or an out-of-office notice, by the rules in the comment above. Quoted history is not read; a message
 * with no words at all is NOT an auto-reply. (Run through the shared classifier's Lemlist mode: see the file header.)
 */
export function looksLikeLemlistAutoReply(subject: string | undefined, bodyText: string | undefined): boolean {
  const { core: s, prefixed } = cleanSubject(normalizeForFilter(subject ?? ""));
  if (s && !prefixed && SUBJECT_STRONG.some(p => p.test(s))) return true;
  const words = ownWords(bodyText ?? "");
  const body = normalizeForFilter(words);
  if (body && BODY_STRONG.some(p => p.test(body.slice(0, BODY_WINDOW)))) return true;
  if (isRefusal(words, body)) return false;
  const notice = body === "" || isNoticeLike(body);
  if (s && prefixed && SUBJECT_STRONG_BEHIND_PREFIX.some(p => p.test(s)) && (notice || opensAsNotice(body))) return true;
  if (s && notice && SUBJECT_WEAK.some(p => p.test(s))) return true;
  if (s && notice && !prefixed && GENERIC_NOTICE_SUBJECT.test(s)) return true;
  if (!body) return false;
  return isNoticeLike(body) && BODY_WEAK.some(p => p.test(body));
}

/**
 * The reasons a REPLY is dropped for what it says or who sent it. The activity feed the poll reads has no subject and no text, so the same reply
 * read back from it would pass every one of these checks: the activity is remembered as ignored instead (LemlistEventService.rememberIgnored).
 */
const IGNORED_REPLY_REASONS = new Set(["out_of_office", "empty_reply", "bounce", "third_party_reply", "no_campaign"]);

/** The activity id of a reply that parseLemlistEvent just dropped for one of those reasons, or undefined (not a reply, or dropped for another reason). */
export function ignoredReplyEventKey(body: unknown, reason: string): string | undefined {
  if (!isObj(body) || !IGNORED_REPLY_REASONS.has(reason) || kindOfLemlistType(typeof body.type === "string" ? body.type : "") !== "reply") return undefined;
  return typeof body._id === "string" && body._id.length > 0 && body._id.length <= 80 ? body._id : undefined;
}

/** How far from the activity a thread message may be dated and still be taken for it (Lemlist logs a reply up to 30 minutes late). */
export const INBOX_MATCH_WINDOW_MS = 30 * 60 * 1000;

export type InboxVerdict = "auto_reply" | "real" | "unusable";

/**
 * Reads a polled reply back from the contact's thread: the reply-type message dated closest to the activity (within INBOX_MATCH_WINDOW_MS) is run
 * through the same wording filter as a webhook reply. "unusable" (no reply message, none dated, none close enough, no activity time) means the caller
 * could not tell, and counts the reply: Lemlist itself classified it as a reply.
 */
export function verifyReplyAgainstInbox(messages: LemlistInboxMessage[], activityAtMs: number | undefined): { verdict: InboxVerdict; raw?: string } {
  if (activityAtMs === undefined || !Number.isFinite(activityAtMs)) return { verdict: "unusable" };
  let best: { message: LemlistInboxMessage; distance: number } | undefined;
  for (const m of messages) {
    if (!/repl/i.test(m.type) || m.at === undefined) continue;
    const distance = Math.abs(m.at - activityAtMs);
    if (distance <= INBOX_MATCH_WINDOW_MS && (!best || distance < best.distance)) best = { message: m, distance };
  }
  if (!best) return { verdict: "unusable" };
  const subject = text(best.message.subject, 300);
  const body = replyBody(best.message.body);
  if (classifyReply({ subject, bodyText: body, source: "lemlist", vendorAutoReply: looksLikeLemlistAutoReply(subject, body) }).cls === "auto_reply") return { verdict: "auto_reply" };
  // The words are shown to the owner, so they are handed back only when it is certain whose they are: the one email reply near this activity.
  // The thread holds every channel and campaign of the contact.
  const emailReplies = messages.filter(m => m.type === "emailsReplied" && m.at !== undefined && Math.abs(m.at - activityAtMs) <= INBOX_MATCH_WINDOW_MS);
  const certain = emailReplies.length === 1 && emailReplies[0] === best.message;
  return certain && best.message.body ? { verdict: "real", raw: best.message.body } : { verdict: "real" };
}

/**
 * @param body the delivery or activity row.
 * @param expectedType the event type the webhook URL was registered for; a body of another kind is not acted on.
 */
export function parseLemlistEvent(body: unknown, opts: { expectedType?: string; polled?: boolean } = {}): ParseResult {
  if (!isObj(body)) return { ok: false, reason: "not_an_object" };
  const type = typeof body.type === "string" ? body.type : "";
  if (type === "outOfOffice") return { ok: false, reason: "out_of_office" };
  const kind = kindOfLemlistType(type);
  if (!kind) return { ok: false, reason: "unhandled_type" };
  if (opts.expectedType !== undefined && kindOfLemlistType(opts.expectedType) !== kind) return { ok: false, reason: "type_mismatch" };
  const eventKey = typeof body._id === "string" && body._id.length <= 80 ? body._id : "";
  if (!eventKey) return { ok: false, reason: "no_event_id" };
  // A reply from someone other than the lead (a colleague answering the thread) is not the lead's reply, and Lemlist strips its campaign.
  if (kind === "reply" && body.isThirdPartyReply === true) return { ok: false, reason: "third_party_reply" };

  const rawEmail = [body.leadEmail, body.email, isObj(body.lead) && isObj(body.lead.variables) ? body.lead.variables.email : undefined, body.value]
    .find(v => typeof v === "string" && EMAIL.test(v.trim()));
  if (typeof rawEmail !== "string") {
    const looksLikeAddress = [body.leadEmail, body.email, isObj(body.lead) && isObj(body.lead.variables) ? body.lead.variables.email : undefined, body.value].some(v => typeof v === "string" && v.includes("@"));
    return { ok: false, reason: looksLikeAddress ? "invalid_email" : "no_email" };
  }
  const email = rawEmail.trim().toLowerCase();

  const campaignId = typeof body.campaignId === "string" && LEMLIST_ID.test(body.campaignId) ? body.campaignId : undefined;
  // A campaign event without its campaign cannot be tied to a push; an unsubscribe can (it is account wide).
  if (!campaignId && kind !== "unsubscribe") return { ok: false, reason: "no_campaign" };

  const subject = oneLine(body.subject, 300);
  const event: LemlistEvent = {
    kind,
    eventKey,
    type,
    email,
    ...(campaignId ? { campaignId } : {}),
    ...(oneLine(body.campaignName, 200) ? { campaignName: oneLine(body.campaignName, 200) } : {}),
    ...(typeof body.leadId === "string" && LEMLIST_ID.test(body.leadId) ? { leadId: body.leadId } : {}),
    ...(typeof body.contactId === "string" && LEMLIST_ID.test(body.contactId) ? { contactId: body.contactId } : {}),
    ...(typeof body.createdAt === "string" && !Number.isNaN(Date.parse(body.createdAt)) ? { occurredAt: new Date(body.createdAt).toISOString() } : {}),
    ...(subject ? { subject } : {}),
    ...(opts.polled ? { polled: true } : {}),
  };

  if (kind === "reply") {
    const raw = body.text ?? body.textBody ?? body.body ?? body.message ?? body.html;
    const bodyText = replyBody(raw);
    // The shared classifier in its Lemlist mode: Lemlist's own wording filter, then the sender (a mail-daemon address is a bounce, not a person). Its other
    // text rules are not used. A calendar answer is never dropped for its wording (owner decision D7).
    const { cls } = classifyReply({ from: email, subject, bodyText, source: "lemlist", vendorAutoReply: looksLikeLemlistAutoReply(subject, bodyText) });
    if (cls === "auto_reply") return { ok: false, reason: "out_of_office" };
    if (cls === "bounce") return { ok: false, reason: "bounce" };
    // Only quoted history ("> ..." lines, "On ... wrote:"): nothing of the person's own. No text at all is a reply (see above).
    if (bodyText && !stripQuotedText(bodyText) && !ownWords(bodyText)) return { ok: false, reason: "empty_reply" };
    event.replyClass = "human_reply";
    if (bodyText) {
      event.replyText = bodyText;
      event.replyWords = replyForAlert(raw) ?? "";
    }
  }
  return { ok: true, event };
}
