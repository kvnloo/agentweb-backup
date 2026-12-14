import { createAim, senderFor } from './aim/index.mjs';
import { logDir } from './aim/log.mjs';
import { readFileSync } from 'node:fs';

// Left alone the kit sends 2 minutes after its first use and then hourly, from a log on this server's own disk, and a
// deploy replaces the server, so rows still waiting are lost. Send as soon as the row is on disk. A send already running
// may have read the log before this row, so one more follows it. Sign-up waits for neither.
let sending = Promise.resolve();
let quietUntil = 0;
function sendNow(aim, sender) {
  if (!sender) return; // no connection key: the kit runs no sender
  const send = () => (Date.now() < quietUntil ? undefined : sender.send().then((r) => {
    // The platform asked us to wait: the row stays in the log for the hourly send.
    if (r?.error === 'busy') quietUntil = Date.now() + Math.min(r.retry_after ?? 60, 3600) * 1000; // capped: an hour at most
  }));
  sending = aim.flush().then(send).then(send).catch(() => {});
}

/** Waits, at most `ms`, for a sign-up send still running, so that shutdown does not cut it off. */
export function signupSendsSettled(ms = 3000) {
  let timer;
  return Promise.race([sending, new Promise((done) => { timer = setTimeout(done, ms); })]).finally(() => clearTimeout(timer));
}

export function makeSignupRecorder(aim, written = () => {}) {
  return async function record({ accountId, zoma, isNew, code, cookies }) {
    try {
      if (zoma !== true || isNew !== true) return;
      const carried = aim.codeFrom({ aim_code: code }) || aim.codeFrom(cookies);
      // seen gives the platform a deterministic account-based event id across replicas/restarts.
      aim.seen({ accountId, isNew: true, ...(carried ? { code: carried } : {}) });
      written();
    } catch { /* Analytics must never change authentication outcomes. No identifiers logged. */ }
  };
}

let recorder;
let warned = false;
export async function recordZomaSignup(input) {
  try {
    if (!recorder) {
      const config = JSON.parse(readFileSync(new URL('./aim.config.json', import.meta.url), 'utf8'));
      const aim = createAim({ config });
      recorder = makeSignupRecorder(aim, () => sendNow(aim, senderFor(logDir(config))));
    }
    await recorder(input);
  } catch {
    // Disabled, missing config, import or disk errors are fail-open; said once, with no identifiers.
    if (!warned) { warned = true; console.warn('[csuite] sign-up tracking could not start; sign-ups are not being recorded (sign-up itself is unaffected)'); }
  }
}
