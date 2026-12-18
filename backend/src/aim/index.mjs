// The calls a host app makes. Each one checks the shape of what it is given, builds one row that
// states what happened, and queues it for the log. No call throws, waits for the disk or the
// network, or decides what a row is worth: that is decided on the platform, from these fields.
import { createHash, randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import { enabled, guard, withSecret } from './safe.mjs';
import { makeCode, checkCode, DOORS } from './codes.mjs';
import { accountRef, credentialRef, clean, cut, hasEmail, ID_SHAPE } from './clean.mjs';
import { createLog, logDir, testRunDir } from './log.mjs';
import { pageText, CHOSEN_VALUES } from './page.mjs';
import { trailFrom, testTicket, sendTrail } from './trail.mjs';

export const KIT = Object.freeze({ name: 'aim-thin', version: '0.1.21' });
export const PATHS = Object.freeze(['web', 'api', 'cli', 'mcp', 'agent']);
const ORIGINS = ['new', 'existing', 'unknown'];
const WORD = /^[a-z][a-z0-9_]{0,31}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const KEY_LIKE = /^(sk|rk|pk)[-_]|secret|token|bearer/i;          // an API key is not a key id
const isId = (v) => (typeof v === 'string' || Number.isSafeInteger(v)) && ID.test(String(v));
const isKeyId = (v) => isId(v) && String(v).length <= 64 && !KEY_LIKE.test(String(v));
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const usable = (s) => typeof s === 'string' && s.length >= 32;
const short = (text) => createHash('sha256').update(text).digest('hex').slice(0, 24);
const no = (error) => ({ ok: false, error });
/** The answers to "who chose" a sign-up may carry: the ones the page asks for, and the older words the dashboard
 *  already reads. Any other word is left out of the row, never stored and never read as another word; the sign-up
 *  itself is still written: a wrong label must never cost a whole sign-up. */
export const CHOSEN_OK = Object.freeze([...CHOSEN_VALUES, 'human', 'agent', 'agent_chose']);
/** The words already warned about in this process: one console line per word, however often it comes. */
const warnedWords = new Set();
const secretsNamed = new Set();
export const missingSecretWords = (names) => `aim: not recorded. ${names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} not set where your app runs. Run node aim.mjs apply secrets --file .env --yes (your env file's name in place of .env), or add the three secrets to your host's settings, then restart your app.`;
/** The words a host is told when its chosenBy was not an allowed word. */
export const droppedWords = (w) => `aim: chosenBy ${JSON.stringify(cut(w, 40))} is not one of the allowed words `
  + `(${CHOSEN_VALUES.join(', ')}). It was left out, and the sign-up was still sent, with no "who chose" answer.`;
/** The words a host is told, once per process, when refunded() gets no refundId. The row is still written. */
export const NO_REFUND_ID = 'aim: refunded() was called with no refundId. Pass the refund\'s own id from your payment provider '
  + '(Stripe: refund.id) every time. Without it, one refund reported twice can be stored as two rows, and two refunds '
  + 'of the same amount as one. This refund was still recorded.';
let warnedRefund = false;

/** seen() writes a row only for an account made at most this long ago. */
export const NEW_FOR_MS = 24 * 3600 * 1000;
const SKEW_MS = 5 * 60 * 1000;                                      // a server clock a little ahead is fine
/** The shape of a sign-up code. Only this shape is read from a cookie; anything else is left alone. */
export const CODE_SHAPE = /^aim1\.[a-z]\.[0-9a-f]{16}\.[0-9a-z]{1,10}\.[0-9a-f]{24}$/;
export const COOKIE = 'aim_code';

/** A time as milliseconds: a Date, an ISO date text, or a number (below 1e11 it is read as seconds), also as text of
 *  digits only ("1795852800", "1795852800000": Firebase's metadata.createdAt is such a text). Else null. */
function toMs(v) {
  if (typeof v === 'string' && /^\d{1,16}$/.test(v.trim())) v = Number(v.trim());
  const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v)
    : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : NaN;
  return Number.isFinite(t) && t > 0 && t <= Number.MAX_SAFE_INTEGER ? Math.round(t) : null;
}

/** The sign-up code from the aim_code cookie, or null. Takes what the host has: the Cookie header text, a cookie
 *  store with get() (Next.js gives { value }), or a plain object of cookies. Never throws. */
export function codeFrom(cookies) {
  try {
    let v = null;
    if (typeof cookies === 'string') {
      for (const part of cookies.split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === COOKIE) { v = part.slice(i + 1).trim(); break; }
      }
    } else if (cookies && typeof cookies.get === 'function') {
      v = cookies.get(COOKIE);
    } else if (cookies && typeof cookies === 'object') {
      v = cookies[COOKIE];
    }
    if (v && typeof v === 'object') v = v.value;
    if (typeof v !== 'string' || v.length > 200) return null;
    v = decodeURIComponent(v).trim();
    return CODE_SHAPE.test(v) ? v : null;
  } catch { return null; }
}

/** Only the named fields are accepted; any other field, or any e-mail-shaped text, refuses the call. */
function take(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  for (const [k, v] of Object.entries(input)) {
    if (!allowed.includes(k)) return null;
    if (k !== 'page' && k !== 'headers' && k !== 'url' && hasEmail(v)) return null; // headers, url: only the trail ticket is read from them
  }
  return input;
}

/** The AI agents a page read is labelled with: [token in the User-Agent, family, class], the platform's own list
 *  (its hosting connects use the same one). 'agent': fetched for a person who asked an assistant just now; 'crawler':
 *  read ahead of time for an index or a model. Longer names before shorter ones. */
export const AI_AGENTS = Object.freeze([
  ['ChatGPT-User', 'chatgpt', 'agent'], ['OAI-SearchBot', 'chatgpt', 'crawler'], ['GPTBot', 'chatgpt', 'crawler'],
  ['Claude-User', 'claude', 'agent'], ['Claude-SearchBot', 'claude', 'crawler'], ['ClaudeBot', 'claude', 'crawler'],
  ['Perplexity-User', 'perplexity', 'agent'], ['PerplexityBot', 'perplexity', 'crawler'], ['MistralAI-User', 'mistral', 'agent'],
  ['meta-externalagent', 'meta', 'crawler'], ['Amazonbot', 'amazon', 'crawler'], ['Bytespider', 'bytedance', 'crawler'],
  ['CCBot', 'commoncrawl', 'crawler'], ['DuckAssistBot', 'duckduckgo', 'crawler'], ['cohere-ai', 'cohere', 'crawler'],
].map((a) => Object.freeze(a)));
/** The known AI agent a request names in its User-Agent, as { family, cls }, or null. Only this label is ever kept:
 *  the User-Agent itself is not stored, sent or logged, and a reader that is not on the list gets no label at all. */
export function agentOf(headers) {
  try {
    if (!headers) return null;
    const raw = typeof headers.get === 'function' ? headers.get('user-agent') : headers['user-agent'] ?? headers['User-Agent'];
    if (typeof raw !== 'string' || !raw) return null;
    const ua = raw.slice(0, 1024).toLowerCase();
    const hit = AI_AGENTS.find(([token]) => ua.includes(token.toLowerCase()));
    return hit ? { family: hit[1], cls: hit[2] } : null;
  } catch { return null; }
}

/** The kit sends its own rows: a first send a little after start, then once an hour, in this process. */
export const FIRST_SEND_MS = 2 * 60 * 1000;
export const SEND_EVERY_MS = 60 * 60 * 1000;
/** AIM_AUTO_SEND=0 (or false, off, no) stops the kit's own sending, for an install that keeps its own hourly job. */
export const autoSendOn = (env = {}) => enabled({ AIM_ENABLED: env.AIM_AUTO_SEND });
/** The shape of a platform connection key (aik_<company>_<32 letters or digits>). The kit sends only with such a key. */
export const PLATFORM_KEY = /^aik_([a-z0-9-]{1,32})_[A-Za-z0-9]{32}$/;
/** Serverless hosts, where no process stays running: the kit starts no timer there (they would be frozen between
 *  requests, or hold a request open). Such a host sends with waitUntil or its own scheduled job. */
export const SERVERLESS_HOSTS = Object.freeze(['VERCEL', 'AWS_LAMBDA_FUNCTION_NAME', 'NETLIFY',
  'K_SERVICE',                  // Google Cloud Run and Cloud Functions
  'FUNCTIONS_WORKER_RUNTIME']); // Azure Functions
export const onServerless = (env = {}) => SERVERLESS_HOSTS.some((name) => typeof env[name] === 'string' && env[name] !== '');
/** Cloudflare Workers and Pages Functions (workerd), which name themselves in navigator.userAgent. Their env holds none of
 *  the SERVERLESS_HOSTS names, but no disk there lasts or can be written, and no timer outlives a request: the kit sends
 *  there as on a serverless host. */
const onWorkers = () => { try { return globalThis.navigator?.userAgent === 'Cloudflare-Workers'; } catch { return false; } };
/** A test run of the host app (jest, vitest, node --test, or NODE_ENV=test): the kit starts no sender there, so the
 *  test runner's fake timers never meet the kit's hourly timer, and nothing is sent automatically during the run.
 *  The rows are still written, but to the test-run folder inside the log folder (testRunDir), which no sender reads:
 *  a later send from the log folder (the app's own sender or node aim/push.mjs) never sends test rows (SENIOR-581 L3).
 *  With AIM_ENABLED=0 for its tests the host writes no rows at all (PRR-574 M1). A server started with NODE_ENV=test
 *  sends nothing by itself. */
export const TEST_RUNNERS = Object.freeze(['JEST_WORKER_ID', 'VITEST', 'NODE_TEST_CONTEXT']);
export const inTestRun = (env = {}) => env.NODE_ENV === 'test'
  || TEST_RUNNERS.some((name) => typeof env[name] === 'string' && env[name] !== '');
/** The kit's own words where the hourly job's words name a command to run again. */
export const KIT_WORDS = Object.freeze({
  bad_url: 'aim: not sent. The aim.config.json your app gives the kit names no valid platform address. Correct its "platform" field, then restart your app.',
  wrong_company: "aim: not sent. The connection key where your app runs (AIM_SECRET) belongs to a different company than the one aim.config.json names. Use this company's key, then restart your app.",
  not_set: 'aim: not sent. The connection key where your app runs (AIM_SECRET) is not a C-suite connection key. Put the connection key from C-suite (Settings, then Connection keys) there, then restart your app.',
  redirect: 'aim: rows were not sent. The platform address in aim.config.json answered with a redirect, so the kit did not follow it. Nothing was lost: the rows stay on this computer. Correct its "platform" field, then restart your app.',
});
/** The one line said when a send failed before push() could answer. */
export const SEND_FAILED = 'aim: the automatic send stopped before anything was sent. Nothing was lost: the rows stay on this computer and go with the next send, in about an hour.';
/** Said once per log folder when a server started with NODE_ENV=test (no test runner) has a platform key: most likely a
 *  live server started by mistake, whose rows go to the test-run folder and are not sent (SENIOR-574 LOW). */
export const TEST_RUN_WORDS = 'aim: this is a test run (NODE_ENV=test), so rows go to the test-run folder inside your log folder and are not sent. Start your live server without NODE_ENV=test.';
/** Log folders whose test-run line (TEST_RUN_WORDS) was already said in this process. */
const testRunNamed = new Set();
/** One sender per log folder in this process, however often createAim() is called. */
const senders = new Map();
/** Log folders whose key that is set but is not a platform key was already named in this process: said once. */
const keyNamed = new Set();
/** Who writes to each log folder in this process: the first company and platform that do. A folder's sender sends every
 *  row in it with one key, so a kit of another company or platform writes no row there (folder_taken). */
const folderOwners = new Map();
const folderTakenSaid = new Set();
/** Said once per folder and company when a second company or platform of this app would write to the same log folder. */
export const folderTakenWords = (dir) => `aim: rows were not written. The log folder ${dir} already holds the rows of another company or platform in this app, and every row in one folder is sent with one connection key. Give each company its own folder: set "log_dir" in its aim.config.json, then restart your app.`;
/** The connection key without the spaces or line ends around it (a .env file saved with Windows line ends adds a CR). */
export const platformKey = (env = {}) => String((env && env.AIM_PLATFORM_KEY) || '').trim();

/** Starts the kit's own sending for one log folder: one timer for the first send and one each hour, both unref'd, so
 *  they never keep the process alive. Each send is the same push() as `node aim/push.mjs`, which takes the folder's
 *  lock (send.lock): two processes on one disk, or this and an hourly job, never send at the same time. Nothing here
 *  throws into the host app: a failed send writes one plain line (warn) and the rows wait for the next send.
 *  `timers`, `fetch` and `warn` are for tests. */
export function startSender({ config = {}, env = process.env, store, fetch, warn = console.warn,
  timers = globalThis, firstMs = FIRST_SEND_MS, everyMs = SEND_EVERY_MS, modeNow } = {}) {
  try {
    const key = store && typeof store.dir === 'string' ? store.dir : null;
    if (!key) return null;
    if (senders.has(key)) return senders.get(key);
    let running = null;
    const said = new Set();                                        // each failure line once, until a send works again
    const say = (line) => { try { if (line) warn(line); } catch { /* a broken console must not reach the host */ } };
    const sayOnce = (line) => { if (line && !said.has(line)) { said.add(line); say(line); } };
    async function once() {
      try {
        const { push, failWords } = await import('./push.mjs');
        // the check-in says the mode the rows are written in now (go-live or test-mode since the app started)
        const r = await push({ config: typeof modeNow === 'function' ? { ...config, mode: modeNow() } : config, env, log: store, fetch: fetch || globalThis.fetch });
        if (r.ok === true) { said.clear(); say(r.notice); return r; }
        if (r.skipped !== 'sending') sayOnce(KIT_WORDS[r.skipped || r.error] || failWords(r, { kit: true }) || r.notice); // "sending": another process sends these rows now
        return r;
      } catch {
        sayOnce(SEND_FAILED);
        return { ok: false, error: 'failed' };
      }
    }
    const send = () => {
      if (!running) running = once().catch(() => ({ ok: false, error: 'failed' })).finally(() => { running = null; });
      return running;
    };
    const tick = () => { send().catch(() => {}); };
    const first = timers.setTimeout(tick, firstMs + Math.floor(Math.random() * 30000)); // spread: cluster workers start together
    const every = timers.setInterval(tick, everyMs);
    for (const t of [first, every]) if (t && typeof t.unref === 'function') t.unref();
    const sender = {
      dir: key, send,
      stop: () => { try { timers.clearTimeout(first); timers.clearInterval(every); } catch { /* gone already */ } senders.delete(key); },
    };
    senders.set(key, sender);
    return sender;
  } catch { return null; }
}

/** How often a running server looks at aim.config.json for a new mode (go-live, test-mode). */
export const MODE_WATCH_MS = 2000;
const modeFiles = new Map();
/** aim.config.json beside the aim/ folder, where the install tool writes it, or null where that is not known. */
const configBeside = () => { try { return new URL('../aim.config.json', import.meta.url); } catch { return null; } };
/** Watches the config file for a new mode, so a server that runs all the time takes go-live or test-mode from its next
 *  row, with no restart. The look is fs.watchFile (it never keeps the process alive and never runs inside a call, so no
 *  call waits for the disk). Only a file of the same company and platform counts. Not watchable here: null, and the
 *  mode the app started with stays. */
export function watchMode(file, config, interval = MODE_WATCH_MS) {
  if (!file) return null;
  const key = String(file);
  let watch = modeFiles.get(key);
  if (config === undefined && watch?.owners.size === 1) return watch.owners.values().next().value;
  if (typeof config?.company !== 'string' || typeof config.platform !== 'string') return null;
  if (!watch) {
    const owners = new Map();
    // reads can end out of order: a read started before a newer one never replaces the newer one's mode for its owner
    const applied = new WeakMap();
    let nextRead = 0;
    const changed = (now) => {
      if (!(now?.mtimeMs > 0)) return;
      const readNumber = ++nextRead;
      nodeFs.readFile(file, 'utf8', (err, text) => {
        if (err) return;
        let updated;
        try { updated = JSON.parse(text); } catch { return; }
        if (typeof updated?.company !== 'string' || typeof updated.platform !== 'string') return;
        const target = owners.get(JSON.stringify([updated.company, updated.platform]));
        if (!target || readNumber <= (applied.get(target) ?? 0)) return;
        applied.set(target, readNumber);
        target.mode = updated.mode === 'live' ? 'live' : 'test';
      });
    };
    try { nodeFs.watchFile(file, { interval, persistent: false }, changed); } catch { return null; }
    watch = { file, owners, changed };
    modeFiles.set(key, watch);
  }
  const owner = JSON.stringify([config.company, config.platform]);
  if (!watch.owners.has(owner)) watch.owners.set(owner, { mode: null, file });
  return watch.owners.get(owner);
}

export function stopModeWatch() {
  for (const { file, owners, changed } of modeFiles.values()) {
    owners.clear();
    try { nodeFs.unwatchFile(file, changed); } catch { /* already gone: nothing to stop */ }
  }
  modeFiles.clear();
}

/** The sender of one log folder in this process, or null. Its send() runs one send now, or returns the one running. */
export const senderFor = (dir) => senders.get(dir) || null;
/** Stops every sender of this process (for tests and a clean shutdown). */
export function stopSenders() { for (const s of [...senders.values()]) s.stop(); }

/** Serverless (waitUntil): rows a send could not take yet, per platform and company, in this running copy of the app. */
const parked = new Map();
/** At most this many rows wait in memory; older ones past it are dropped and counted (the next ping says how many). */
export const PARKED_MAX = 1000;
const marked = new Set();
/** Serverless counts per platform and company, kept for this running copy: the hourly ping reports them. */
const counts = new Map();
const warnedSends = new Set();
/** The one line said, once per kind of failure, when a serverless send did not reach the platform: what happened in
 *  plain words (no raw code), when the rows go again, and what is lost. `why` is sendRows' error word. */
export function waitWords(why) {
  const w = String(why || 'failed');
  const http = /^http_(\d{3})$/.exec(w);
  const what = w === 'busy' ? 'The platform is busy (503 or 429) and asked the kit to wait.'
    : w === 'timeout' ? 'The platform did not answer in time.'
    : w === 'fetch_failed' ? "The platform could not be reached (network error). If this continues, check that your host allows outgoing requests to the platform's address."
    : w === 'out_of_time' ? 'The kit ran out of its 3 seconds for this request before every row was sent.'
    : http ? `The platform answered with an error (HTTP ${http[1]}). If this continues, send this line to support.`
    : 'The kit met an unexpected error. If this continues, send this line to support.';
  const when = w === 'busy' ? 'once the wait the platform asked for has passed (at most one hour)'
    : w === 'out_of_time' ? 'with the next request this instance handles'
    : w === 'http_403' ? 'with a request this instance handles at least one hour from now'
    : 'with a request this instance handles at least one minute from now';
  return `aim: some rows were not sent yet. ${what} They are sent ${when}. Up to ${PARKED_MAX.toLocaleString('en-US')} rows wait in memory; `
    + 'older rows beyond that limit are dropped and counted in the next status ping. Rows still waiting when the instance stops are lost.';
}
/** Serverless words where the hourly job's words name a command to run again: a serverless app is deployed, not run. */
export const WAIT_WORDS = Object.freeze({
  not_set: 'aim: rows were not sent. The connection key where your app runs (AIM_SECRET) is missing, or is not a C-suite connection key. '
    + 'Put the connection key from C-suite (Settings, then Connection keys) on your host with node aim.mjs host, then deploy again. '
    + "On Cloudflare Workers, also pass the Worker's env to createAim.",
  bad_url: 'aim: rows were not sent. The aim.config.json your app gives the kit names no valid platform address. Correct its "platform" field, then deploy again.',
  wrong_company: "aim: rows were not sent. The connection key where your app runs (AIM_SECRET) belongs to a different company than the one aim.config.json names. Use this company's key, then deploy again.",
  redirect: 'aim: rows were not sent. The platform address in aim.config.json answered with a redirect, so the kit did not follow it. Correct its "platform" field, then deploy again.',
  bad_key: 'aim: rows were not sent. C-suite refused the connection key in AIM_SECRET (401). Create a new connection key in C-suite (Settings, then Connection keys), '
    + "put it on your host with node aim.mjs host, then deploy again. Until then, this instance tries again once an hour. "
    + `Up to ${PARKED_MAX.toLocaleString('en-US')} rows wait in memory and are lost when the instance stops.`,
  key_type: 'aim: rows were not sent. C-suite refused the connection key in AIM_SECRET (403) because this type of key cannot send rows. '
    + 'Create a new connection key in C-suite (Settings, then Connection keys) that can send your figures, put it on your host with node aim.mjs host, '
    + 'then deploy again. Until then, this instance tries again once an hour. '
    + `Up to ${PARKED_MAX.toLocaleString('en-US')} rows wait in memory and are lost when the instance stops.`,
  rows_refused: 'aim: the platform refused some rows (for example, a row dated ahead of its clock), so they were not stored. The other '
    + 'rows were stored. Refused rows are not sent again; if this continues, send this line to support.',
});

/** A serverless send that has not ended this long after it started is taken as dead: the host stopped it (a Cloudflare
 *  Worker's request ended with no waitUntil, an AWS Lambda function was frozen when its handler returned). A send that
 *  runs ends within its time budget (3 seconds), so a live one is never taken. Its rows go with the next send, which
 *  starts at once. The platform stores a row once, so a dead send that still ends after all costs nothing. */
export const SEND_DEAD_MS = 10 * 1000;
/** True when the work ends within ms; false when the time runs out first, or when the work can never end here (on
 *  Cloudflare, a request cannot wait for a promise of a request that has ended). Never throws. */
const endsWithin = (work, ms) => new Promise((done) => {
  let timer = null;
  try { timer = setTimeout(() => done(false), ms); } catch { /* no timer here: wait for the work alone */ }
  Promise.resolve(work).then(() => done(true), () => done(false)).finally(() => { try { clearTimeout(timer); } catch { /* gone */ } });
});

/** The serverless log: rows stay in memory and go to the platform in the background, in one small batch, through
 *  the host's waitUntil (Vercel `waitUntil`, Cloudflare `ctx.waitUntil`). No file and no lock; each send has a short time
 *  budget, and no timer runs except while flush() waits. Rows a send could not take wait for the next send of this running
 *  copy. Never throws. `clock` is for tests. */
function waitLog({ config = {}, env, waitUntil, fetch, warn = console.warn, budgetMs, clock = Date.now, lambda = false } = {}) {
  const id = `${config.platform}|${config.company}`;
  if (!counts.has(id)) counts.set(id, { written: 0, dropped: 0, errors: 0, bad_lines: 0, refused: 0 });
  const stats = counts.get(id);
  let rows = [], current = null;                                   // current: the send that runs, { since, taken, dead, done }
  const deadMs = Math.max(SEND_DEAD_MS, (Number(budgetMs) || 0) + 2000);
  const age = (send) => { try { return clock() - send.since; } catch { return 0; } };
  const say = (why, line) => {
    try { if (line && !warnedSends.has(why)) { warnedSends.add(why); warn(line); } } catch { /* a broken console must not reach the host */ }
  };
  const keep = (list) => {
    const next = [...(Array.isArray(list) ? list : []), ...(parked.get(id) || [])];
    if (next.length > PARKED_MAX) { stats.dropped += next.length - PARKED_MAX; next.splice(0, next.length - PARKED_MAX); }
    if (next.length) parked.set(id, next); else parked.delete(id);
  };
  /** A send outlived the request or handler that started it. On AWS Lambda that is a handler that returned with no
   *  await aim.flush(): one line, once per process, says so. */
  const outlived = () => {
    if (!lambda || noFlushSaid) return;
    noFlushSaid = true;
    try { warn(NO_FLUSH_LAMBDA); } catch { /* a broken console must not reach the host */ }
  };
  /** A send taken as dead: the rows it took wait for the next send, and what it may still answer is not read. */
  const bury = (send) => {
    send.dead = true;
    if (send.taken) keep(send.taken);
    if (current === send) current = null;
    outlived();
  };
  async function sendSoon(send) {
    await null; await null;                                          // the rows of the same call chain go together
    if (send.dead) return { ok: false, error: 'failed' };
    const all = [...(parked.get(id) || []), ...rows];
    rows = []; parked.delete(id);
    send.taken = all;
    try {
      const { sendRows, failWords } = await import('./push.mjs');
      const r = await sendRows({ config, env, fetch: fetch || globalThis.fetch, rows: all, stats, ...(budgetMs ? { budgetMs } : {}) });
      if (send.dead) return r;                                       // its rows already wait for the next send
      keep(r.left);
      stats.refused += Number(r.refused) || 0;                       // the next ping counts them
      if (age(send) > deadMs) outlived();                            // the host froze it mid-send: its error words would mislead
      else if (r.skipped && r.skipped !== 'off') say(r.skipped, WAIT_WORDS[r.skipped] || failWords(r));
      else if (r.error) say(r.error, WAIT_WORDS[r.error] || waitWords(r.error));
      if (r.ok) warnedSends.clear();                                 // SENIOR-522 L1: a later outage is said again
      return r;
    } catch {
      if (send.dead) return { ok: false, error: 'failed' };
      keep(all);
      say('failed', waitWords('failed'));
      return { ok: false, error: 'failed' };
    }
  }
  function schedule() {
    if (current && age(current) <= deadMs) return;
    if (current) bury(current);                                      // dead: a later request or invocation sends again
    const send = { since: clock(), taken: null, dead: false, done: null };
    current = send;
    send.done = sendSoon(send).catch(() => ({ ok: false, error: 'failed' })).finally(() => {
      if (current !== send) return;
      current = null;
      if (rows.length) schedule();
    });
    try { waitUntil(send.done); } catch { /* the host refused it: the send still runs while this copy lives */ }
  }
  return {
    dir: null, stats,
    append(obj) {
      try {
        rows.push(obj); stats.written += 1;
        // Also while a send runs (SEC-522 L1). PRR-522 LOW 4, kept on purpose: the rows in that send are older, but they
        // may still be stored, so they are not dropped before its answer; once it ends, keep() and the next send drop
        // the oldest of all. Only rows past the cap within one send's 3 seconds are trimmed here, and each is counted.
        if (rows.length > PARKED_MAX) { stats.dropped += rows.length - PARKED_MAX; rows.splice(0, rows.length - PARKED_MAX); }
        schedule(); return true;
      } catch { stats.errors += 1; return false; }
    },
    /** Waits for the send that is running (for a host without waitUntil, and for tests), at most until it is taken as
     *  dead. A dead send, or one this request cannot wait for (Cloudflare: started by a request that has ended), is
     *  replaced by a new send of its rows, and flush() waits for that one. */
    flush: async () => {
      while (current) {
        const send = current;
        const left = deadMs - age(send);
        if (left > 0 && await endsWithin(send.done, left)) continue;
        if (current !== send) continue;
        bury(send);
        if (rows.length || parked.has(id)) schedule();
      }
    },
    markOnce(name) { const k = `${id}|${name}`; if (marked.has(k)) return false; marked.add(k); return true; },
  };
}
/** For tests: forgets the rows waiting in memory and the warnings already said. */
export function resetWaiting() { parked.clear(); marked.clear(); warnedSends.clear(); counts.clear(); noWaitSaid = false; noFlushSaid = false; }

/** Said once per process on Vercel when createAim is given no waitUntil (and no log). It says what happens (the rows
 *  are still sent, in the background, and some may not arrive), and only on the host that has a waitUntil to pass. */
export const NO_WAIT_UNTIL = 'aim: Rows are sent in the background without waitUntil, so Vercel may stop the function before some of them reach the platform. To send every row, pass waitUntil from @vercel/functions to createAim.';
/** The same, once per process, on Cloudflare Workers and Pages Functions (onWorkers). */
const NO_WAIT_UNTIL_WORKERS = 'aim: Rows are sent in the background without waitUntil, so Cloudflare may stop the Worker before some of them reach the platform. To send every row, pass ctx.waitUntil.bind(ctx) and the Worker\'s env to createAim.';
let noWaitSaid = false;
/** Said once per process on AWS Lambda, which has no waitUntil, when a send was still running after the handler had
 *  returned: Lambda freezes the function then, and the send is cut. Seen when the function runs again (SEND_DEAD_MS). */
export const NO_FLUSH_LAMBDA = 'aim: Rows were still being sent when your handler returned, so AWS Lambda may freeze the function before some of them reach the platform. To send every row, put await aim.flush() before each return in your handler.';
let noFlushSaid = false;
/** The stand-in for a missing waitUntil: the send is left to run while this copy of the app lives. */
const standInWait = (work) => { Promise.resolve(work).catch(() => {}); };

const remoteLive = new Set();
const remoteIdentity = (config, env) => {
  const key = platformKey(withSecret(env));
  const match = key.match(PLATFORM_KEY);
  return match && match[1] === config.company ? short(JSON.stringify([config.platform, config.company, key])) : null;
};
export function acceptRemoteMode(config, env, response) {
  if (response?.ok !== true || response.mode !== 'live') return;
  const id = remoteIdentity(config, env);
  if (!id) return;
  if (remoteLive.size >= 128 && !remoteLive.has(id)) remoteLive.delete(remoteLive.values().next().value);
  remoteLive.add(id);
}
export function effectiveMode(config, env) {
  if (config.stay_test === true) return 'test';
  return config.mode === 'live' || remoteLive.has(remoteIdentity(config, env)) ? 'live' : 'test';
}

export function createAim({ config = {}, env: given = process.env, now = Date.now, log, autoSend = true, waitUntil, sender: options = {} } = {}) {
  const env = withSecret(given);                                  // AIM_SECRET fills an old name that is not set
  const stats = { errors: 0, slow: 0, held: 0, refused: 0 };
  const on = enabled(env);
  const more = options && typeof options === 'object' ? options : {};
  const workers = onWorkers();
  // A server's own disk log (no log given, not serverless): the config file is watched for a new mode (watchMode).
  // `sender.configFile` names another file (for tests).
  const watched = !log && !onServerless(env) && !workers && !inTestRun(env) ? watchMode(typeof more.configFile === 'string' ? more.configFile : configBeside(), config,
    Number.isSafeInteger(more.modeWatchMs) && more.modeWatchMs > 0 ? more.modeWatchMs : MODE_WATCH_MS) : null;
  const modeNow = () => (watched && watched.mode) || effectiveMode(config, env);
  const paths = Array.isArray(config.paths) ? config.paths.filter((p) => PATHS.includes(p)) : [];
  // The kit sends by itself when the connection key is set: no hourly job to set up. Off with AIM_AUTO_SEND=0.
  // Not in a test run of the host app (inTestRun): no timer and no waitUntil send; the rows go to the test-run folder.
  const sending = on && autoSend !== false && autoSendOn(env) && !inTestRun(env);
  // Serverless (Vercel, Cloudflare Workers): the host passes its waitUntil, and rows go in the background. With no
  // usable key nothing is sent and one aim: line says so; the rows never go to a disk log there (it does not last).
  // A serverless host that is not handed waitUntil (and no log): one aim: line says so, once per process, and the rows go
  // through the same background send with a stand-in waitUntil. The send runs while this copy of the app lives, which
  // the host may cut short, so stats.sending is false: the kit's own numbers say the rows may not arrive.
  // Cloudflare Workers count too (onWorkers): before, a Worker not handed ctx.waitUntil got the disk log, which workerd
  // cannot write, so every row was dropped while each call answered ok.
  const noWait = sending && !log && typeof waitUntil !== 'function' && (onServerless(env) || workers);
  // the line only on Vercel and Cloudflare, the hosts with a waitUntil to pass; elsewhere (Cloud Run, Azure Functions,
  // Lambda, Netlify) there is none, so the line could not be acted on. The rows go the same way on every such host.
  // AWS Lambda gets its own line instead (NO_FLUSH_LAMBDA), and only once a send has outlived its handler: there the
  // fix is await aim.flush() before the handler returns.
  const vercelHost = typeof env.VERCEL === 'string' && env.VERCEL !== '';
  const lambdaHost = typeof env.AWS_LAMBDA_FUNCTION_NAME === 'string' && env.AWS_LAMBDA_FUNCTION_NAME !== '';
  if (noWait && !noWaitSaid && (vercelHost || workers)) {
    noWaitSaid = true;
    try { (typeof more.warn === 'function' ? more.warn : console.warn)(vercelHost ? NO_WAIT_UNTIL : NO_WAIT_UNTIL_WORKERS); } catch { /* a broken console must not reach the host */ }
  }
  if (noWait) stats.sending = false;
  const serverless = sending && !log && (typeof waitUntil === 'function' || noWait);
  const folder = inTestRun(env) ? testRunDir(logDir(config, env)) : logDir(config, env);   // SENIOR-581 L3
  const store = log || (serverless ? waitLog({ config, env: given, waitUntil: noWait ? standInWait : waitUntil, ...more, lambda: noWait && lambdaHost })
    : createLog({ dir: folder }));
  const recent = new Set();                                        // payment rows written by this process
  // A disk log folder belongs to the first company and platform that write to it in this process (folderOwners): its
  // one sender sends every row in it with that one's key. A kit of another company or platform writes nothing there.
  const folderKey = store && typeof store.dir === 'string' ? store.dir : null;
  const owner = JSON.stringify([config.company ?? null, config.platform ?? null]);
  if (on && folderKey !== null && !folderOwners.has(folderKey)) folderOwners.set(folderKey, owner);
  const folderTaken = on && folderKey !== null && folderOwners.get(folderKey) !== owner;
  if (folderTaken && !folderTakenSaid.has(`${folderKey}\n${owner}`)) {
    folderTakenSaid.add(`${folderKey}\n${owner}`);
    try { (typeof more.warn === 'function' ? more.warn : console.warn)(folderTakenWords(folderKey)); } catch { /* a broken console must not reach the host */ }
  }
  // Timers only where a process stays running: not on a serverless host (there, waitUntil or a scheduled job sends), and
  // not in a test run of the host app (inTestRun).
  // A key that is set but is not a platform key (a typo, quotes) starts no sender and is named once, in plain words: the
  // customer must not learn of it only when the checklist turns red. A key that is not set at all stays silent. The key
  // is read without the spaces or line ends around it (platformKey). With waitUntil, the send itself names a bad key
  // (WAIT_WORDS.not_set), with the same trimmed read in push.mjs.
  if (sending && !serverless && !folderTaken && !onServerless(env) && !inTestRun(env)) {
    const key = platformKey(env);
    if (PLATFORM_KEY.test(key)) startSender({ config, env: given, store, ...more, modeNow });
    else if (key && typeof store.dir === 'string' && !keyNamed.has(store.dir)) {
      keyNamed.add(store.dir);
      try { (typeof more.warn === 'function' ? more.warn : console.warn)(KIT_WORDS.not_set); } catch { /* a broken console must not reach the host */ }
    }
  }
  // SENIOR-574 LOW: NODE_ENV=test with no test runner and a platform key is most likely a live server started by mistake.
  // Its rows are not sent, so one line says so, once per log folder. Under a test runner the kit says nothing, so the
  // host's test output stays clean.
  if (on && autoSend !== false && autoSendOn(env) && env.NODE_ENV === 'test' && !inTestRun({ ...env, NODE_ENV: '' })
    && PLATFORM_KEY.test(platformKey(env)) && !testRunNamed.has(folder)) {
    testRunNamed.add(folder);
    try { (typeof more.warn === 'function' ? more.warn : console.warn)(TEST_RUN_WORDS); } catch { /* a broken console must not reach the host */ }
  }

  let heldWhy = null;
  const kept = (ok) => (ok || !heldWhy ? { ok } : { ok: false, error: 'held', held: heldWhy });
  function write(type, fields, data, eventId) {
    if (folderTaken) { heldWhy = null; return false; }            // the folder is another company's: see folderOwners
    // Serverless: the first row of each running copy brings one install row with it, so the install is recorded with
    // no call for it (the hourly job's run() does the same on a server). The row says `serverless`: the platform keeps
    // the first one (later ones are "already") and never takes a new running copy for a reinstall.
    if (serverless && type !== 'kit.installed' && store.markOnce('installed')) installRow(KIT.version);
    const row = { v: 1, event_id: eventId || `e_${randomBytes(12).toString('hex')}`, ts: now(), type, mode: modeNow(),
      account_ref: null, credential_ref: null, code_id: null, ...fields, data };
    const c = clean(row);
    heldWhy = c.held;
    if (c.held) { stats.held += 1; return false; }
    return store.append(c.changed ? { e: c.row, cleaned: true } : { e: c.row });
  }
  const installRow = (version) => write('kit.installed', {}, { version, kit: KIT.name, paths, ...(serverless ? { serverless: true } : {}) });
  /** Sends a trail answer in the background (the host's waitUntil keeps a serverless copy alive for it). */
  const tell = (ticket, door) => {
    const told = sendTrail({ config, key: platformKey(env), ticket, door, kit: KIT.version, fetch: more.fetch });
    if (typeof waitUntil === 'function') { try { waitUntil(told); } catch { /* sent anyway */ } }
    return told;
  };
  const call = (allowed, fallback, fn) => (input) => {
    if (!on) return fallback;
    return guard(() => {
      const a = take(input === undefined ? {} : input, allowed);
      if (!a) { stats.refused += 1; return no('not_accepted'); }
      return fn(a);
    }, fallback, stats);
  };
  const acct = (id) => (usable(env.AIM_SALT) && isId(id) ? accountRef(env.AIM_SALT, id) : null);
  const cred = (id) => (usable(env.AIM_KEYS_SECRET) && isKeyId(id) ? credentialRef(env.AIM_KEYS_SECRET, id) : null);
  const lacks = (...names) => {
    const gone = names.filter((n) => !usable(env[n]));
    if (!gone.length) return null;
    const warning = missingSecretWords(gone);
    if (!secretsNamed.has(gone.join())) {
      if (secretsNamed.size >= 20) secretsNamed.clear();
      secretsNamed.add(gone.join());
      try { (typeof more.warn === 'function' ? more.warn : console.warn)(warning); } catch {}
    }
    return { ok: false, error: 'missing_secret', missing: gone, warning };
  };
  const remember = (id, ok) => { if (ok) { if (recent.size >= 5000) recent.clear(); recent.add(id); } return ok; };
  const seenIds = new Set();                                       // accounts seen() wrote a row for in this process

  /** The sign-up row, for signup() and seen(). The path and the account are already checked. */
  function record(a, account_ref, eventId) {
    if (a.code !== undefined && typeof a.code !== 'string') return no('bad_input');
    if (a.createdAt !== undefined && !count(a.createdAt)) return no('bad_input');
    // a word that is not allowed is dropped: never stored, never guessed into another word. The sign-up goes on.
    const bad = a.chosenBy !== undefined && a.chosenBy !== null && !CHOSEN_OK.includes(a.chosenBy);
    const chosen = bad ? null : a.chosenBy;
    const checked = checkCode(env.AIM_CODES_SECRET, a.code, now());
    const presented = checked.status !== 'absent';
    const data = { path: a.path, code_presented: presented, channel: presented ? 'ai' : 'none', code_status: checked.status,
      origin: ORIGINS.includes(a.origin) ? a.origin : 'unknown', answer_state: chosen ? 'answered' : 'none' };
    if (chosen) data.chosen_by = chosen;
    if (checked.door) data.door = checked.door;
    if (a.createdAt !== undefined) data.account_created_at = a.createdAt;
    const logged = write('signup.created', { account_ref, code_id: checked.code_id }, data, eventId);
    if (!bad) return { ok: logged, code_id: checked.code_id };
    const warning = droppedWords(a.chosenBy);
    const word = cut(a.chosenBy, 40);
    if (!warnedWords.has(word)) { if (warnedWords.size >= 100) warnedWords.clear(); warnedWords.add(word); console.warn(warning); }
    return { ok: logged, code_id: checked.code_id, dropped: { field: 'chosenBy', allowed: [...CHOSEN_VALUES] }, warning };
  }

  const api = {
    stats, log: store,

    /** "Send a test": the platform's direct check, GET /aim-test?n=<ticket> (the host adds that route and passes its
     *  address or headers here). It writes no row and tells the platform this app is running. It never turns a page's
     *  check green by itself: only a page visit does. */
    answerTest: call(['headers', 'url', 'n'], { ok: false, trail: false }, (a) => {
      const ticket = testTicket(a);
      if (!ticket) return { ...no('bad_input'), trail: false };
      return { ok: true, trail: true, logged: false, told: tell(ticket, null) };
    }),

    /** A doc or page was read through a door. Hands back a one-time code and the lines to show with it. */
    servePage: call(['door', 'page', 'headers'], { ok: false, code: null, text: '' }, (a) => {
      const lack = DOORS[a.door] ? lacks('AIM_CODES_SECRET') : null;
      if (lack) return { ...lack, code: null, text: '' };
      const made = DOORS[a.door] ? makeCode(env.AIM_CODES_SECRET, a.door, now()) : null;
      if (!made) return { ...no('bad_input'), code: null, text: '' };
      // "Send a test": a visit of the platform's test trail writes no row; this app tells the platform at once.
      const ticket = trailFrom(a.headers);
      if (ticket) return { ok: true, trail: true, logged: false, code: made.code, text: pageText(made.code), told: tell(ticket, a.door) };
      const data = { surface: a.door };
      if (typeof a.page === 'string') data.page = a.page;            // cleaned (and marked) in write()
      const agent = agentOf(a.headers);                              // a known AI agent's name, never the User-Agent
      if (agent) { data.ua_family = agent.family; data.ua_class = agent.cls; }
      const logged = write('doc.read', { code_id: made.code_id }, data);
      return { ok: true, logged, code: made.code, text: pageText(made.code) };
    }),

    /** An account was created. `code` and `chosenBy` are the two optional sign-up fields, as received. */
    signup: call(['accountId', 'path', 'code', 'origin', 'chosenBy', 'createdAt'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!account_ref || !PATHS.includes(a.path)) return no('bad_input');
      if (!paths.includes(a.path)) return no('path_off');
      return record(a, account_ref);
    }),

    /** One line for a website: call it on any request that has the signed-in user. It writes one sign-up row for an
     *  account made in the last 24 hours, and nothing for an older one. `createdAt` is when the account was made
     *  (a Date, an ISO date text, or a number of milliseconds or seconds); `isNew: true` can be given instead.
     *  `code` is what codeFrom(cookies) found. The row's id is made from the account, so the same account sent
     *  again after a restart, or from a second server, is stored once on the platform. */
    seen: call(['accountId', 'createdAt', 'isNew', 'code', 'chosenBy', 'path'], no('skipped'), (a) => {
      if (a.path !== undefined && a.path !== 'web') return no('web_only');
      if (a.isNew !== undefined && typeof a.isNew !== 'boolean') return no('bad_input');
      let made;
      if (a.createdAt !== undefined && a.createdAt !== null) {
        made = toMs(a.createdAt);
        if (made === null || made > now() + SKEW_MS) return no('bad_input');
        if (now() - made > NEW_FOR_MS) return no('not_new');            // checked first: cheap on every request
      } else if (a.isNew !== true) return no(a.isNew === false ? 'not_new' : 'bad_input');
      if (!isId(a.accountId)) return no('bad_input');
      const id = String(a.accountId);
      if (seenIds.has(id)) return { ok: true, repeat: true };
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(id);
      if (!account_ref) return no('bad_input');
      if (!paths.includes('web')) return no('path_off');
      const code = a.code === null ? undefined : a.code;
      const r = record({ path: 'web', code, chosenBy: a.chosenBy, origin: 'new', createdAt: made }, account_ref,
        `e_${short(`signup:${account_ref}`)}`);
      if (r.ok) { if (seenIds.size >= 5000) seenIds.clear(); seenIds.add(id); }
      return r;
    }),

    /** The sign-up code a visitor brought, from the aim_code cookie, or null. */
    codeFrom,

    /** A live API key was issued. `keyId` is the host's id of the key, never the key itself.
     *  `signupCodeId` is the code id signup() returned for this account, if the host kept one with the account. */
    liveKey: call(['accountId', 'keyId', 'path', 'origin', 'signupCodeId'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT', 'AIM_KEYS_SECRET');
      if (lack) return lack;
      const account_ref = acct(a.accountId), credential_ref = cred(a.keyId);
      if (!account_ref || !credential_ref || (a.path !== undefined && !PATHS.includes(a.path))) return no('bad_input');
      const kept = a.signupCodeId === undefined || a.signupCodeId === null ? null : a.signupCodeId;
      if (kept !== null && !/^c_[0-9a-f]{16}$/.test(String(kept))) return no('bad_input');
      // ai_tag states one fact: the host's account record carries a code id from its sign-up
      const data = { path: a.path || null, ai_tag: kept !== null, origin: ORIGINS.includes(a.origin) ? a.origin : 'unknown' };
      return { ok: write('key.issued', { account_ref, credential_ref, code_id: kept }, data) };
    }),

    /** Usage of one key on one UTC day, as running totals for that day (send it again as the day goes on). */
    usage: call(['accountId', 'keyId', 'day', 'calls', 'units'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT', 'AIM_KEYS_SECRET');
      if (lack) return lack;
      const account_ref = acct(a.accountId), credential_ref = cred(a.keyId);
      if (!account_ref || !credential_ref || !DAY.test(String(a.day)) || !count(a.calls)) return no('bad_input');
      if (a.units !== undefined && !count(a.units)) return no('bad_input');
      return { ok: write('usage.daily', { account_ref, credential_ref }, { day: a.day, calls: a.calls, units: a.units ?? 0 }) };
    }),

    /** A payment was paid, as the payment provider reported it. `amount` is in whole cents. */
    paid: call(['accountId', 'paymentId', 'amount', 'currency', 'livemode', 'objectType', 'labelWritten', 'paidAt'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!account_ref || !ID_SHAPE.test(String(a.paymentId)) || !count(a.amount)) return no('bad_input');
      if (!/^[a-z]{3}$/.test(String(a.currency)) || typeof a.livemode !== 'boolean') return no('bad_input');
      if (a.paidAt !== undefined && !count(a.paidAt)) return no('bad_input');
      if (a.objectType !== undefined && !WORD.test(String(a.objectType))) return no('bad_input');
      if (recent.has(`paid:${a.paymentId}`)) return { ok: true, repeat: true };
      // In test mode (the config's "mode", "test" until the install tool's go-live) every payment is written as
      // test money, so nothing from a test install is counted as real money. What the provider said is kept beside it.
      // The row's mode and its livemode come from one read of the mode, so they always agree.
      const mode = modeNow();
      const data = { object_id: a.paymentId, object_type: a.objectType || 'payment', amount: a.amount, currency: a.currency,
        livemode: mode === 'live' ? a.livemode : false, metadata_written: a.labelWritten === true, paid_at: a.paidAt ?? now() };
      if (mode !== 'live') data.provider_livemode = a.livemode;
      return kept(remember(`paid:${a.paymentId}`, write('payment.paid', { account_ref, mode }, data, `e_${short(`paid:${a.paymentId}`)}`)));
    }),

    /** A payment was refunded. `paymentId` is the id that was given to paid(). `refundId` is needed: the payment
     *  provider's own id of this refund (Stripe: refund.id). Without it a refund reported twice, once with it and
     *  once without, is two rows, and two refunds of the same amount are one row. A call without it is still
     *  written as before, and the host is told once (console.warn and `warning`). */
    refunded: call(['accountId', 'paymentId', 'refundId', 'amount'], no('skipped'), (a) => {
      const lack = lacks('AIM_SALT');
      if (lack) return lack;
      const account_ref = acct(a.accountId);
      if (!account_ref || !ID_SHAPE.test(String(a.paymentId)) || !count(a.amount)) return no('bad_input');
      if (a.refundId !== undefined && !ID_SHAPE.test(String(a.refundId))) return no('bad_input');
      const id = `refund:${a.paymentId}:${a.refundId || a.amount}`;
      const told = a.refundId ? null : NO_REFUND_ID;
      if (told && !warnedRefund) { warnedRefund = true; console.warn(told); }
      const said = (r) => (told ? { ...r, warning: told } : r);
      if (recent.has(id)) return said({ ok: true, repeat: true });
      const data = { object_id: a.paymentId, amount: a.amount };
      if (a.refundId) data.refund_id = a.refundId;
      return said(kept(remember(id, write('payment.refunded', { account_ref }, data, `e_${short(id)}`))));
    }),

    /** Written once per log folder, at install. Serverless: once per running copy, and the kit already does it itself. */
    installed: call(['version'], no('skipped'), (a) => {
      if (!store.markOnce('installed')) return { ok: true, repeat: true };
      return { ok: installRow(typeof a.version === 'string' ? cut(a.version, 20) : KIT.version) };
    }),

    /** Waits until queued rows are on disk, or, on a serverless host, until the background send of this copy has ended.
     *  On a host with no waitUntil (AWS Lambda, a Worker not handed ctx), await it before the handler returns: the host
     *  freezes or stops the function then, and a send still running is lost. A send left from an earlier request that
     *  can no longer end is not waited for: its rows go again, in a send this call waits for. */
    flush: () => store.flush().catch(() => {}),
  };
  // A kit whose log folder is another company's (folderOwners): the calls that write a row answer folder_taken. A page
  // is still served with its code (its read is not written), and a test visit is still answered with this kit's key.
  if (folderTaken) {
    for (const name of ['signup', 'seen', 'liveKey', 'usage', 'paid', 'refunded', 'installed']) api[name] = () => no('folder_taken');
  }
  return api;
}
