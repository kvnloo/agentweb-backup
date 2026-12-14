import { pathToFileURL } from 'url';
import path from 'path';

// Preserve native ESM import: this backend compiles TypeScript imports to CommonJS require.
const load = new Function('url', 'return import(url)') as (url: string) => Promise<{
  recordZomaSignup: (input: SignupInput) => Promise<void>;
  signupSendsSettled: () => Promise<unknown>;
}>;
type SignupInput = { accountId: string; zoma: boolean; isNew: boolean; code?: unknown; cookies?: string };
let runtime: ReturnType<typeof load> | undefined;
let warned = false;
export async function recordZomaSignup(input: SignupInput): Promise<void> {
  try {
    runtime ??= load(pathToFileURL(path.join(__dirname, '../aim-signup.mjs')).href);
    await (await runtime).recordZomaSignup(input);
  } catch {
    // Fail open even when the optional analytics runtime cannot load, but say so once: otherwise every sign-up goes unrecorded in silence.
    if (!warned) { warned = true; console.warn('[csuite] sign-up tracking could not load; sign-ups are not being recorded (sign-up itself is unaffected)'); }
  }
}

/** Shutdown: lets a sign-up record still being sent finish (a few seconds at most). Nothing to do if none was recorded. */
export async function settleZomaSignupSends(): Promise<void> {
  try {
    if (runtime) await (await runtime).signupSendsSettled();
  } catch { /* shutdown goes on */ }
}
