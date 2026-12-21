/**
 * ENG-3401: reads the replies a connected Gmail mailbox received and finds the people who answered an email it sent with a request to stop. Runs beside the bounce sweep
 * (cron/gmailBounceMonitorCron). What counts as proof and as a request is decided in optOutReply; here: the reply cites an email THIS mailbox sent (exact Message-ID, SENT label) and its
 * author is a recipient of that email. The headers are read first; the body is fetched only for a reply that passed every other check. Mode `detect` only counts.
 * With `stopMode` (setting `reply_stops_outreach_mode`) the same pass also looks at every reply that answers an email recorded as our outreach (outreachStopStore, by its Gmail id): only the
 * email actually answered (In-Reply-To, or the last References id when that is missing) counts, never an older one of the conversation. Whatever the reply says, the person is kept out of
 * automated outreach (outreachStop); a bare "stop" is a request to stop there. Whether the email was outreach is looked up only after the request-to-stop marking above,
 * in its own try: a failure there never holds up do-not-contact. This pass runs whenever either setting is detect or mark (gmailBounceMonitorCron), so with the
 * stop setting on it reads replies even when `reply_opt_out_mode` is off.
 * Logs carry counts and Gmail message ids, never an address or text.
 */
import { suppressAddress } from './bounceSuppression';
import type { IEmailService, ThreadMessage } from './emailProviderService';
import { isAbsenceNotice, isPersonalMail, isSenderAuthenticated, readOptOut, readOutreachReply, senderOf } from './optOutReply';
import { markOutreachStop } from './outreachStop';
import { isOutreachSent } from './outreachStopStore';
import { CLASSIFIER_VERSION } from './dripInboundReplyClassifier';
import type { ReplyOptOutMode } from './replyOptOutMode';

export interface GmailOptOutSweepResult {
  /** New messages whose headers were read. */
  scanned: number;
  /** Authenticated replies, by a recipient, to an email this mailbox sent. */
  replies: number;
  /** Replies that are a request to stop. */
  optOuts: number;
  /** Replies with opt-out words that were not understood as a request: left for a person. */
  unclear: number;
  /** Leads marked do-not-contact (mode `mark` only). */
  flagged: number;
  /** Messages whose reading or marking failed: looked at again by the next run. */
  failed: number;
  /** The rest only with a `stopMode`. Replies by a person to an email that was our outreach... */
  outreachReplies?: number;
  /** ...of which a request to stop, or clearly not interested. */
  stops?: number;
  notInterested?: number;
  /** Leads marked as kept out of automated outreach (`stopMode` mark only). */
  stopped?: number;
  /** Every message of the window was looked at. */
  complete?: boolean;
}

type Provider = Pick<IEmailService, 'listInboundHeaders' | 'getInboundMessage' | 'getSentRecipients'>;

/** The most new messages one pass looks at. */
const MAX_MESSAGES = 100;
const SEEN_LIMIT = 50_000;
/** A reply may be ahead of the Sent search index: one that cites an email not found yet is looked at again until it is this old. */
const YOUNG_MS = 30 * 60 * 1000;

/** The Message-IDs a reply cites, the one it answers first. */
export const citedMessageIds = (m: Pick<ThreadMessage, 'headers'>): string[] => {
  const raw = [m.headers['in-reply-to'] ?? '', m.headers['references'] ?? ''].map((v) => [v].flat().join(' ').slice(0, 8000)).join(' ');
  return [...new Set([...raw.matchAll(/<([^<>\s]{1,300})>/g)].map((r) => r[1]))].slice(0, 5);
};

/** The Message-ID of the email a message answers: its In-Reply-To, or the last id of its References when In-Reply-To is missing. Null when it cites none. */
export const answeredMessageId = (m: Pick<ThreadMessage, 'headers'>): string | null => {
  const text = (name: string) => [m.headers[name] ?? ''].flat().join(' ');
  const ids = (t: string) => [...t.matchAll(/<([^<>\s]{1,300})>/g)].map((r) => r[1]);
  const inReplyTo = ids(text('in-reply-to').slice(0, 8000));
  if (inReplyTo.length > 0) return inReplyTo[0];
  const refs = ids(text('references').slice(-8000)); // the end of a long References is the newest
  return refs.length > 0 ? refs[refs.length - 1] : null;
};

export async function sweepGmailOptOuts(
  userId: string,
  accountId: string,
  provider: Provider,
  opts: { after: Date; mode: ReplyOptOutMode; stopMode?: ReplyOptOutMode; seen: Set<string>; max?: number; /** No new message is begun after this time (ms). */ deadline?: number },
): Promise<GmailOptOutSweepResult> {
  const result: GmailOptOutSweepResult = { scanned: 0, replies: 0, optOuts: 0, unclear: 0, flagged: 0, failed: 0 };
  const stopMode = opts.stopMode ?? 'off';
  const outreach = { replies: 0, stops: 0, notInterested: 0, stopped: 0 };
  let complete = true;
  if (!provider.listInboundHeaders || !provider.getInboundMessage || !provider.getSentRecipients) return result;
  // The modes are part of the key: what `detect` only counted is read again after a switch to `mark`.
  const keyOf = (id: string) => `${opts.mode}/${stopMode}|${userId}|${accountId}|${id}`;
  const cut = { value: false };
  const inbound = await provider.listInboundHeaders(userId, accountId, { after: opts.after, max: opts.max ?? MAX_MESSAGES, skip: (id) => opts.seen.has(keyOf(id)), cut });
  if (cut.value || inbound.length >= (opts.max ?? MAX_MESSAGES)) complete = false; // the listing did not reach the start of the window
  for (const head of inbound) {
    if (opts.deadline !== undefined && Date.now() > opts.deadline) { complete = false; break; }
    result.scanned++;
    try {
      const refs = citedMessageIds(head);
      const sender = senderOf(head);
      if (refs.length === 0 || !sender || !isPersonalMail(head) || !isSenderAuthenticated(head.authenticationResults, sender)) { opts.seen.add(keyOf(head.id)); continue; }

      let foundSent = false;
      let isRecipient = false;
      const answered = answeredMessageId(head);
      type Sent = Awaited<ReturnType<NonNullable<Provider['getSentRecipients']>>>;
      let answeredSent: Sent | undefined; // undefined: not read yet
      for (const ref of refs) { // the opt-out proof: any email of the conversation this mailbox sent to them (unchanged)
        const sent = await provider.getSentRecipients(userId, accountId, ref);
        if (ref === answered) answeredSent = sent;
        if (!sent) continue;
        foundSent = true;
        if (!sent.recipients.includes(sender)) continue;
        isRecipient = true;
        break;
      }
      // The email answered, sent to them: it may be our outreach (looked up after the opt-out below). Only with the stop setting at mark is it read when the
      // loop above did not (a reply citing more than five ids): in off and detect the Gmail reads, the retry flag and what is skipped stay exactly as before.
      let answeredToThem: NonNullable<Sent> | null = null;
      if (stopMode === 'mark' && answered && answeredSent === undefined) {
        answeredSent = await provider.getSentRecipients(userId, accountId, answered);
        if (answeredSent) foundSent = true;
      }
      if (stopMode !== 'off' && answeredSent && answeredSent.recipients.includes(sender)) answeredToThem = answeredSent;
      if (!isRecipient && !answeredToThem) {
        const young = !foundSent && Date.now() - (Date.parse(head.receivedAt ?? '') || 0) < YOUNG_MS;
        if (!young) opts.seen.add(keyOf(head.id));
        continue;
      }

      const reply = await provider.getInboundMessage(userId, accountId, head.id);
      if (reply.id !== head.id || senderOf(reply) !== sender || !isPersonalMail(reply)) { opts.seen.add(keyOf(head.id)); continue; }
      result.replies++;
      // The opt-out reading keeps its own proof (a recipient of an email of the conversation among the first five ids), exactly as before.
      const reading = opts.mode === 'off' || !isRecipient ? 'none' : readOptOut(reply.bodyText, reply.from);
      if (reading === 'unclear') result.unclear++;
      if (reading === 'opt_out') {
        result.optOuts++;
        if (opts.mode === 'mark') {
          const { flagged, failed } = await suppressAddress({ userId }, sender, {
            reason: 'opted-out', note: `Asked to unsubscribe in a reply to an email sent from a connected Gmail mailbox (message ${reply.id})`, askedAt: reply.receivedAt,
          });
          result.flagged += flagged;
          if (failed > 0) { result.failed++; continue; } // not remembered: the next run tries again
        }
      }
      let ourOutreach: { subject: string } | null = null;
      if (answeredToThem) {
        try {
          if (await isOutreachSent(accountId, answeredToThem.id, sender)) ourOutreach = answeredToThem;
        } catch (error) {
          console.error(`[gmailOptOutSweep] message ${head.id} of user ${userId}: could not tell whether it answers outreach:`, (error as Error).name);
          if (stopMode === 'mark') { result.failed++; continue; } // not remembered: read again; in detect it was only to be counted
        }
      }
      if (ourOutreach && !isAbsenceNotice(reply.subject, ourOutreach.subject)) {
        const answer = readOutreachReply(reply.bodyText, reply.from);
        reportReplyToHubSpot(userId, accountId, sender, reply, readOptOut(reply.bodyText, reply.from) === 'opt_out' || answer === 'stop');
        outreach.replies++;
        if (answer === 'stop') outreach.stops++;
        if (answer === 'not_interested') outreach.notInterested++;
        const doNotContact = opts.mode === 'mark' && answer === 'stop';
        if (stopMode === 'mark') {
          let failed = 0;
          if (doNotContact && reading !== 'opt_out') { // a clear request was just marked above
            const r = await suppressAddress({ userId }, sender, { reason: 'opted-out', note: `Asked to stop in a reply to an outreach email sent from a connected Gmail mailbox (message ${reply.id})`, askedAt: reply.receivedAt });
            result.flagged += r.flagged;
            failed = r.failed;
          }
          if (failed === 0) {
            // B1-S: a request to stop is kept as asked_to_stop, whatever reply_opt_out_mode says, and also after do-not-contact was written (it marks the owner's rows only; the stop
            // row covers the organisation, as a plain reply's does); the row keeps the mailbox the reply came into.
            const r = await markOutreachStop(userId, sender, {
              receivedAt: reply.receivedAt, kind: answer === 'other' ? 'replied' : answer === 'stop' ? 'asked_to_stop' : 'not_interested', replyId: reply.id,
              channel: 'gmail', viaAccount: accountId, classifierVersion: CLASSIFIER_VERSION,
            });
            outreach.stopped += r.stopped;
            failed = r.failed;
          }
          if (failed > 0) { result.failed++; continue; }
        }
      }
      opts.seen.add(keyOf(head.id));
    } catch (error) {
      result.failed++;
      console.error(`[gmailOptOutSweep] message ${head.id} of user ${userId}:`, (error as Error).name);
    }
  }
  for (const key of opts.seen) { if (opts.seen.size <= SEEN_LIMIT) break; opts.seen.delete(key); } // oldest first
  if (stopMode !== 'off') Object.assign(result, { outreachReplies: outreach.replies, stops: outreach.stops, notInterested: outreach.notInterested, stopped: outreach.stopped, complete: complete && result.failed === 0 });
  return result;
}

/**
 * HubSpot activity sync: a reply to an email recorded as outreach is reported, after the fact. Fire-and-forget: returns at once, never throws, and the
 * sweep never waits on it. One event per reply (its Gmail id): read again by a later sweep, it is not logged twice.
 */
function reportReplyToHubSpot(userId: string, accountId: string, sender: string, reply: { id: string; subject: string; bodyText: string; receivedAt?: string }, askedToStop: boolean): void {
  try {
    void import('./hubspotActivitySync').then(({ notifyHubSpotActivity }) => notifyHubSpotActivity({
      kind: 'replied', userId, addresses: [sender], dedupeKey: `reply:gmail:${reply.id}`,
      ...(reply.receivedAt ? { at: reply.receivedAt } : {}), subject: reply.subject, text: reply.bodyText,
      ...(accountId.includes('@') ? { mailbox: accountId } : {}),
      ...(askedToStop ? { askedToStop: true } : {}),
    })).catch(() => undefined);
  } catch {
    // never reaches the sweep
  }
}
