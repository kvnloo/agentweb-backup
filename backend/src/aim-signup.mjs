import { createAim, senderFor } from './aim/index.mjs';
import { logDir } from './aim/log.mjs';
import { readFileSync } from 'node:fs';

// What the C-suite kit needs from us for a Zoma sign-up, in one place. The caller (services/csuiteSignup.ts) keeps the record in its
// outbox first and marks it sent only when deliverSignups says C-suite took it, because the kit's own log lives on this server's
// disk and a deploy replaces the server.

let state;
let warned = false;
function init() {
  if (!state) {
    const config = JSON.parse(readFileSync(new URL('./aim.config.json', import.meta.url), 'utf8'));
    const aim = createAim({ config });
    state = { aim, sender: senderFor(logDir(config)) };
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
const inflight = new Set();

/**
 * Records each sign-up with the kit (the same event id every time, so C-suite stores a repeat once), writes the log, and sends.
 * A send already running may have read the log before these rows, so one more follows it. Returns the account ids that C-suite has
 * accepted: the send answered ok and nothing was left in the log. Anything else stays with the caller to retry.
 * items: [{ accountId, createdAt (ISO), code? }]
 */
export function deliverSignups(items) {
  const run = (async () => {
    const { aim, sender } = init();
    if (!sender) return []; // no connection key: the kit runs no sender
    const recorded = [];
    for (const it of items) {
      const carried = it.code ? aim.codeFrom({ aim_code: it.code }) : null;
      const r = aim.seen({ accountId: it.accountId, isNew: true, createdAt: it.createdAt, ...(carried ? { code: carried } : {}) });
      if (r && r.ok === true) recorded.push(it.accountId); // ok also for a repeat: the row is already in the log
    }
    if (!recorded.length) return [];
    await aim.flush();
    let last;
    for (let pass = 0; pass < 2 && Date.now() >= quietUntil; pass++) {
      last = await sender.send();
      if (last?.error === 'busy') { // the platform asked us to wait: the rows stay for a later send
        quietUntil = Date.now() + Math.min(last.retry_after ?? 60, 3600) * 1000; // capped: an hour at most
        break;
      }
    }
    return last?.ok === true && last.left === 0 ? recorded : [];
  })().catch((e) => { failOpen(e); return []; });
  inflight.add(run);
  run.finally(() => inflight.delete(run));
  return run;
}

/** Waits, at most `ms`, for sends still running, so that shutdown does not cut one off. */
export function signupSendsSettled(ms = 3000) {
  let timer;
  return Promise.race([Promise.allSettled([...inflight]), new Promise((done) => { timer = setTimeout(done, ms); })]).finally(() => clearTimeout(timer));
}
