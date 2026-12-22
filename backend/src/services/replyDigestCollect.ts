/**
 * What the daily reply digest shows: read from what the product already records (no new reply detector). See the design notes in replyDigestService.ts.
 *
 * v1 reads sequence enrollment exits only (AW-SequenceEnrollments, the userId-nextSendAt-index of each member): replied / engagement / bounced /
 * unsubscribed, the stop's kind and the exit's cause in exitCause. Replies to one-off emails, Smartlead and Lemlist campaigns are not included (the email
 * says so), and no count of emails sent is shown (the sent-message ledger is best effort and also holds non-outreach mail).
 *
 *   finding the exits   an exit leaves nextSendAt as it was, so a lead who replied between steps keeps a FUTURE next-step time: the query puts no bound on
 *                       nextSendAt and filters on completedAt in the period
 *   reply or open       an exit on a person's reply records exitCause { cause: 'reply' } (dripEngagementExit.replyExitCause), one on an open or a click
 *                       { cause: 'open' | 'click' } (shown as activity). An older `engagement` exit without a cause is a reply when the sequence ends on replies only; otherwise it may have been an open or a click and is shown as "Replied or
 *                       engaged", under needs your attention, never hidden
 *   reply text          read from the mailbox for display only: the newest message from the lead, in the conversation of the enrollment's last mailbox email,
 *                       that the existing classifier counts as a person's; quoted history removed, cut short, links defanged (replyDigestEmail.defangLinks).
 *                       Shown only to the mailbox's owner and to org owners and admins (replyDigestService)
 *
 * Everything outside is injected (CollectDeps), so the rules here run in tests without AWS or a mailbox.
 */
import AWS from 'aws-sdk';
import { classifyReply, NOT_A_REPLY, ownText } from './dripInboundReplyClassifier';
import { plainMailbox } from './strictAddress';
import type { DigestAccount } from './replyDigestConfig';

export type DigestCategory = 'replied' | 'not_interested' | 'replied_or_engaged' | 'asked_to_stop' | 'unsubscribed' | 'bounced' | 'engaged';
/** Needs your attention: a person wrote back (or, on an older record, may have). The rest is activity, for information. */
export const NEEDS_ATTENTION: ReadonlySet<DigestCategory> = new Set(['replied', 'not_interested', 'replied_or_engaged']);
/** When one lead has several outcomes in a period, the one shown (strongest first). */
const PRIORITY: DigestCategory[] = ['asked_to_stop', 'unsubscribed', 'bounced', 'not_interested', 'replied', 'replied_or_engaged', 'engaged'];
/** The outcomes whose reply text is worth reading. */
const WITH_REPLY_TEXT: ReadonlySet<DigestCategory> = new Set(['replied', 'not_interested', 'replied_or_engaged', 'asked_to_stop']);

export interface DigestItem {
  category: DigestCategory;
  /** When it was recorded (ISO). */
  at: string;
  /** The sequence owner: whose outreach (and whose mailbox) it was. They always see it, with the reply text. */
  ownerUserId: string;
  listId?: string;
  leadId?: string;
  /** The owner of the lead's list: who else may see it is decided by that list's sharing. */
  listOwnerId?: string;
  leadName: string;
  leadEmail?: string;
  company?: string;
  /** Sequence names. */
  sequences: string[];
  mailbox?: string;
  channel: 'email' | 'linkedin';
  /** The person's own words, cleaned, cut and defanged; absent when they could not be read. Each recipient's copy keeps it only when they may read it. */
  snippet?: string;
  /** Set on a recipient's copy when there is reply text they may not read (it came into another member's mailbox). */
  snippetHidden?: boolean;
  /** For the reply text lookup only. */
  source: { kind: 'enrollment'; enrollment: EnrollmentRow };
}

export interface CollectedDigest {
  items: DigestItem[];
  /** A read hit a cap or failed: some activity may be missing (the email says so). */
  truncated: boolean;
}

export interface EnrollmentRow {
  enrollmentId: string; sequenceId: string; userId: string; listId: string; leadId: string; leadEmail?: string;
  status?: string; exitReason?: string; completedAt?: string; exitCause?: { stopKind?: string; cause?: string; channel?: string };
  emailSends?: Array<{ provider: string; accountId?: string; messageId: string; threadId?: string; correlationId?: string; to: string }>;
  linkedInReplyAt?: string;
}

export interface CollectDeps {
  queryExitedEnrollments(userId: string, sinceIso: string, untilIso: string): Promise<{ rows: EnrollmentRow[]; truncated: boolean }>;
  getSequence(sequenceId: string): Promise<{ name?: string; exitConditions?: { onEmailEngagement?: string[] } } | null>;
  getLead(listId: string, leadId: string): Promise<Record<string, any> | null>;
  getList(listId: string): Promise<{ userId?: string; listId?: string } | null>;
  /** The newest person's reply in this enrollment's last mailbox conversation, raw body; null when none can be read. */
  enrollmentReplyText(row: EnrollmentRow): Promise<string | null>;
}

export const SNIPPET_FETCHES_MAX = 25;
export const SNIPPET_TIMEOUT_MS = 8_000;
export const SNIPPET_BUDGET_MS = 60_000;
export const SNIPPET_CHARS = 280;
export const SNIPPET_LINES = 4;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const leadName = (lead: Record<string, any> | null | undefined): string => [str(lead?.firstName), str(lead?.lastName)].filter(Boolean).join(' ');

/**
 * Links in a contact's words, made inert: mail programs turn a bare address into a link even in plain text, so the digest never shows one that works.
 * `https://` becomes `hxxps://` and the dots of anything that looks like a domain become `[.]` (example[.]com).
 */
export function defangLinks(text: string): string {
  return text
    .replace(/(h)(t)(t)(p)(s?):\/\//gi, (_m, h, _t1, _t2, p, s) => `${h}xx${p}${s}://`)
    // Anything shaped like a domain, in any script, with any of the dots a mail program accepts (. 。 ． ｡), even right after an underscore.
    .replace(/(?<![\p{L}\p{N}-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?[.。．｡])+\p{L}[\p{L}\p{N}-]{1,62}(?![\p{L}\p{N}])/gu, (domain) => domain.replace(/[.。．｡]/g, '[.]'))
    // A bare IPv4 address.
    .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g, (ip) => ip.replace(/\./g, '[.]'));
}

/**
 * What a finished enrollment says about its lead, or null when its exit is not one the digest reports (completed, manual, ...). `sequence`: null when it
 * could not be read.
 */
export function categoryOfExit(row: EnrollmentRow, sequence: { exitConditions?: { onEmailEngagement?: string[] } } | null): DigestCategory | null {
  const kind = row.exitCause?.stopKind;
  const stopCategory = kind === 'asked_to_stop' || kind === 'not_interested' || kind === 'replied' ? kind : kind ? 'asked_to_stop' : null; // an unknown kind is the strongest, as the store reads it
  switch (row.exitReason) {
    case 'bounced': return 'bounced';
    case 'unsubscribed': return 'unsubscribed';
    case 'replied': return stopCategory ?? 'replied';
    case 'engagement': {
      if (stopCategory) return stopCategory;
      const cause = row.exitCause?.cause;
      if (cause === 'reply' || cause === 'reply_rule' || row.linkedInReplyAt) return 'replied';
      if (cause === 'open' || cause === 'click') return 'engaged';
      // An exit recorded before causes were (every exit since records one): a reply when the sequence ends on replies only. One that also ends on an open or a
      // click (or whose settings cannot be read) may have ended on either, and is shown as such, under needs your attention.
      if (!sequence) return 'replied_or_engaged';
      const onOpenOrClick = (sequence.exitConditions?.onEmailEngagement ?? []).some((e) => e === 'opened' || e === 'clicked');
      return onOpenOrClick ? 'replied_or_engaged' : 'replied';
    }
    default: return null;
  }
}

const mailboxOf = (row: EnrollmentRow): string | undefined => {
  const sends = (row.emailSends ?? []).filter((s) => s?.provider === 'gmail' || s?.provider === 'outlook');
  const last = sends[sends.length - 1];
  if (!last) return undefined;
  if (last.accountId && /^[^\s@<>"]+@[^\s@<>"]+$/.test(last.accountId)) return last.accountId;
  return last.provider === 'outlook' ? 'your Outlook mailbox' : 'your Gmail mailbox';
};

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Everything the digest shows for this account in [since, until). Per lead, one item (the strongest outcome); reply text read for the newest replies, within
 * SNIPPET_FETCHES_MAX fetches, SNIPPET_TIMEOUT_MS each and SNIPPET_BUDGET_MS in all. Reads that fail are logged and leave that part out (the digest says some may be
 * missing); they never stop the digest.
 */
export async function collectDigest(
  account: DigestAccount, sinceMs: number, untilMs: number, deps: CollectDeps, now: () => number = Date.now,
  /** Whose replies' text is worth reading: someone who will see it gets the digest (its owner, or an owner or admin). Default: everyone's. */
  textWanted: (ownerUserId: string) => boolean = () => true,
): Promise<CollectedDigest> {
  const since = new Date(sinceMs).toISOString();
  const until = new Date(untilMs).toISOString();
  let truncated = false;
  const byLead = new Map<string, DigestItem>();
  const sequenceCache = new Map<string, Promise<Awaited<ReturnType<CollectDeps['getSequence']>>>>();
  const listCache = new Map<string, Promise<Awaited<ReturnType<CollectDeps['getList']>>>>();
  const seq = (id: string) => { if (!sequenceCache.has(id)) sequenceCache.set(id, deps.getSequence(id).catch(() => null)); return sequenceCache.get(id)!; };
  const list = (id: string) => { if (!listCache.has(id)) listCache.set(id, deps.getList(id).catch(() => null)); return listCache.get(id)!; };

  const add = (item: DigestItem, key: string) => {
    const was = byLead.get(key);
    if (!was) { byLead.set(key, item); return; }
    const sequences = [...new Set([...was.sequences, ...item.sequences])];
    const keep = PRIORITY.indexOf(item.category) < PRIORITY.indexOf(was.category) ? item : was;
    byLead.set(key, { ...keep, sequences, at: was.at > item.at ? was.at : item.at });
  };

  for (const userId of account.members.keys()) {
    let rows: EnrollmentRow[] = [];
    try {
      const res = await deps.queryExitedEnrollments(userId, since, until);
      rows = res.rows;
      truncated ||= res.truncated;
    } catch (err) {
      truncated = true;
      console.warn('[replyDigest] could not read finished enrollments:', (err as Error)?.name);
      continue;
    }
    for (const row of rows) {
      if (!row?.completedAt || row.completedAt < since || row.completedAt >= until || row.userId !== userId) continue;
      const sequence = await seq(row.sequenceId);
      const category = categoryOfExit(row, sequence);
      if (!category) continue;
      const lead = await deps.getLead(row.listId, row.leadId).catch(() => null);
      const owner = (await list(row.listId))?.userId;
      const linkedInReply = !!row.linkedInReplyAt || row.exitCause?.channel === 'linkedin';
      const channel = linkedInReply ? 'linkedin' : 'email';
      add({
        category, at: row.completedAt, ownerUserId: userId, listId: row.listId, leadId: row.leadId, listOwnerId: owner,
        leadName: leadName(lead), leadEmail: str(lead?.email) || (str(row.leadEmail).includes('@') ? str(row.leadEmail) : undefined), company: str(lead?.company) || undefined,
        sequences: sequence?.name ? [sequence.name] : [], mailbox: mailboxOf(row), channel, source: { kind: 'enrollment', enrollment: row },
      }, `${userId}|${row.listId}|${row.leadId}`); // one item per lead per member: a teammate's bounce never hides a reply to someone else's sequence
    }
  }

  const items = [...byLead.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  // Reply text for the newest replies.
  const started = now();
  let fetches = 0;
  const { shownReply } = await import('./smartleadReplyAlertEmail');
  for (const item of items) {
    if (!WITH_REPLY_TEXT.has(item.category) || item.channel !== 'email' || !item.mailbox) continue; // only a connected mailbox's conversation can be read
    if (!textWanted(item.ownerUserId)) continue; // nobody who gets this digest may read it: the mailbox is not read
    if (fetches >= SNIPPET_FETCHES_MAX || now() - started > SNIPPET_BUDGET_MS) break;
    fetches++;
    try {
      const raw = await withTimeout(deps.enrollmentReplyText(item.source.enrollment), SNIPPET_TIMEOUT_MS);
      const shown = raw ? shownReply(ownText(raw), SNIPPET_CHARS, SNIPPET_LINES) : '';
      if (shown) {
        item.snippet = defangLinks(shown);
        // A person's reply is in the conversation: an older exit that could have been an open or a click was this reply.
        if (item.category === 'replied_or_engaged') item.category = 'replied';
      }
    } catch (err) {
      console.warn('[replyDigest] could not read a reply text:', (err as Error)?.name);
    }
  }
  return { items, truncated };
}

/** Whether this recipient may see the item: their own outreach, or a lead on a list they may read. */
export async function visibleTo(item: DigestItem, recipientUserId: string, canReadList: (userId: string, listOwnerId: string, listId: string) => Promise<boolean>): Promise<boolean> {
  if (item.ownerUserId === recipientUserId) return true;
  if (!item.listId || !item.listOwnerId) return false;
  return canReadList(recipientUserId, item.listOwnerId, item.listId).catch(() => false);
}

// ─── The real reads ─────────────────────────────────────────────────────

const PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENROLLMENTS_TABLE = `${PREFIX}AW-SequenceEnrollments`;
const MAX_PAGES = 100;
let dynamo: AWS.DynamoDB.DocumentClient | null = null;
const client = () => (dynamo ??= new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2', maxRetries: 2, httpOptions: { connectTimeout: 2000, timeout: 10_000 } }));

/**
 * The query itself, exported for its test: the member's whole partition of the index, NO bound on nextSendAt, filtered on completedAt. An exit does not
 * change nextSendAt, so it is the step that was due next when the lead replied, bounced or unsubscribed: often in the future, and in the past by however long
 * the enrollment waited (a paused sequence ended later by the LinkedIn reply watch). Read cost grows with the member's enrollments; capped by MAX_PAGES (the
 * digest then says it may be incomplete).
 */
export function exitedEnrollmentsQuery(userId: string, sinceIso: string, untilIso: string): AWS.DynamoDB.DocumentClient.QueryInput {
  return {
    TableName: ENROLLMENTS_TABLE, IndexName: 'userId-nextSendAt-index',
    KeyConditionExpression: 'userId = :u',
    FilterExpression: 'completedAt >= :s AND completedAt < :e AND exitReason IN (:r1, :r2, :r3, :r4)',
    ProjectionExpression: 'enrollmentId, sequenceId, userId, listId, leadId, leadEmail, #st, exitReason, completedAt, exitCause, emailSends, linkedInReplyAt',
    ExpressionAttributeNames: { '#st': 'status' },
    ExpressionAttributeValues: { ':u': userId, ':s': sinceIso, ':e': untilIso, ':r1': 'replied', ':r2': 'engagement', ':r3': 'bounced', ':r4': 'unsubscribed' },
  };
}

export async function queryExitedEnrollments(userId: string, sinceIso: string, untilIso: string, query: (input: AWS.DynamoDB.DocumentClient.QueryInput) => Promise<AWS.DynamoDB.DocumentClient.QueryOutput> = (input) => client().query(input).promise()): Promise<{ rows: EnrollmentRow[]; truncated: boolean }> {
  const rows: EnrollmentRow[] = [];
  let start: AWS.DynamoDB.DocumentClient.Key | undefined;
  let pages = 0;
  do {
    const page = await query({ ...exitedEnrollmentsQuery(userId, sinceIso, untilIso), ...(start ? { ExclusiveStartKey: start } : {}) });
    rows.push(...((page.Items ?? []) as EnrollmentRow[]));
    start = page.LastEvaluatedKey;
  } while (start && ++pages < MAX_PAGES);
  return { rows, truncated: !!start };
}

/** The newest message from the lead in the conversation of the enrollment's last mailbox email that the classifier counts as a person's reply. */
async function enrollmentReplyText(row: EnrollmentRow): Promise<string | null> {
  const sends = (row.emailSends ?? []).filter((s) => (s?.provider === 'gmail' || s?.provider === 'outlook') && s.accountId);
  const send = sends[sends.length - 1];
  const lead = send ? plainMailbox(send.to)?.toLowerCase() : null;
  if (!send || !lead) return null;
  const { bootstrapEmailProviders, getEmailProvider } = await import('./emailProviderService');
  await bootstrapEmailProviders();
  const provider = getEmailProvider(send.provider);
  if (!provider.getSentThread) return null;
  const thread = await provider.getSentThread(row.userId, send.accountId!, send);
  const replies = thread
    .filter((m) => !m.fromMailbox && plainMailbox(m.from)?.toLowerCase() === lead)
    .filter((m) => !NOT_A_REPLY.has(classifyReply({ headers: m.headers, from: m.from, subject: m.subject, bodyText: m.bodyText }).cls))
    .sort((a, b) => String(b.receivedAt ?? '').localeCompare(String(a.receivedAt ?? '')));
  return replies[0]?.bodyText ?? null;
}

/** The reads used in production. */
export async function realCollectDeps(): Promise<CollectDeps> {
  const { crmDb } = await import('./db');
  const { dripSequenceDb } = await import('./dripSequenceDb');
  return {
    queryExitedEnrollments: (userId, since, until) => queryExitedEnrollments(userId, since, until),
    getSequence: async (id) => (await dripSequenceDb.getSequence(id)) as any,
    getLead: async (listId, leadId) => (await crmDb.getLeadById(listId, leadId)) as any,
    getList: async (listId) => (await crmDb.getLeadListById(listId)) as any,
    enrollmentReplyText,
  };
}
