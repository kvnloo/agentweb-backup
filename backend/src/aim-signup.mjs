import { createAim, senderFor } from './aim/index.mjs';
import { logDir } from './aim/log.mjs';
import { trailFrom } from './aim/trail.mjs';
import { enabled, withSecret } from './aim/safe.mjs';
import { readFileSync } from 'node:fs';

// What the C-suite kit needs from us for a Zoma sign-up, in one place. The caller (services/signupAttribution.ts, through the sink in services/signupAttributionCsuite.ts) keeps the record in its
// outbox first and marks it sent only when deliverSignups says C-suite took it, because the kit's own log lives on this server's
// disk and a deploy replaces the server.

let state;
let warned = false;
function init() {
  // The kit decides at start whether it can send, from the connection key. If the key was not there then and is now, start afresh.
  if (state && state.keyed !== !!process.env.AIM_SECRET) state = undefined;
  if (!state) {
    const config = JSON.parse(readFileSync(new URL('./aim.config.json', import.meta.url), 'utf8'));
    const keyed = !!process.env.AIM_SECRET;
    const aim = createAim({ config }); // no waitUntil: with it the kit starts no sender, and everything below that needs one would record nothing
    state = { aim, sender: senderFor(logDir(config)), keyed, viaSignup: new Map(), webReceipts: new Map() };
  }
  return state;
}

function failOpen(error) {
  // Disabled, missing config, import or disk errors are fail-open; said once, with no identifiers.
  if (!warned) { warned = true; console.warn('[csuite] sign-up tracking could not start; sign-ups are not being recorded (sign-up itself is unaffected)'); }
  return error;
}

/** True when the kit can send: a connection key is set. Without one, records wait in the outbox. */
export function deliveryReady() {
  try { return !!init().sender; } catch (e) { failOpen(e); return false; }
}

/** The tracking code a sign-up carried, from the register body or the cookie, shape-checked by the kit; undefined when none. */
export function carriedCode({ code, cookies } = {}) {
  try {
    const { aim } = init();
    return aim.codeFrom({ aim_code: code }) || aim.codeFrom(cookies) || undefined;
  } catch (e) { failOpen(e); return undefined; }
}

let quietUntil = 0;
let warnedMissing = false;
let warnedClock = false;
const inflight = new Set();

/**
 * Starts a send of what is queued and already on disk (two passes: the second takes what arrived during the first), tracked so that shutdown waits for it. Never throws.
 * Resolves true only when the platform handled our rows (the rule deliverSignups uses): a refusal for a reason that is not ours, a busy answer, a timeout or an outage is false,
 * so a caller that must not lose its rows (the daily usage job) can try again.
 */
function sendQueuedNow(sender) {
  const run = (async () => {
    let last;
    for (let pass = 0; pass < 2; pass++) {
      if (Date.now() < quietUntil) return false;
      last = await sender.send();
      if (last?.error === 'busy') { quietUntil = Date.now() + Math.min(last.retry_after ?? 60, 3600) * 1000; return false; }
    }
    if ((last?.skipped && last.skipped !== 'rows_check_unavailable') || last?.left !== 0) return false;
    return last.ok === true || ['rows_refused', 'refused_before', 'rows_missing'].includes(last.error);
  })().catch((e) => { failOpen(e); return false; });
  inflight.add(run);
  run.finally(() => inflight.delete(run));
  return run;
}

/** Writes what is queued to disk and sends it, without waiting: a row left to the kit's timer would be lost if the instance were replaced first. */
function sendSoon(aim, sender) {
  void Promise.resolve(aim.flush()).then(() => sendQueuedNow(sender)).catch(failOpen);
}

let warnedPayment = false;
/**
 * Records one payment or refund with the kit, writes it to disk, and starts a send (two passes, as for sign-ups) that shutdown waits for: a row left to the kit's
 * timer would die with the instance on a deploy, and Stripe, having got its 200, does not deliver the event again. Missing secrets are not an error here (nothing to do);
 * only a refused input is ({ ok: false }).
 */
async function recordPayment(method, input) {
  const { aim, sender } = init();
  if (!sender) return;
  const before = logTrouble(aim);
  const r = aim[method](input);
  if (r?.ok !== true) {
    if (['missing_secret', 'skipped', 'off', 'not_set'].includes(r?.error)) {
      if (!warnedPayment) { warnedPayment = true; console.warn(`[csuite] payments are not recorded: ${r.error}`); }
      return;
    }
    return { ok: false };
  }
  await aim.flush();
  if (logTrouble(aim) !== before) {
    state = undefined;
    throw new Error('Payment attribution log write failed');
  }
  void sendQueuedNow(sender);
}

export const paid = (input) => recordPayment('paid', input);
export const refunded = (input) => recordPayment('refunded', input);
export const subscriptionEnded = (input) => recordPayment('subscriptionEnded', input);

let warnedMilestone = false;
/** One row for each account and name (the kit makes the row's id from both), written and sent at once. */
export async function recordMilestone(input) {
  const { aim, sender } = init();
  if (!sender) return;
  const before = logTrouble(aim);
  const r = aim.milestone(input);
  if (r?.ok !== true) {
    if (!warnedMilestone) { warnedMilestone = true; console.warn(`[csuite] a milestone was not recorded: ${r?.error ?? 'unknown'}`); }
    return;
  }
  await aim.flush();
  if (logTrouble(aim) !== before) { state = undefined; throw new Error('Milestone log write failed'); }
  void sendQueuedNow(sender);
}

/** Our word for who picked the product (SIGNUP_CHOICES, journeyAttribution.ts) to the kit's (CHOSEN_VALUES, aim/page.mjs). */
const CHOSEN_BY = new Map([['user_named', 'user_named'], ['searched', 'chose_from_search'], ['memory', 'chose_from_memory'], ['in_project', 'already_in_project'], ['unsure', 'unsure']]);

/** Rows the kit dropped or failed to write so far; a rise means a record may not be on disk. */
const logTrouble = (aim) => {
  const s = aim.log && aim.log.stats;
  return s ? (s.dropped || 0) + (s.errors || 0) : 0;
};

/**
 * Records each sign-up with the kit (the same event id every time, so C-suite stores a repeat once), writes the log, and sends.
 * Returns the account ids that C-suite has accepted, and nothing else is ever returned as accepted. That takes all of:
 *  - the log write did not fail (the kit answers ok to a row it only queued in memory, and remembers the account as recorded, so a
 *    failed write would otherwise be "accepted" later as a repeat with nothing in the log: the kit is rebuilt instead);
 *  - two sends ran after our rows were on disk (the first may have joined a send that read the log earlier);
 *  - nothing was left in the log, and no transport error: a refusal from an earlier run does not block (it stands until someone clears
 *    it), and a refusal in this run is final for the rows concerned (the platform will never store them), so it is said and not retried.
 * items: [{ accountId, createdAt (ISO), code?, path?, aiSource?, choice? }]. A sign-up through an MCP client has path 'mcp' and goes in with that label (the
 * kit's signup()); any other is 'web' (the kit's seen()). The kit gives a signup() row a fresh id each time, so an account is handed to
 * it once per kit instance (viaSignup); a record offered again after a failed send is only sent again, never written again.
 */
export function deliverSignups(items, keepSignup) {
  const run = (async () => {
    const { aim, sender } = init();
    if (!sender) return []; // no connection key: the kit runs no sender
    const before = logTrouble(aim);
    const recorded = [];
    const receipts = [];
    for (const it of items) {
      const chosenBy = CHOSEN_BY.get(it.choice);
      const who = { ...(it.aiSource ? { from: it.aiSource } : {}), ...(chosenBy ? { chosenBy } : {}) };
      const carried = it.code ? aim.codeFrom({ aim_code: it.code }) : null;
      let r;
      if (it.path === 'mcp') {
        const created = Date.parse(it.createdAt);
        r = state.viaSignup.has(it.accountId)
          ? state.viaSignup.get(it.accountId)
          : aim.signup({ accountId: it.accountId, path: 'mcp', origin: 'new', ...(Number.isSafeInteger(created) ? { createdAt: created } : {}), ...(carried ? { code: carried } : {}), ...who });
        if (r && r.ok === true) { if (state.viaSignup.size >= 5000) state.viaSignup.clear(); state.viaSignup.set(it.accountId, r); }
        // The kit does not take the mcp path (aim.config.json does not list it): the sign-up is still counted, as a web one, never lost.
        else if (r && r.error === 'path_off') r = aim.seen({ accountId: it.accountId, isNew: true, createdAt: it.createdAt, ...(carried ? { code: carried } : {}), ...who });
      } else {
        r = state.webReceipts.get(it.accountId) ?? aim.seen({ accountId: it.accountId, isNew: true, createdAt: it.createdAt, ...(carried ? { code: carried } : {}), ...who });
        if (r?.ok && !r.repeat) {
          if (state.webReceipts.size >= 5000) state.webReceipts.clear();
          state.webReceipts.set(it.accountId, r);
        }
      }
      if (r?.ok === true) {
        recorded.push(it.accountId);
        if (!r.repeat) receipts.push([it, r.code_id]);
      }
    }
    if (!recorded.length) return [];
    await aim.flush();
    if (logTrouble(aim) !== before) { state = undefined; return []; } // a write failed: start the kit afresh, so it forgets these accounts
    // The receipt is bookkeeping for later key reports: it is written beside the send and can never stop or delay it (a failed write used to cancel the whole batch's send).
    // It is tracked, so shutdown waits for it, but the answer to the caller does not; allSettled never rejects.
    const kept = keepSignup ? Promise.allSettled(receipts.map(async ([it, codeId]) => keepSignup(it, codeId))) : Promise.resolve([]);
    inflight.add(kept); void kept.finally(() => inflight.delete(kept)); // tracked from the start (shutdown waits for it) but never awaited here: the caller's answer does not wait for a receipt
    let last;
    let refusedNow = false;
    let clockAhead = false;
    for (let pass = 0; pass < 2; pass++) {
      if (Date.now() < quietUntil) return [];
      last = await sender.send();
      if (last?.error === 'rows_refused') refusedNow = true; // the next send then reports it as a standing refusal
      if (last?.clock || (last?.refused_rows || []).some((r) => r && r.ahead_minutes)) clockAhead = true;
      if (last?.error === 'busy') { // the platform asked us to wait: the rows stay for a later send
        quietUntil = Date.now() + Math.min(last.retry_after ?? 60, 3600) * 1000; // capped: an hour at most
        return [];
      }
    }
    // Only 'rows_check_unavailable' (the platform's count check could not run; the rows were sent) is a harmless skip: any other skip
    // ('sending', 'off', 'not_set', ...) means this send did not look at our rows.
    if ((last?.skipped && last.skipped !== 'rows_check_unavailable') || last?.left !== 0) return [];
    // A refusal because this server's clock is ahead of the platform's is not for good: leave the record queued.
    // The kit has already counted the row as refused and will not write it again, so it is started afresh: the next offer writes it again.
    if (clockAhead) {
      if (!warnedClock) { warnedClock = true; console.warn("[csuite] a sign-up record was refused because this server's clock is ahead of the platform's; it is offered again"); }
      state = undefined;
      return [];
    }
    // Only these outcomes mean our rows were handled: stored, refused for good, an earlier refusal still standing, or sent with a
    // count check that disagrees. Any other error (a timeout, a failed read) with nothing "left" is not an answer about our rows.
    if (!(last.ok === true || last.error === 'rows_refused' || last.error === 'refused_before' || last.error === 'rows_missing')) return [];
    if (refusedNow || last.error === 'rows_refused') console.warn('[csuite] C-suite refused a sign-up record; it will never be stored, so it is not retried');
    if (last.error === 'rows_missing' && !warnedMissing) { warnedMissing = true; console.warn('[csuite] C-suite counts fewer rows than were sent; sign-up records are treated as delivered'); }
    return recorded;
  })().catch((e) => { failOpen(e); return []; });
  inflight.add(run);
  run.finally(() => inflight.delete(run));
  return run;
}

/** True when a live-key report could be recorded at all: the kit is on, a connection key is set, and the salt and the key secret are usable. Checked before any database read. */
export function liveKeyReady() {
  try {
    const { sender } = init();
    const e = withSecret({ AIM_ENABLED: process.env.AIM_ENABLED, AIM_SECRET: process.env.AIM_SECRET, AIM_SALT: process.env.AIM_SALT, AIM_KEYS_SECRET: process.env.AIM_KEYS_SECRET });
    const usable = (v) => typeof v === 'string' && v.length >= 32;
    return !!sender && enabled(e) && usable(e.AIM_SALT) && usable(e.AIM_KEYS_SECRET);
  } catch (e) { failOpen(e); return false; }
}

/** Only the adapter supplies these fields, from persisted account and key records. */
export function recordLiveKey(input) {
  const { aim, sender } = init();
  const before = logTrouble(aim);
  const result = aim.liveKey(input);
  if (!result?.ok) throw new Error('Key attribution was not recorded');
  return aim.flush().then(() => {
    if (logTrouble(aim) !== before) { state = undefined; throw new Error('Key attribution log write failed'); }
    void sendQueuedNow(sender); // sent now, not on the kit's timer (which dies with the instance on a deploy, with the key's slot already spent)
  });
}

let lastToolListRead = 0;
/** A tool list read is counted at most this often per server, so a crawler cannot fill the log. */
const TOOL_LIST_EVERY_MS = 60 * 1000;

/**
 * A client read the MCP tool list. Records the read with the kit; the tool list itself is not changed by it (the code the kit returns
 * is not shown). Only the two request headers the kit reads are handed over (never the bearer token or cookies). A request carrying a
 * well-formed platform connection-test ticket in `aim-trail` (its shape is checked here, its signature by the platform) skips the
 * one-a-minute limit and does not start it; the kit then writes no row and tells the platform, where the kit sends.
 * Nothing is recorded where there is no connection key: such a server sends nothing.
 */
export function toolListRead(headers) {
  try {
    const h = headers && typeof headers === 'object' ? headers : {};
    const given = { 'user-agent': h['user-agent'], 'aim-trail': h['aim-trail'] ?? h['Aim-Trail'] };
    const test = !!trailFrom(given);
    const t = Date.now();
    if (!test && t - lastToolListRead < TOOL_LIST_EVERY_MS) return;
    const { aim, sender } = init();
    if (!sender) return;
    if (!test) lastToolListRead = t; // a ticket that skips the limit does not also start it, so a forged one cannot keep real reads out
    aim.servePage({ door: 'mcp', page: 'mcp:tools/list', headers: given });
    if (!test) sendSoon(aim, sender);
  } catch (e) { failOpen(e); }
}

let pageReads = { minute: 0, count: 0 };
/** At most this many page reads a minute per server get a code and a row, so a crawler cannot fill the log; the page is served either way. */
const PAGE_READS_PER_MINUTE = 60;

/** A page for AI agents was read: records it and returns the text to add to its end ('' when nothing was recorded). The same two headers as above, nothing else. */
export function pageRead({ kind, page, headers }) {
  try {
    const { aim, sender } = init();
    if (!sender) return '';
    const minute = Math.floor(Date.now() / 60_000);
    if (pageReads.minute !== minute) pageReads = { minute, count: 0 };
    if (++pageReads.count > PAGE_READS_PER_MINUTE) return '';
    const h = headers && typeof headers === 'object' ? headers : {};
    const r = aim.servePage({ door: kind, page, headers: { 'user-agent': h['user-agent'], 'aim-trail': h['aim-trail'] } });
    return typeof r?.text === 'string' ? r.text : '';
  } catch (e) { failOpen(e); return ''; }
}

let warnedUsage = false;
// The kit instance and log state the current batch of usage rows was queued on: if the kit is restarted in between (a failed sign-up log write does that), those rows are gone.
let usageBatch = null;
/** True when usage could be recorded at all: the kit is on, a connection key is set, and the salt and the key secret are usable (checked before any database read). */
export function usageReady() {
  try {
    const { sender } = init();
    const e = withSecret({ AIM_ENABLED: process.env.AIM_ENABLED, AIM_SECRET: process.env.AIM_SECRET, AIM_SALT: process.env.AIM_SALT, AIM_KEYS_SECRET: process.env.AIM_KEYS_SECRET });
    const usable = (v) => typeof v === 'string' && v.length >= 32;
    return !!sender && enabled(e) && usable(e.AIM_SALT) && usable(e.AIM_KEYS_SECRET);
  } catch (e) { failOpen(e); return false; }
}

/** Queue a whole-day total. Nothing is sent until finishDailyKeyUsage. No account or key ids go into logs; a refused input is said once per process, with the kit's reason word. */
export function recordDailyKeyUsage({ accountId, keyId, day, calls, units }) {
  queueUsage((aim) => aim.usage({ accountId, keyId, day, calls, ...(units === undefined ? {} : { units }) }));
}

/** Queue one tool's whole-day totals, in the same batch as the key totals. */
export function recordDailyToolUsage({ tool, day, calls, failed }) {
  queueUsage((aim) => aim.toolUsage({ tool, day, calls, failed }));
}

function queueUsage(record) {
  const { aim, sender } = init();
  if (!sender) return;
  if (!usageBatch || usageBatch.aim !== aim) usageBatch = { aim, before: logTrouble(aim) }; // the baseline is taken before the first row of the batch is queued
  const r = record(aim);
  if (r?.ok !== true && !['missing_secret', 'skipped', 'off', 'not_set'].includes(r?.error) && !warnedUsage) {
    warnedUsage = true;
    console.warn(`[zoma-daily-usage] a usage row was refused: ${r?.error ?? 'unknown'}`);
  }
}

/**
 * After a day's rows are queued: writes them to disk and sends them now (not on the kit's timer, which dies with the instance on a deploy). Throws unless the platform took
 * the rows (a failed log write, a kit restarted since the rows were queued, a busy answer, an outage), so the caller does not mark the day done: it tries again. Rows already on disk are
 * not queued twice: after a failure the caller calls this again WITHOUT queueing (an error with `requeue: true` says the rows are gone and must be queued again).
 */
export async function finishDailyKeyUsage() {
  const { aim, sender } = init();
  if (!sender) return;
  if (usageBatch && usageBatch.aim !== aim) {
    usageBatch = null;
    throw Object.assign(new Error('Usage rows were lost (the kit restarted)'), { requeue: true });
  }
  await aim.flush();
  if (usageBatch && logTrouble(aim) !== usageBatch.before) {
    usageBatch = null;
    throw Object.assign(new Error('Usage log write failed'), { requeue: true }); // no kit reset: aim.usage() keeps no memory per kit, and a reset would also forget sign-ups already written
  }
  usageBatch = null; // the rows are on disk now: a later kit restart cannot lose them, and a retry only sends
  if (!(await sendQueuedNow(sender))) throw new Error('Usage not delivered');
}

/** Waits, at most `ms`, for sends still running, so that shutdown does not cut one off. */
export function signupSendsSettled(ms = 3000) {
  let timer;
  return Promise.race([Promise.allSettled([...inflight]), new Promise((done) => { timer = setTimeout(done, ms); })]).finally(() => clearTimeout(timer));
}
