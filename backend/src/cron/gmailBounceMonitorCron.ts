/**
 * Gmail bounce monitor (ENG-3401 / ENG-2981). Resend's webhook and the Outlook monitor mark a bounced lead do-not-contact; a bounce of an email sent directly from a
 * connected Gmail mailbox used to be read by nobody. Every run scans each connected Gmail mailbox with read access for the delivery-failure notices of the last
 * WINDOW_MS and lets sweepGmailBounces decide (see there for what marks a lead). Nothing is stored: the windows overlap and the marking is idempotent.
 * Read-only on the mailbox. A failure on one account never stops the others.
 *
 * When the notices of every mailbox are done, the same run reads the replies of the last WINDOW_MS for requests to unsubscribe (sweepGmailOptOuts; setting `reply_opt_out_mode`: off,
 * detect, mark) and for replies to our outreach (setting `reply_stops_outreach_mode`, the same values). That pass has its own guard, time limit and error handling: however slow it is and whatever happens in it, the bounce pass runs as before.
 */
import { userDb } from '../services/db';
import { gmailService } from '../services/gmailService';
import { sweepGmailBounces } from '../services/gmailBounceSweep';
import { sweepGmailOptOuts } from '../services/gmailOptOutSweep';
import { getReplyOptOutMode, getReplyStopMode, getReplyStopModeForUsers, markScopesListed, ReplyStopScopesUnreadableError, type ReplyOptOutMode } from '../services/replyOptOutMode';
import { isEvaluationUser } from '../services/evaluationPolicy';
import { isCronEnabled } from '../utils/instanceState';

const TAG = '[gmailBounceMonitorCron]';
/** Notices of the last four hours; the run interval is 15 minutes, so every notice is looked at many times and the marking must be (and is) idempotent. */
export const GMAIL_BOUNCE_WINDOW_MS = 4 * 60 * 60 * 1000;
const READ_SCOPE = /gmail\.readonly|gmail\.modify|mail\.google\.com/;
const seen = new Set<string>();
let running = false; // a slow mailbox must not let runs pile up
/** One mailbox gets this long per run: a hung Gmail call must not stop the monitor for every mailbox until the server restarts. */
const ACCOUNT_TIMEOUT_MS = 3 * 60 * 1000;
/** Mailboxes whose sweep is still running (a timed-out sweep is not cancelled): they are skipped until it ends, so a hung mailbox never collects a second sweep. */
const inFlight = new Set<string>();
const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s`)), ms);
  work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

const seenReplies = new Set<string>();
const optOutInFlight = new Set<string>();
/** The opt-out pass begins no new message after this much time in one mailbox, well before ACCOUNT_TIMEOUT_MS gives the mailbox up. */
const OPT_OUT_BUDGET_MS = 2 * 60 * 1000;

/**
 * While replies stop outreach (`mark`), a mailbox is read back to its last complete reading, or this far when there is none (the server restarted, the mailbox was disconnected, the
 * setting was just switched on), so that a reply is not lost because nobody was reading.
 */
export const REPLY_CATCH_UP_MS = 3 * 24 * 60 * 60 * 1000;
const lastComplete = new Map<string, number>();

let optOutRunning = false;

/**
 * The two settings. With `userId`, the stop mode for that mailbox owner's scopes (CAN, temporary: `reply_stops_outreach_mark_scopes`); without, the global one.
 * `anyListed`: some scope is listed, so a pass whose global settings are both off still reads the mailboxes of listed owners.
 */
const readModes = async (userId?: string): Promise<{ mode: ReplyOptOutMode; stopMode: ReplyOptOutMode; anyListed: boolean }> => {
  const [mode, stopMode, anyListed] = await withTimeout(Promise.all([getReplyOptOutMode(), userId ? getReplyStopModeForUsers([userId]) : getReplyStopMode(), markScopesListed()]), 30 * 1000);
  return { mode, stopMode: stopMode === 'unknown' ? 'off' : stopMode, anyListed };
};

interface Mailbox { userId: string; accountId: string }

/** The replies of every mailbox whose notices could be read. Never throws. The log carries counts, never an address or text. */
async function runOptOutPass(mailboxes: Mailbox[], now: Date): Promise<void> {
  if (optOutRunning || mailboxes.length === 0) return;
  optOutRunning = true;
  const totals = { scanned: 0, replies: 0, optOuts: 0, unclear: 0, flagged: 0, failed: 0, outreachReplies: 0, stops: 0, notInterested: 0, stopped: 0 };
  let mode: ReplyOptOutMode = 'off';
  let stopMode: ReplyOptOutMode = 'off';
  try {
    let anyListed: boolean;
    ({ mode, stopMode, anyListed } = await readModes());
    if (mode === 'off' && stopMode === 'off' && !anyListed) return;
    for (const { userId, accountId } of mailboxes) {
      if (!isCronEnabled()) break; // the server is shutting down: the next one reads the same window
      try {
        ({ mode, stopMode, anyListed } = await readModes(userId)); // read again for each mailbox: switching it off stops a pass that is under way
      } catch (error) {
        // CAN (r1 B1): a scope is listed and this owner's scopes cannot be read, so whether their replies are judged as mark cannot be told. Their mailbox is left for the next run
        // (nothing is marked seen, its window is kept); the other mailboxes go on.
        if (!(error instanceof ReplyStopScopesUnreadableError)) throw error;
        totals.failed++;
        console.error(`${TAG} Opt-out pass: the scopes of a mailbox owner could not be read; their mailbox is left for the next run`);
        continue;
      }
      if (mode === 'off' && stopMode === 'off') { if (anyListed) continue; break; } // CAN: only this owner's scopes are not listed
      const flight = `${userId}|${accountId}`;
      if (optOutInFlight.has(flight)) continue;
      try {
        const windowStart = now.getTime() - GMAIL_BOUNCE_WINDOW_MS;
        const after = new Date(stopMode === 'mark' ? Math.max(Math.min(windowStart, lastComplete.get(flight) ?? 0), now.getTime() - REPLY_CATCH_UP_MS) : windowStart);
        const sweep = sweepGmailOptOuts(userId, accountId, gmailService, { after, mode, stopMode, seen: seenReplies, deadline: Date.now() + OPT_OUT_BUDGET_MS });
        optOutInFlight.add(flight);
        sweep.then(() => optOutInFlight.delete(flight), () => optOutInFlight.delete(flight));
        const r = await withTimeout(sweep, ACCOUNT_TIMEOUT_MS);
        for (const k of Object.keys(totals) as Array<keyof typeof totals>) totals[k] += r[k] ?? 0;
        if (stopMode === 'mark' && r.complete) lastComplete.set(flight, now.getTime());
      } catch (error) {
        totals.failed++;
        console.error(`${TAG} Opt-out pass of a mailbox of ${userId} failed:`, (error as Error)?.name);
      }
    }
  } catch (error) {
    totals.failed++;
    console.error(`${TAG} Opt-out pass failed:`, (error as Error)?.name);
  } finally {
    optOutRunning = false;
  }
  if (totals.scanned > 0 || totals.failed > 0) {
    console.log(`${TAG} Opt-out replies (${mode}) — scanned=${totals.scanned} replies=${totals.replies} optOuts=${totals.optOuts} unclear=${totals.unclear} flagged=${totals.flagged} failed=${totals.failed}`);
    if (stopMode !== 'off') console.log(`${TAG} Replies to outreach (${stopMode}) — replies=${totals.outreachReplies} stops=${totals.stops} notInterested=${totals.notInterested} stopped=${totals.stopped}`);
  }
}

export interface GmailBounceMonitorSummary {
  accounts: number;
  scanned: number;
  ours: number;
  flagged: number;
  failed: number;
}

export async function runGmailBounceMonitor(now: Date = new Date()): Promise<GmailBounceMonitorSummary> {
  const summary: GmailBounceMonitorSummary = { accounts: 0, scanned: 0, ours: 0, flagged: 0, failed: 0 };
  if (running) return summary;
  running = true;
  const readable: Mailbox[] = [];
  try {
    await runOnce(summary, now, readable);
  } finally {
    running = false;
  }
  await runOptOutPass(readable, now); // after `running` is released: a slow opt-out pass never makes the next bounce run skip
  return summary;
}

async function runOnce(summary: GmailBounceMonitorSummary, now: Date, readable: Mailbox[]): Promise<GmailBounceMonitorSummary> {
  let users: any[];
  try {
    users = await userDb.scanWithFilter('attribute_exists(connected_accounts)', {});
  } catch (error) {
    console.error(`${TAG} Failed to enumerate users:`, (error as Error).message);
    return summary;
  }
  const after = new Date(now.getTime() - GMAIL_BOUNCE_WINDOW_MS);
  for (const user of users) {
    if (!user || typeof user.userId !== 'string' || isEvaluationUser(user.userId) || !Array.isArray(user.connected_accounts)) continue;
    const accounts = user.connected_accounts.filter((a: any) => a && a.platform === 'gmail' && a.account_id && a.config && !a.config.needs_reconnect
      && Array.isArray(a.config.granted_scopes) && a.config.granted_scopes.some((s: string) => READ_SCOPE.test(String(s))));
    for (const account of accounts) {
      summary.accounts++;
      const flight = `${user.userId}|${account.account_id}`;
      if (inFlight.has(flight)) continue;
      try {
        const sweep = sweepGmailBounces(user.userId, account.account_id, gmailService, { after, seen });
        inFlight.add(flight);
        sweep.then(() => inFlight.delete(flight), () => inFlight.delete(flight));
        const r = await withTimeout(sweep, ACCOUNT_TIMEOUT_MS);
        summary.scanned += r.scanned; summary.ours += r.ours; summary.flagged += r.flagged; summary.failed += r.failed;
        readable.push({ userId: user.userId, accountId: account.account_id });
      } catch (error) {
        summary.failed++;
        console.error(`${TAG} Account ${account.account_id} of ${user.userId}:`, (error as Error).message);
      }
    }
  }
  if (summary.scanned > 0 || summary.failed > 0) {
    console.log(`${TAG} Run complete — accounts=${summary.accounts} scanned=${summary.scanned} ours=${summary.ours} flagged=${summary.flagged} failed=${summary.failed}`);
  }
  return summary;
}
