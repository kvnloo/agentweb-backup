import { createAim } from './aim/index.mjs';
import { readFileSync } from 'node:fs';

export function makeSignupRecorder(aim) {
  return async function record({ accountId, zoma, isNew, code, cookies }) {
    try {
      if (zoma !== true || isNew !== true) return;
      const carried = aim.codeFrom({ aim_code: code }) || aim.codeFrom(cookies);
      // seen gives the platform a deterministic account-based event id across replicas/restarts.
      aim.seen({ accountId, isNew: true, ...(carried ? { code: carried } : {}) });
    } catch { /* Analytics must never change authentication outcomes. No identifiers logged. */ }
  };
}

let recorder;
let warned = false;
export async function recordZomaSignup(input) {
  try {
    recorder ??= makeSignupRecorder(createAim({
      config: JSON.parse(readFileSync(new URL('./aim.config.json', import.meta.url), 'utf8')),
    }));
    await recorder(input);
  } catch {
    // Disabled, missing config, import or disk errors are fail-open; said once, with no identifiers.
    if (!warned) { warned = true; console.warn('[csuite] sign-up tracking could not start; sign-ups are not being recorded (sign-up itself is unaffected)'); }
  }
}
