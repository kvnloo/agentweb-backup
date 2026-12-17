/**
 * Gmail bounce monitor (ENG-3401 / ENG-2981). Resend's webhook and the Outlook monitor mark a bounced lead do-not-contact; a bounce of an email sent directly from a
 * connected Gmail mailbox used to be read by nobody. Every run scans each connected Gmail mailbox with read access for the delivery-failure notices of the last
 * WINDOW_MS and lets sweepGmailBounces decide (see there for what marks a lead). Nothing is stored: the windows overlap and the marking is idempotent.
 * Read-only on the mailbox. A failure on one account never stops the others.
 */
import { userDb } from '../services/db';
import { gmailService } from '../services/gmailService';
import { sweepGmailBounces } from '../services/gmailBounceSweep';
import { isEvaluationUser } from '../services/evaluationPolicy';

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
  try {
    return await runOnce(summary, now);
  } finally {
    running = false;
  }
}

async function runOnce(summary: GmailBounceMonitorSummary, now: Date): Promise<GmailBounceMonitorSummary> {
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
