/**
 * ENG-3808 — the page that names the Zoma account before an ad account is connected to it.
 *
 * A connect link is a bearer link: whoever opens it and approves on the ad platform connects THEIR ad account to the
 * Zoma login the link was made for. Someone could send theirs to another person. So no ad account is saved before the
 * person has seen the full email of that Zoma account and clicked Connect.
 *
 * One exception: the browser sign-up (zomaDeviceFlow.ts), when the person signed in to that Zoma account in this same
 * browser moments ago. Two cookies prove it, and only our own responses can set them:
 *   1. /activate gives the browser the `state` of the sign-in it starts, with a new random part each time.
 *   2. The sign-in callback marks the browser only if it brings that same state. A callback or a Meta link copied from
 *      another browser has no matching cookie, so that person gets the page.
 */
import crypto from 'crypto';
import type { BrowserStep } from './zomaDeviceFlow';

const CONFIRM_WARNING = 'Only continue if that is your Zoma account: a link like this can be sent to you by someone else.';

/** A usable email address, trimmed; null when there is none. */
const plainEmail = (email: unknown): string | null =>
  (typeof email === 'string' && /^[^@\s]+@[^@\s]+$/.test(email.trim()) ? email.trim() : null);

/** The Zoma login's email from the user row; undefined when unknown. */
export const zomaUserEmail = async (userId: string): Promise<string | undefined> => {
  const user = await (await import('../services/db')).userDb.getUserById(userId);
  return typeof user?.email === 'string' ? user.email : undefined;
};

/**
 * The FULL email of the Zoma account the link connects, shown on the confirm page so a link someone else sent cannot
 * look right to the person who opens it (a masked address matches every account that starts with the same letter at
 * the same domain). The link is already a secret bearer link, so showing the address to its holder discloses nothing
 * new. null when the account has no usable email or it cannot be read: nothing may be connected then.
 */
export async function zomaAccountEmail(userId: string, getUserEmail: ((userId: string) => Promise<string | undefined>) | undefined): Promise<string | null> {
  try {
    return plainEmail(await getUserEmail?.(userId));
  } catch {
    return null;
  }
}

/** What the person and the waiting agent read when `zomaAccountEmail` is null at a callback. */
export const NO_ACCOUNT_EMAIL = 'Zoma could not read the email of the Zoma account this link belongs to, so nothing was connected. Please try again in a moment.';

type PickStep = Extract<BrowserStep, { kind: 'pick_account' }>;

const SHOWN_TTL_MS = 10 * 60 * 1000; // as long as the parked login behind the page lives

/**
 * The confirm page is the answer to a callback whose code works once. Reloading the page repeats that callback, so the
 * page is kept for the same request instead of spending the code again and losing an approved login. A request that is
 * still running is shared too. Only the confirm page is kept: any other answer is worked out again.
 */
export class ShownConfirmPages {
  private readonly shown = new Map<string, { at: number; step: Promise<{ kind: string }> }>();

  async open<T extends { kind: string }>(request: unknown, run: () => Promise<T>): Promise<T> {
    const now = Date.now();
    for (const [k, v] of this.shown) if (v.at + SHOWN_TTL_MS <= now) this.shown.delete(k);
    const key = crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const hit = this.shown.get(key);
    if (hit) return hit.step as Promise<T>;
    const step = run();
    this.shown.set(key, { at: now, step });
    try {
      const answer = await step;
      if (answer.kind !== 'pick_account') this.shown.delete(key);
      return answer;
    } catch (error) {
      this.shown.delete(key);
      throw error;
    }
  }
}

/** "Connect <platform> Ads": the Zoma account, the warning, the ad accounts and the Connect button. */
export function confirmConnectStep(params: {
  platform: 'Meta' | 'Google' | 'LinkedIn' | 'X';
  action: string;
  token: string;
  accounts: PickStep['accounts'];
  zomaAccount: string;
  problem?: string;
}): PickStep {
  return {
    kind: 'pick_account',
    action: params.action,
    token: params.token,
    accounts: params.accounts,
    title: `Connect ${params.platform} Ads`,
    ...(params.problem ? { message: params.problem, alert: true } : {}),
    confirm: { zomaAccount: params.zomaAccount, warning: CONFIRM_WARNING },
    note: `Connecting only reads your accounts; nothing is created or changed in ${params.platform}.`,
    submitLabel: 'Connect',
  };
}

const STATE = /^([0-9a-f]{64})(?:\.[0-9a-f]{32})?$/;

/** The sign-in state of one visit to /activate. */
export const newSignInState = (deviceId: string): string => `${deviceId}.${crypto.randomBytes(16).toString('hex')}`;

/** The setup a sign-in state belongs to; null when malformed. A state made before the random part existed still counts. */
export const signInStateDevice = (state: unknown): string | null => (typeof state === 'string' && STATE.exec(state)?.[1]) || null;

type SetupCookie = 'zoma_setup_start' | 'zoma_setup_browser';

// `__Host-` keeps every other host, also a sibling *.agentweb.pro one, from planting the cookie. It needs https.
const cookieName = (name: SetupCookie, backendUrl: string) => (backendUrl.startsWith('https://') ? `__Host-${name}` : name);

export function setupCookie(name: SetupCookie, value: string, maxAgeSec: number, backendUrl: string): string {
  const secure = backendUrl.startsWith('https://') ? '; Secure' : '';
  return `${cookieName(name, backendUrl)}=${value}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secure}`;
}

export function readSetupCookie(cookieHeader: string | undefined, name: SetupCookie, backendUrl: string): string | undefined {
  const wanted = cookieName(name, backendUrl);
  for (const part of (cookieHeader ?? '').split(';')) {
    const [n, ...rest] = part.trim().split('=');
    if (n === wanted) return rest.join('=');
  }
  return undefined;
}
