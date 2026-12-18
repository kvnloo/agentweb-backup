/**
 * ENG-3261: every 15 minutes, look for LinkedIn replies to sequences with a connection-request step (see linkedInReplyWatch.ts). One account at a time, each with a
 * time limit; a failure or a hung account never stops the others. Setting `linkedin_reply_watch_mode`: "off" stops it without a deploy, also in the middle of a run.
 */
import { isLinkedInReplyWatchOn, watchAccount, watchedConversations, type ReplyWatchResult } from '../services/linkedInReplyWatch';
import { isCronEnabled } from '../utils/instanceState';
import { newMemberIdCache } from '../services/dripLinkedInReads';

const TAG = '[linkedInReplyWatchCron]';
const ACCOUNT_TIMEOUT_MS = 2 * 60 * 1000;
const SEEN_MAX = 20_000;
const seen = new Set<string>();
/** Accounts whose read is still going on after its time limit (it cannot be cancelled): skipped until it ends. */
const inFlight = new Set<string>();
let running = false;

export async function runLinkedInReplyWatch(): Promise<ReplyWatchResult & { accounts: number }> {
  const total = { accounts: 0, read: 0, replies: 0, alerts: 0, failed: 0 };
  if (running) return total;
  running = true;
  try {
    if (!(await isLinkedInReplyWatchOn())) return total;
    if (seen.size > SEEN_MAX) seen.clear();
    const memberIds = newMemberIdCache(); // one member-id lookup per account in this run
    for (const [key, watched] of await watchedConversations()) {
      if (!isCronEnabled() || !(await isLinkedInReplyWatchOn())) break;
      if (inFlight.has(key)) continue;
      total.accounts++;
      let timer: NodeJS.Timeout | undefined;
      try {
        inFlight.add(key);
        const work = watchAccount(watched, seen, memberIds).finally(() => inFlight.delete(key));
        const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ACCOUNT_TIMEOUT_MS); });
        const r = await Promise.race([work, limit]);
        for (const k of ['read', 'replies', 'alerts', 'failed'] as const) total[k] += r[k];
      } catch (error) {
        total.failed++;
        console.error(`${TAG} Account ${key}:`, (error as Error)?.message);
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (error) {
    total.failed++;
    console.error(`${TAG} Run failed:`, (error as Error)?.message);
  } finally {
    running = false;
  }
  if (total.read > 0 || total.failed > 0) console.log(`${TAG} accounts=${total.accounts} read=${total.read} replies=${total.replies} alerts=${total.alerts} failed=${total.failed}`);
  return total;
}
