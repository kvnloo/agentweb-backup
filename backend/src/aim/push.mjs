#!/usr/bin/env node
// The sender. Run it once an hour (cron or a scheduled job):  node aim/push.mjs
//   node aim/push.mjs --check          says what would be sent; sends only a ping
//   node aim/push.mjs --check --no-ping  the same, and sends nothing at all (the install tool's verify asks so)
//   node aim/push.mjs --resend         starts again from the first row (rows already stored add 0)
//   node aim/push.mjs --clear-refused  stops the notice about rows refused in earlier runs; it sends none of them
//   node aim/push.mjs forget <id>      deletes one account's rows on the platform and in the local log
// The connection key is read from the environment (AIM_PLATFORM_KEY) and is never printed.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enabled, boxed, withSecret } from './safe.mjs';
import { clean, accountRef } from './clean.mjs';
import { createLog, logDir, LINKED, SEND_RUNNING, LOCK_FAILED } from './log.mjs';
import { KIT, createAim, PLATFORM_KEY as KEY, platformKey, SEND_FAILED, acceptRemoteMode, effectiveMode } from './index.mjs';

export const MAX_ROWS = 100;
export const MAX_BYTES = 64 * 1024;
export const BOX_MS = 10000;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);

export function fileCheck(list) {
  let want;
  let at;
  try {
    at = list || new URL('./files.json', import.meta.url);
    want = JSON.parse(readFileSync(at, 'utf8'));
  } catch { return 'not_checked'; }
  if (!want || want.kit !== KIT.name || want.version !== KIT.version || !Array.isArray(want.files) || !want.files.length) return 'not_checked';
  if (!want.files.every((f) => f && typeof f.path === 'string' && /^aim\/[a-z0-9-]+\.mjs$/.test(f.path) && typeof f.sha256 === 'string')) return 'not_checked';
  let found = 0, gone = false;
  for (const f of want.files) {
    let bytes;
    try { bytes = readFileSync(new URL(`../${f.path}`, at)); } catch { gone = true; continue; }
    found += 1;
    if (sha(bytes) !== f.sha256) return 'changed';
  }
  // A bundled app (Next.js, a Worker built by wrangler, esbuild) carries the list as an asset of its own, with none of
  // the files beside it: nothing could be looked at, so nothing was checked. A file gone from files that are there is a change.
  if (!found) return 'not_checked';
  return gone ? 'changed' : 'ok';
}

/** One fixed key per row: made from the id the row got when it was written, so a row sent twice is stored once. */
export const rowKey = (e, company) =>
  `r1_${sha(JSON.stringify(e.type === 'kit.installed' ? ['r1', 'kit.installed', company] : ['r1', e.type, company, e.event_id])).slice(0, 40)}.0`;

/** https only (http for this machine only); nothing but the origin is kept. */
export function baseUrl(url) {
  try {
    const u = new URL(String(url));
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.username || u.password || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) return null;
    return u.origin;
  } catch { return null; }
}

/** Splits rows into batches of at most 100 rows and 64 KB each. */
export function toBatches(items) {
  const batches = [];
  let cur = [], bytes = 0;
  for (const it of items) {
    const size = Buffer.byteLength(JSON.stringify(it.row)) + 1;
    if (cur.length && (cur.length >= MAX_ROWS || bytes + size > MAX_BYTES - 256)) { batches.push(cur); cur = []; bytes = 0; }
    cur.push(it); bytes += size;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

function setup({ config = {}, env: given = process.env, log }) { const env = withSecret(given); // AIM_SECRET fills an old name that is not set
  if (!enabled(env)) return { skipped: 'off' };
  const key = platformKey(env), m = KEY.exec(key);
  if (!m) return { skipped: 'not_set' };
  const base = baseUrl(config.platform);
  if (!base) return { skipped: 'bad_url' };
  if (m[1] !== config.company) return { skipped: 'wrong_company' };
  return { key, base, store: log || createLog({ dir: logDir(config, env) }) };
}

/** The longest wait the platform may ask for (Retry-After), in seconds: a longer ask is read as this. */
export const RETRY_MAX_S = 3600;
/** Retry-After as whole seconds from 0 to RETRY_MAX_S: a number of seconds, or an HTTP date (IMF-fixdate). Else null. */
export function retryOf(wait, nowMs = Date.now()) {
  const v = String(wait == null ? '' : wait).trim();
  if (/^\d{1,12}$/.test(v)) return Math.min(Number(v), RETRY_MAX_S);
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) return null;  // an answer may repeat anything
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.min(Math.max(0, Math.ceil((at - nowMs) / 1000)), RETRY_MAX_S) : null;
}
const poster = ({ base, key }, fetch, boxMs, now = Date.now, redirect = 'error') => (name, body) => boxed(async (signal) => {
  const res = await fetch(`${base}/ingest/v1/${name}`, { method: 'POST', signal, body: JSON.stringify(body), redirect,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } }); // a redirect is refused: rows go to the named address only
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new Error('redirect'); let json = null; // also with 'manual', which Cloudflare Workers need: they refuse 'error'
  try { json = JSON.parse(await res.text()); } catch { /* not JSON: only the status is used */ }
  const wait = res.headers.get('retry-after');                     // passed on only as a number of seconds: an answer may repeat anything
  return { status: res.status, json: json && typeof json === 'object' ? json : {}, retry: /^\d{1,6}$/.test(wait || '') ? Number(wait) : null,
    waitS: retryOf(wait, now()) };                                   // the serverless wait: bounded, and an HTTP date is read too
}, boxMs);
const problem = (r) => (r.status === 503 || r.status === 429 ? 'busy' : r.status === 401 ? 'bad_key' : `http_${r.status}`);
/** The platform's list of refused rows, read strictly: a place in the batch, a short safe id or null, one reason word. */
const named = (list) => (Array.isArray(list) ? list.slice(0, 20) : []).map((x) => ({ i: Number.isSafeInteger(x && x.i) ? x.i : null,
  event_id: x && typeof x.event_id === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(x.event_id) ? x.event_id : null,
  why: x && typeof x.why === 'string' && /^[a-z_]{1,40}$/.test(x.why) ? x.why : 'not_said',
  ...(x && Number.isSafeInteger(x.ahead_minutes) && x.ahead_minutes > 0 ? { ahead_minutes: x.ahead_minutes } : {}) }));
/** A row was refused for a date ahead of the platform's clock. `skew` is this computer's clock against the platform's own "now" from the answer. */
export const clockWords = (ahead, skew) => (skew >= 2 ? `your computer's clock is ${skew} minutes ahead of the platform's clock, so a row was refused. Fix the clock.`
  : `a row dated ${ahead} minutes ahead of the platform's clock was refused: your computer's clock was ahead when it was written.`)
  + ' An install row is sent again on the next run by itself; other refused rows need --resend.';
export const RESEND = 'refused rows are not sent again by themselves: fix the cause, then run: node aim/push.mjs --resend';
/** Said by every run while refused rows stand: how many, that they are not stored, and the one command that sends them again. */
/** Rows the platform stored but holds (over the ceiling for one payment or for one day) are said, with where to read why. */
export const heldWords = (n) => `${n} ${n === 1 ? 'row is' : 'rows are'} held (over the row ceiling): stored, but not counted in any figure. Your company's audit log on the platform says how many and why (owners and admins); the checklist's status shows the count.`;
/** The exit code. 0 only when the run was ok, or the kit is switched off on purpose (AIM_ENABLED); a cron job or CI then sees a failed push. */
export const exitCodeOf = (result) => (result && (result.ok === true || result.skipped === 'off' || (result.skipped === 'sending' && !result.asked)) ? 0 : 1);
/** Said when another send from the same log folder was running: no failure, so the exit code stays 0. */
export const SENDING_ELSEWHERE = 'aim: another send from this log folder was running, so this run sent nothing. Nothing was lost: that send takes these rows.';
/** Said when --resend or --clear-refused found the lock held: the other send does neither, so the person runs it again
 *  (exit code 1: the command did not do what it was asked). */
export const askedElsewhere = (cmd) => `aim: another send from this log folder was running, so ${cmd} did not run. Nothing was lost. Wait a few minutes, then run it again.`;
/** A run that is not ok says in one plain line what failed, whether anything was lost, and what to do.
 *  Held rows alone are no failure (ok stays true, exit 0); refused rows say so in their own notice (standingWords). */
export function failWords(result, { kit = false } = {}) { // kit: the kit's own send, where no one runs a command
  const r = result || {};
  if (r.ok === true || r.skipped === 'off') return null;
  const kept = `Nothing was lost: the rows stay on this computer and go with the next ${kit ? 'send' : 'run'}.`;
  const why = r.skipped || r.error;
  switch (why) {
    case 'not_set': return 'aim: not sent. The connection key (AIM_SECRET) is not set, or is not a C-suite connection key, where this command runs. Put the key in that environment (a cron job does not read your shell profile), then run again.';
    case 'bad_url': return 'aim: not sent. aim.config.json was not found here or names no valid platform address. Run this from the folder that has aim.config.json, or pass --config <file>.';
    case 'wrong_company': return 'aim: not sent. The connection key (AIM_SECRET) belongs to a different company than the one aim.config.json names. Use this company\'s key.';
    case 'bad_key': return `aim: C-suite refused the connection key in AIM_SECRET (401). ${kept} Make a new connection key in C-suite (Settings, then Connection keys), put it in AIM_SECRET${kit ? ' where your app runs, then restart your app' : ', then run again'}.`;
    case 'busy': return `aim: the platform is busy (503 or 429)${Number.isSafeInteger(r.retry_after) ? ` and asked to wait ${r.retry_after} seconds` : ''}. ${kept} Nothing to do unless this goes on for hours.`;
    case 'timeout': case 'fetch_failed': return `aim: the platform could not be reached (${why === 'timeout' ? 'no answer in time' : 'network error'}). ${kept} If it goes on, check this computer's network or proxy.`;
    case 'redirect': return `aim: rows were not sent. The platform address in aim.config.json answered with a redirect, so the kit did not follow it. ${kept} Correct its "platform" field, then run again.`;
    case 'resend_busy': return null; // the busy notice explains the requested command's nonzero exit
    case 'rows_missing': return 'aim: Some rows did not arrive. C-suite received fewer rows than this computer sent. If you did not delete any data, run: node aim/push.mjs --resend';
    case 'rows_unverified': return 'aim: We could not confirm delivery, so some older rows were not sent. Run the sender again. If this keeps happening, contact support.';
    case 'out_of_time': return `aim: this ${kit ? 'send' : 'run'} used its time with ${Number(r.left) || 0} rows still to send. ${kept}`;
    case 'rows_refused': case 'refused_before': return null;     // the refused-rows notice says it, with the command to run
    case 'sending': return r.asked ? askedElsewhere(r.asked) : SENDING_ELSEWHERE;
    case 'lock_failed': return `aim: not sent. The lock file send.lock could not be made in the log folder (AIM_LOG_DIR). ${kept} Check that the folder exists, can be written, and the disk is not full.`;
    case 'bad_input': return 'aim: forget needs an account id (or an acct_ reference) and an AIM_SALT of at least 32 characters.';
    case 'local_failed': return localWords(r.reason, r.deleted);
    default: return /^http_\d{3}$/.test(String(why)) ? `aim: the platform answered HTTP ${String(why).slice(5)}. ${kept} If it goes on, send this line to support.`
      : kit ? SEND_FAILED : 'aim: the run failed before anything was sent. Run it again; if it goes on, send this line to support.';
  }
}
const OWN_TYPES = ['kit.installed', 'baseline.daily', 'kit.marker'];
// An app may report these again after a restart or from a second server, and they are stored once. Neither side counts
// them in the daily comparison (DAYS in the platform's src/store.mjs), or a repeat would read as a row that was lost.
const REPEATED_TYPES = ['milestone.reached', 'subscription.ended'];
export const CONNECTED_WORDS = "aim: connected. C-suite has your install. Your app's data starts arriving after its first sign-up, payment or visit.";
/** Said after the first run that stored rows: where to see them. The company id comes from aim.config.json (the
 *  sender checked it against the key), so no call is made for it. With no usable id, only the Setup page address. */
export function seeWords(config = {}) {
  const base = baseUrl(config && config.platform);
  if (!base) return null;
  const c = typeof config.company === 'string' && /^[a-z0-9-]{1,32}$/.test(config.company) ? `?c=${config.company}` : '';
  const where = c ? `${base}/setup/${c} (the Setup page) and ${base}/app/${c} (the dashboard)` : `${base}/setup/ (the Setup page)`;
  const test = config.mode === 'live' ? '' : ' This install is in test mode. On the dashboard, select "Test keys" to see these rows.';
  return `aim: your first rows are stored. See them at ${where}.${test}`;
}
/** "already": rows of this run the platform had stored before (each row has one fixed key), so they were not stored twice. */
export const alreadyWords = (n) => `aim: ${n} ${n === 1 ? 'row was' : 'rows were'} already on the platform from an earlier run, so ${n === 1 ? 'it was' : 'they were'} not stored twice. `
  + 'That is normal after --resend, or after a run that stopped before the platform answered.';
/** "days_differ": days of the last 7 on which the platform's count of rows (by the time each row was written) is not
 *  the count this computer sent. The platform counts every row of the company, from every computer that sends. */
export const differWords = (n) => `aim: on ${n} of the last 7 days, the platform has a different number of rows than this computer sent. `
  + 'That is normal when another computer or server also sends rows for this company, after --resend, or when rows were refused. '
  + 'If none of those is true and it stays that way, send this line to support.';
export const standingWords = (n) => `${n} ${n === 1 ? 'row was refused and is' : 'rows were refused and are'} not stored. Fix the cause, then run: node aim/push.mjs --resend`
  + '  To stop this notice without sending them: node aim/push.mjs --clear-refused';
/** forget: the platform deleted the rows, but this computer could not blank its own copy in the log files.
 *  `reason` is one short word from localWhy; the command exits 1, so it is never a silent ok. */
const LOCAL_REASONS = {
  locked: 'a file is locked by another program',
  denied: "a file or folder can't be opened or written",
  full: 'the disk is full',
  changing: 'the log files kept changing',
  other: "a file couldn't be read or written",
};
/** forget, when the platform had no rows of the account: said on its own line, also after a forget that went well. */
export const NOTHING_TO_DELETE = 'Nothing to delete on the platform for that account.';
/** The kit's own forget errors (log.mjs) are said in their own sentence, on its own line after what the platform did. */
const KIT_SAYS = { linked: LINKED, send_running: SEND_RUNNING, lock_failed: LOCK_FAILED };
const KIT_CODES = { linked: 'ELINK', send_running: 'EBUSY', lock_failed: 'ELOCK' };
export const localWords = (reason, deleted = 1) => {
  const platform = deleted > 0 ? 'Deleted on the platform.' : NOTHING_TO_DELETE;
  if (Object.hasOwn(KIT_SAYS, reason)) return `${platform}\n${KIT_SAYS[reason]}`;
  return `${platform} This computer could not clear its own copy of the log files `
    + `(${LOCAL_REASONS[reason] || LOCAL_REASONS.other}). Run the same forget command again.`;
};
const localWhy = (err) => {
  const code = err && err.code;
  const kit = Object.keys(KIT_SAYS).find((k) => err && err.message === KIT_SAYS[k] && code === KIT_CODES[k]);
  if (kit) return kit;                           // log.mjs said why: an EBUSY of another program is still "locked"
  return code === 'EBUSY' || code === 'ETXTBSY' ? 'locked' : code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ELINK' ? 'denied'
    : code === 'ENOSPC' || code === 'EDQUOT' ? 'full' : code === 'ECHANGED' ? 'changing' : 'other';
};
const word = (err) => (err && err.message === 'timeout' ? 'timeout' // Node: a refused redirect is "fetch failed"; its cause says why
  : err && (err.message === 'redirect' || (err.cause && err.cause.message === 'unexpected redirect')) ? 'redirect' : 'fetch_failed');

/** The answer of a run before it has done anything: a small object of counts and short words. */
const blank = () => ({ ok: false, skipped: null, error: null, read: 0, kept_back: 0, sent: 0, stored: 0, already: 0, refused: 0,
  held: 0, forgotten: 0, left: 0, batches: 0, days_differ: null, retry_after: null, refused_rows: [], refused_before: 0, resend: null, clock: null, again: 0, standing: 0, notice: null, cleared: 0, first: false });

/** One run. A sending run first takes the log folder's lock (send.lock), so the kit's own send, an hourly job
 *  and other processes on the same disk never send at the same time: a run that finds the lock held sends nothing and
 *  answers skipped "sending" (the other run sends these rows). A lock that cannot be made at all (the folder cannot be
 *  written, the disk is full) is a failure: error "lock_failed", exit code 1. --check reads only and takes no lock. */
export async function push(options = {}) {
  let release = () => {};
  try {
    const s = options && !options.check ? setup(options) : null;
    if (s && !s.skipped && typeof s.store.takeLock === 'function') {
      const held = s.store.takeLock();
      if (held === false) return { ...blank(), error: 'lock_failed' };
      if (!held) {
        const asked = [options.resend && '--resend', options.clear && '--clear-refused'].filter(Boolean);
        return { ...blank(), skipped: 'sending', ...(asked.length ? { asked: `node aim/push.mjs ${asked.join(' ')}` } : {}) };
      }
      release = held;
      options = { ...options, log: s.store };                        // the run uses the folder it locked
    }
  } catch { /* the run below says what failed */ }
  try { return await pushOnce(options); } finally { try { release(); } catch { /* the stale rule frees it */ } }
}

/** Serverless sending (waitUntil): how long one send after a response may take, all calls together. */
export const WAIT_BUDGET_MS = 3000;
/** A ping says the sender is alive; serverless sends ping at most once an hour per running copy of the app. */
const PING_EVERY_MS = 60 * 60 * 1000;
/** Per running copy of a serverless app, per platform and company (PRR-522 LOW 3: one company's wait never stops
 *  another's sends): until when no call is made and why (the failure that started the wait), and when the last ping went. */
const quietAll = new Map();
const quietOf = (config) => {
  const id = `${config.platform}|${config.company}`;
  if (!quietAll.has(id)) { if (quietAll.size >= 32) quietAll.delete(quietAll.keys().next().value); quietAll.set(id, { until: 0, why: null, pinged: 0 }); }
  return quietAll.get(id);
};
/** After a failed serverless send, how long no call is made: a refused key (401, 403) waits an hour, other failures a minute. */
export const QUIET_KEY_MS = RETRY_MAX_S * 1000;
export const QUIET_FAIL_MS = 60 * 1000;

/** One serverless send: the rows kept in memory for this request, sent in one go after the response, within budgetMs
 *  for every call together. No file, no lock, no timer of its own. After any failed call no call is made for a while:
 *  as long as the platform asks (429 or 503; 60 seconds when it names none, at most RETRY_MAX_S), an hour after a
 *  refused key (401 or 403), and a minute after any other failure (another status, no answer, a network error, a
 *  redirect). Until then each send answers the same error and keeps its rows. Returns the rows not sent in `left`
 *  (the caller keeps them for the next send of this copy of the app). Never throws. */
export async function sendRows({ config = {}, env = process.env, fetch = globalThis.fetch, rows = [], stats = {},
  budgetMs = WAIT_BUDGET_MS, now = () => Date.now() } = {}) {
  const out = { ok: false, skipped: null, error: null, sent: 0, stored: 0, already: 0, refused: 0, held: 0, kept_back: 0, left: [], retry_after: null };
  const list = Array.isArray(rows) ? rows : [];
  let rest = list;                                                   // the rows not sent yet: kept if a call throws
  let quiet = { until: 0, why: null, pinged: 0 };
  try {
    const s = setup({ config, env, log: { stats } });
    if (s.skipped) return { ...out, skipped: s.skipped, left: s.skipped === 'off' ? [] : list };
    quiet = quietOf(config);
    if (now() < quiet.until) return { ...out, error: quiet.why || 'busy', left: list };
    const started = now();
    const left = () => Math.max(1, budgetMs - (now() - started));
    const items = [], seen = new Set();
    for (const obj of list) {
      if (!obj || !obj.e || typeof obj.e !== 'object') { out.kept_back += 1; continue; }
      const c = clean(obj.e);
      const k = rowKey(c.row, config.company);
      if (c.held || seen.has(k)) { out.kept_back += 1; continue; }     // a held row or a repeat never leaves
      seen.add(k);
      items.push({ row: c.changed || obj.cleaned === true ? { k, e: c.row, cleaned: true } : { k, e: c.row }, obj });
    }
    rest = items.map((it) => it.obj);
    const stop = (r, rest) => {
      out.error = r.status === 403 && r.json && r.json.error === 'key_cannot_do_this' ? 'key_type' : problem(r);  // PRR-522 LOW 1
      if (r.status === 429 || r.status === 503) { out.retry_after = r.waitS; quiet.until = now() + (r.waitS === null ? 60 : r.waitS) * 1000; }
      else quiet.until = now() + (r.status === 401 || r.status === 403 ? QUIET_KEY_MS : QUIET_FAIL_MS);
      quiet.why = out.error;
      return { ...out, left: rest.map((it) => it.obj) };
    };
    if (!items.length && now() - quiet.pinged < PING_EVERY_MS) return { ...out, ok: true };
    if (now() - quiet.pinged >= PING_EVERY_MS) {
      const ping = await poster(s, fetch, left(), now, 'manual')('ping', { v: 1, kit: KIT, status: { waiting: items.length, kept_back: out.kept_back, log: stats, mode: effectiveMode(config, env), manifest: fileCheck() } });
      if (ping.status !== 200) return stop(ping, items);
      acceptRemoteMode(config, env, ping.json);
      quiet.pinged = now();
    }
    const batches = toBatches(items);
    for (let i = 0; i < batches.length; i++) {
      if (now() - started >= budgetMs) return { ...out, error: 'out_of_time', left: batches.slice(i).flat().map((it) => it.obj) };
      const r = await poster(s, fetch, left(), now, 'manual')('events', { v: 1, kit: KIT, rows: batches[i].map((it) => it.row) });
      const partly = r.status === 422 && r.json && r.json.error === 'rows_refused';  // the good rows are stored
      if (!partly && (r.status !== 200 || r.json.ok !== true)) return stop(r, batches.slice(i).flat());
      for (const f of ['stored', 'already', 'refused', 'held']) out[f] += Number(r.json[f]) || 0;
      out.sent += batches[i].length;
      rest = batches.slice(i + 1).flat().map((it) => it.obj);
      if (partly) out.error = 'rows_refused';
    }
    out.ok = !out.error;
    return out;
  } catch (err) {
    const why = word(err);                                          // no answer in time, a network error or a redirect
    try { quiet.until = now() + QUIET_FAIL_MS; quiet.why = why; } catch { /* a broken clock: no wait */ }
    return { ...out, error: why, left: rest };
  }
}
/** For tests: forgets the wait and the last ping. */
export function resetServerless() { quietAll.clear(); }

async function pushOnce({ config = {}, env = process.env, fetch = globalThis.fetch, log, check = false, noPing = false, resend = false, clear = false,
  boxMs = BOX_MS, runMs = 50000, maxRows = 5000, now = () => Date.now() } = {}) {
  const out = blank();
  try {
    const s = setup({ config, env, log });
    if (s.skipped) return { ...out, skipped: s.skipped };
    const post = poster(s, fetch, boxMs), started = Date.now();
    const saved = await s.store.loadState();
    let installationDay = saved.installationDay || null;
    maxRows = Math.min(maxRows, 10000); // bound lookup work even for callers requesting a larger replay
    const state = resend ? {} : saved;
    // Keep historical checks across bounded reads and retries, not only the invocation with --resend.
    const replaying = resend || state.replaying === true;
    const days = state.days && typeof state.days === 'object' ? state.days : {};
    // Daily account counts are bounded to the seven compared days and 10,000 account/day entries. A legacy or
    // overflowed day is uncheckable, never guessed: --resend rebuilds it from acknowledged rows.
    const accountDays = Object.fromEntries(Object.keys(keepRecent(days, 7)).map(d => [d, state.accountDays?.[d] ?? null]));
    const trimAccounts = () => {
      const retained = new Set(Object.keys(keepRecent(days, 7)));
      for (const d of Object.keys(accountDays)) if (!retained.has(d)) delete accountDays[d];
    };
    const checkNoticeDay = saved.checkNoticeDay || null;
    let accountEntries = Object.values(accountDays).reduce((n, refs) => n + Object.keys(refs || {}).length, 0);
    const unavailable = () => { out.skipped = 'rows_check_unavailable'; };
    let forgottenCalls = 0;
    const lookup = async (refs) => {
      // Local call budget: this delay is chosen here, not returned by the server.
      if (forgottenCalls >= 50) return { answer: { status: 429, waitS: 60 }, gone: null };
      forgottenCalls++;
      let answer;
      try { answer = await post('forgotten', { v: 1, refs }); } catch { return {}; }
      if (answer.status === 429 || answer.status === 503) out.retry_after = answer.waitS;
      const gone = answer?.json?.forgotten;
      const valid = answer.status === 200 && answer.json?.ok === true && Array.isArray(gone)
        && gone.length <= refs.length && new Set(gone).size === gone.length && gone.every(ref => refs.includes(ref));
      return { answer, gone: valid ? gone : null };
    };
    // rows were stored from this log folder before: the state file says so (one from before 0.1.23 shows it by its
    // cursor). Read even with --resend, so a resend is never called the first run.
    const told = saved.told === true || (saved.told === undefined && saved.cursor !== undefined);
    let appStored = 0;
    // Rows refused in earlier runs are counted in the state file, so every later run still says so (--resend starts the count again)
    const counted = Number.isSafeInteger(state.refused) && state.refused > 0 ? state.refused : 0;
    // --clear-refused: the person says the refused rows are dealt with. The count goes to 0; no row is sent or deleted by it.
    if (clear && !check && counted) { await s.store.saveState({ ...state, refused: 0 }); out.cleared = counted; }
    const before = out.cleared ? 0 : counted;
    out.refused_before = before;
    if (before) { out.resend = RESEND; out.standing = before; out.notice = standingWords(before); }

    // The first real run records the install (one kit.installed row per log folder, ever), so a host never
    // has to know a call for it. A host that called installed() itself already did this; --check writes nothing.
    if (!check) createAim({ config, env, log: s.store, now, autoSend: false }).installed({}); // a run never starts a second sender
    await s.store.flush();
    const read = await s.store.read(state.cursor, maxRows);
    const seen = new Set(), items = [];
    // An install row refused for its date in an earlier run is kept in the state file and sent again first
    const again = [];
    for (const row of Array.isArray(state.again) ? state.again.slice(0, 1) : []) {
      if (row && typeof row.k === 'string' && row.e && row.e.type === 'kit.installed' && !seen.has(row.k)) { seen.add(row.k); items.push({ row, again: true }); }
    }
    for (const r of read) {
      const c = clean(r.obj.e);
      const k = rowKey(c.row, config.company);
      if (c.held || seen.has(k)) { out.kept_back += 1; continue; }     // a held row or a repeat never leaves
      seen.add(k);
      const row = { k, e: c.row };
      if (c.changed || r.obj.cleaned === true) row.cleaned = true;
      items.push({ row, next: r.next });
    }
    out.read = read.length;
    // QA-612 item 3: events files skipped because they are links (log.mjs plainFile) are named, so the install tool can
    // say why their rows were not sent. Only their names: never a row, never where they point.
    const linkedFiles = typeof s.store.linkedFiles === 'function' ? s.store.linkedFiles() : [];
    if (linkedFiles.length) out.linked_files = linkedFiles;
    const batches = toBatches(items);

    // --check --no-ping asks nothing of the platform. A ping is contact, and contact alone turns the
    // dashboard's "Data from your app" row green for 2 hours, so a check by verify with no rows waiting must not send one.
    const ping = check && noPing ? { status: 200 } : await post('ping', { v: 1, kit: KIT, status: { waiting: items.length, kept_back: out.kept_back, log: s.store.stats, mode: effectiveMode(config, env), manifest: fileCheck() } });
    if (ping.status !== 200) return { ...out, error: problem(ping), retry_after: ping.retry, left: items.length };
    acceptRemoteMode(config, env, ping.json);
    if (check) {
      const types = {};
      for (const it of items) types[it.row.e.type] = (types[it.row.e.type] || 0) + 1;
      return { ...out, ok: true, check: true, would_send: items.length, would_batches: batches.length, types, left: items.length };
    }

    // Preflight unique refs in groups of 1,000 (under 64 KB for validated account refs)
    // before sending ANY replay rows: a busy later lookup
    // must not leave a partly replayed run. The server still enforces tombstones at insert time.
    const forgotten = new Set();
    const replayRefs = replaying ? [...new Set(items.map(it => it.row.e.account_ref).filter(ref => typeof ref === 'string' && ref.length))] : [];
    for (let at = 0; at < replayRefs.length; at += 1000) {
      const refs = replayRefs.slice(at, at + 1000);
      if (Date.now() - started > runMs) return { ...out, error: 'out_of_time', left: items.length };
      const { answer, gone } = await lookup(refs);
      if (answer?.status === 429 || answer?.status === 503) return { ...out, ok: !resend, skipped: 'resend_busy',
        notice: RESEND_BUSY, retry_after: answer.waitS, left: items.length };
      if (!gone) return { ...out, error: 'rows_unverified', left: items.length };
      for (const ref of gone) forgotten.add(ref);
    }
    let done = 0;
    let refusedSome = false;
    for (const original of batches) {
      let batch = original;
      if (Date.now() - started > runMs) { out.error = 'out_of_time'; break; }
      if (replaying) {
        batch = original.filter(it => !forgotten.has(it.row.e.account_ref));
        out.forgotten += original.length - batch.length;
      }
      if (Date.now() - started > runMs) { out.error = 'out_of_time'; break; }
      const r = batch.length ? await post('events', { v: 1, kit: KIT, rows: batch.map((it) => it.row) })
        : { status: 200, json: { ok: true } };
      // 422 rows_refused: the good rows of the batch are stored, the others never will be. Count them, move on,
      // and end the run as not ok so the refusal is seen.
      const partly = r.status === 422 && r.json && r.json.error === 'rows_refused';
      if (partly) {
        refusedSome = true;
        for (const x of named(r.json.rows)) {
          if (out.refused_rows.length < 20) out.refused_rows.push({ batch: out.batches + 1, ...x });
          if (!x.ahead_minutes) continue;
          out.clock = clockWords(x.ahead_minutes, Number.isSafeInteger(r.json.now) ? Math.round((now() - r.json.now) / 60000) : 0);
          const it = batch[x.i];                                         // only the install row comes back by itself: it is written once, ever
          if (it && it.row.e.type === 'kit.installed' && !again.length) again.push(it.row);
        }
        // The list names only the first 20 refused rows. The same answer counts the install rows refused for
        // their date and gives the platform's clock, so the install row is found in the batch itself and kept all the same.
        const dated = Number.isSafeInteger(r.json.install_rows_dated_ahead) && r.json.install_rows_dated_ahead > 0 && Number.isSafeInteger(r.json.now);
        const inst = dated && !again.length ? batch.find((it) => it.row.e.type === 'kit.installed') : null;
        const mins = inst && Number.isSafeInteger(inst.row.e.ts) ? Math.ceil((inst.row.e.ts - r.json.now) / 60000) : 0;
        if (mins > 0) { out.clock = clockWords(mins, Math.round((now() - r.json.now) / 60000)); again.push(inst.row); }
      }
      else if (r.status !== 200 || r.json.ok !== true) { out.error = problem(r); out.retry_after = r.retry; break; }   // rows stay for the next run
      for (const f of ['stored', 'already', 'refused', 'held']) out[f] += Number(r.json[f]) || 0;
      appStored += Math.max(0, (Number(r.json.stored) || 0) - batch.filter((it) => OWN_TYPES.includes(it.row.e.type)).length);
      // Do not count explicitly refused or atomically forgotten rows as expected on the platform.
      // Refusal details may be truncated by the platform; any unlocated refusals remain a conservative
      // difference until --resend rebuilds the totals. Never guess which day to subtract them from.
      const omitted = new Set([...(partly ? named(r.json.rows).map(x => x.i) : []),
        ...(Array.isArray(r.json.forgotten_at) ? r.json.forgotten_at : [])].filter(i => Number.isSafeInteger(i) && i >= 0 && i < batch.length));
      for (const [i, it] of batch.entries()) {
        const d = dayOf(it.row.e.ts), ref = it.row.e.account_ref || '';
        if (omitted.has(i) || REPEATED_TYPES.includes(it.row.e.type)) continue;
        if (it.row.e.type === 'kit.installed') {
          // Its key is company-wide. An 'already' reply in a new folder cannot tell us
          // which day holds that row. Count only a proven insert day, retained for replay.
          if (Number(r.json.stored) + Number(r.json.held || 0) === batch.length) installationDay = d;
          if (installationDay !== d) continue;
        } else if (it.again) continue;
        if (!Object.hasOwn(days, d)) {
          days[d] = 0; accountDays[d] = {}; trimAccounts();
          accountEntries = Object.values(accountDays).reduce((n, refs) => n + Object.keys(refs || {}).length, 0);
        }
        days[d] = (days[d] || 0) + 1;
        if (accountDays[d]) {
          // Sparse logs can retain a very old day among their last seven keys. Release the
          // oldest tracked days first so their budget cannot disable a newer day's checks.
          if (!Object.hasOwn(accountDays[d], ref)) while (accountEntries >= 10000) {
            const oldest = Object.keys(accountDays).sort().find(day => day < d && Object.keys(accountDays[day] || {}).length);
            if (!oldest) break;
            accountEntries -= Object.keys(accountDays[oldest]).length; accountDays[oldest] = null;
          }
          if (!Object.hasOwn(accountDays[d], ref) && accountEntries >= 10000) {
            accountEntries -= Object.keys(accountDays[d]).length; accountDays[d] = null;
          } else {
            if (!Object.hasOwn(accountDays[d], ref)) accountEntries++;
            accountDays[d][ref] = (accountDays[d][ref] || 0) + 1;
          }
        }
      }
      done += original.length; out.sent += batch.length; out.batches += batch.length ? 1 : 0; out.again = again.length;
      if (original[original.length - 1].next !== undefined) state.cursor = original[original.length - 1].next;
      await s.store.saveState({ cursor: state.cursor, days, accountDays: keepRecent(accountDays, 7), installationDay, checkNoticeDay, replaying, refused: before + out.refused - again.length, again, told: told || appStored > 0 });
    }
    out.left = items.length - done;
    if (!told && out.stored > 0 && appStored === 0) out.only_install = true;
    out.first = !told && out.stored > 0;                             // the first run that stored rows: main() says where to see them
    // Refused rows stand until --resend sends them or --clear-refused clears the count: every run says so and is not ok.
    out.standing = Math.max(0, before + out.refused - again.length);
    out.notice = out.standing ? standingWords(out.standing) : null;
    if (out.standing) out.resend = RESEND;
    if (!out.error) {
      if (read.length || replaying) await s.store.saveState({ cursor: read.length ? read[read.length - 1].next : state.cursor, days: keepRecent(days), accountDays: keepRecent(accountDays, 7), installationDay, checkNoticeDay, replaying: replaying && read.length >= maxRows, refused: before + out.refused - again.length, again, told: told || appStored > 0 });
      const window = keepRecent(days, 7);
      const recent = Object.fromEntries(Object.entries(window).filter(([d]) => accountDays[d] != null));
      const incomplete = Object.keys(recent).length < Object.keys(window).length;
      if (Object.keys(window).length) {
        let checkable = Object.keys(recent).length > 0;
        const refs = [...new Set(Object.keys(recent).flatMap(d => Object.keys(accountDays[d] || {})).filter(Boolean))];
        const removed = new Set();
        for (let at = 0; checkable && at < refs.length; at += 1000) {
          if (Date.now() - started > runMs) { checkable = false; break; }
          const { gone } = await lookup(refs.slice(at, at + 1000));
          if (!gone) { checkable = false; break; }
          for (const ref of gone) removed.add(ref);
        }
        // Subtract only this sender's acknowledged rows for these exact accounts, never the
        // platform's total deleted count. Other losses on the same day remain visible.
        for (const d of Object.keys(accountDays)) for (const ref of removed) {
          const n = accountDays[d]?.[ref];
          if (!n) continue;
          days[d] = Math.max(0, days[d] - n); delete accountDays[d][ref];
          if (Object.hasOwn(recent, d)) recent[d] = days[d];
        }
        if (removed.size) {
          const current = await s.store.loadState();
          await s.store.saveState({ ...current, days: keepRecent(days), accountDays: keepRecent(accountDays, 7) });
        }
        let r;
        if (checkable) try { r = await post('days', { v: 1, days: recent }); } catch { /* delivery already acknowledged */ }
        if (r?.status === 429 || r?.status === 503) out.retry_after = r.waitS;
        const differ = r?.json?.differ, seenDays = new Set();
        const valid = r?.status === 200 && r.json?.ok === true && r.json.compared === Object.keys(recent).length
          && Array.isArray(differ) && differ.every(d => {
            if (!d || typeof d.day !== 'string' || !Object.hasOwn(recent, d.day) || seenDays.has(d.day)
              || d.sent !== recent[d.day] || !Number.isSafeInteger(d.stored) || d.stored < 0 || d.stored === d.sent) return false;
            seenDays.add(d.day); return true;
          });
        if (!valid) unavailable();
        else {
          out.days_differ = differ.length;
          if (differ.some(d => d.stored < d.sent)) out.error = 'rows_missing';
          else if (incomplete) unavailable();
        }
      }
      out.ok = !out.error && !refusedSome && out.standing === 0;
      if (refusedSome) out.error = 'rows_refused';
      else if (out.standing) out.error = 'refused_before';
      if (out.standing) out.notice = standingWords(out.standing);
      if (out.ok && out.skipped === 'rows_check_unavailable' && checkNoticeDay !== dayOf(now())) {
        out.notice = CHECK_UNAVAILABLE;
        const current = await s.store.loadState();
        await s.store.saveState({ ...current, checkNoticeDay: dayOf(now()) });
      }
    }
    return out;
  } catch (err) {
    return { ...out, error: word(err) };
  }
}

const CHECK_UNAVAILABLE = 'aim: Your rows were sent. We could not confirm the stored count right now.';
const RESEND_BUSY = 'aim: C-suite is busy, so older rows were not sent. Nothing was lost. Run: node aim/push.mjs --resend';

const keepRecent = (days, n = 30) => Object.fromEntries(Object.keys(days).sort().slice(-n).map((d) => [d, days[d]]));

/** Deletes one account's rows on the platform and blanks them in the local log. */
export async function forget({ config = {}, env = process.env, fetch = globalThis.fetch, log, id, boxMs = BOX_MS } = {}) {
  const out = { ok: false, skipped: null, error: null, deleted: 0, local: 0 };
  try {
    const s = setup({ config, env, log });
    if (s.skipped) return { ...out, skipped: s.skipped };
    const salt = withSecret(env).AIM_SALT; const ref = /^acct_[0-9a-f]{24}$/.test(String(id)) ? id : (String(salt || '').length >= 32 && id ? accountRef(salt, id) : null);
    if (!ref) return { ...out, error: 'bad_input' };
    const r = await poster(s, fetch, boxMs)('forget', { v: 1, account_refs: [ref] });
    if (r.status !== 200) return { ...out, error: problem(r) };
    const deleted = Number(r.json.deleted) || 0;
    let local = 0;                                   // the platform delete is done: a local failure is not a network error
    try { local = await s.store.forget(ref); } catch (err) { return { ...out, deleted, error: 'local_failed', reason: localWhy(err) }; }
    return { ...out, ok: true, deleted, local };
  } catch (err) {
    return { ...out, error: word(err) };
  }
}

async function main(argv) {
  const flag = (name) => argv.includes(name);
  const at = argv.indexOf('--config');
  let config = {};
  try { config = JSON.parse(readFileSync(at >= 0 ? argv[at + 1] : 'aim.config.json', 'utf8')); } catch { /* reported as bad_url below */ }
  const result = argv[0] === 'forget'
    ? await forget({ config, id: argv[1] })
    : await push({ config, check: flag('--check'), noPing: flag('--no-ping'), resend: flag('--resend'), clear: flag('--clear-refused') });
  console.log(JSON.stringify(result));          // counts and short words only: no key, no row
  if (result.clock) console.error(result.clock); // said once more as a plain line for a person
  if (result.notice) console.error(result.notice); // and so are the refused rows that still stand
  if (Number(result.held) > 0) console.error(heldWords(Number(result.held)));
  if (Number(result.already) > 0) console.error(alreadyWords(Number(result.already)));
  if (Number(result.days_differ) > 0) console.error(differWords(Number(result.days_differ)));
  const see = result.first !== true ? null : result.only_install === true ? CONNECTED_WORDS : seeWords(config);
  if (see) console.error(see);
  const why = failWords(result);                 // what failed and what to do, for a person or a cron mail
  if (why) console.error(why);
  if (argv[0] === 'forget' && result.ok === true && result.deleted === 0) console.error(NOTHING_TO_DELETE);
  process.exitCode = exitCodeOf(result);
}

/**
 * Whether this file is the program that was started. The two names are compared as the disk has them: Node gives this
 * file's address with links followed (npm -g, nvm, a deploy's current -> releases/N), and on Windows a path typed in
 * another case is the same file. Without this the tool, started through a link, would do nothing and say nothing.
 * The same check as isMain in engine/multiplier/run.mjs.
 */
export function isMain(argv1, url, { platform = process.platform, real = realpathSync } = {}) {
  if (!argv1) return false;
  const disk = (p) => { let r = resolvePath(p); try { r = real(r); } catch { /* as typed */ } return platform === 'win32' ? r.toLowerCase() : r; };
  return disk(argv1) === disk(fileURLToPath(url));
}

if (isMain(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).catch(() => { console.log('{"ok":false,"error":"failed"}'); console.error(failWords({ error: 'failed' })); process.exitCode = 1; });
}
