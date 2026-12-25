/**
 * Reports ZOMA sign-ups that came from zomamcp.com to Meta, so our own ads can optimise for them.
 *
 * Off unless ZOMA_META_EVENTS_ENABLED is exactly "true": then nothing is stored, queued or sent.
 *  - Only a visit the site was allowed to record (US, no Global Privacy Control) can lead to an event. No visit on record, no event.
 *  - Only the account email is sent, hashed. Nothing read from a customer's ad accounts is ever used here.
 *  - The IP and user agent come from the site visit; the sign-up request may come from an assistant's server.
 *  - One CompleteRegistration and one StartTrial per account, enforced by the event's key.
 *  - Nothing here may fail a sign-up or a payment: the two hooks catch everything.
 */
import { createHash } from 'crypto';
import { safeAdVisitId } from './zomaAdVisitId';
import { ZomaAdEventStore } from './zomaAdEventStore';

const ATTRIBUTION_WINDOW_MS = 7 * 24 * 3600 * 1000;
const MAX_ATTEMPTS = 12;
const BATCH = 50;
const FB_COOKIE = /^fb\.\d\.\d{10,16}\.[\w.-]{1,500}$/;
const UTM_KEY = /^utm_(source|medium|campaign|content|term)$/;

export interface AdVisit {
  vid: string;
  fbp?: string;
  fbc?: string;
  landingUrl: string;
  utm: Record<string, string>;
  ip?: string;
  userAgent?: string;
  /** Epoch ms. */
  at: number;
}

export interface MetaEvent {
  event_name: 'CompleteRegistration' | 'StartTrial';
  event_time: number;
  event_id: string;
  action_source: 'website';
  event_source_url: string;
  user_data: { em: string[]; fbp?: string; fbc?: string; client_ip_address?: string; client_user_agent?: string };
  custom_data?: { value: number; currency: string };
}

export interface PendingEvent { eventId: string; payload: MetaEvent; attempts: number; nextAttemptAt: number }

export interface AdEventStore {
  saveVisit(visit: AdVisit): Promise<void>;
  getVisit(vid: string): Promise<AdVisit | null>;
  /** False when this event was already queued. */
  enqueue(event: MetaEvent, vid: string, now: number): Promise<boolean>;
  due(now: number, limit: number): Promise<PendingEvent[]>;
  /** Moves the next attempt to `retryAt`. False when another instance got there first. */
  claim(event: PendingEvent, retryAt: number): Promise<boolean>;
  markSent(eventId: string): Promise<void>;
  markFailed(eventId: string, error: string, final: boolean): Promise<void>;
  /** Deletes a visit and the content of its unsent events. */
  forget(vid: string): Promise<void>;
}

export interface AdEventUsers {
  getUser(userId: string): Promise<{ email?: string; zomaAdVisit?: { vid: string } | null } | null | undefined>;
  setVisit(userId: string, visit: { vid: string; utm: Record<string, string> } | null): Promise<unknown>;
}

export interface AdEventDeps { store: AdEventStore; users: AdEventUsers; enabled: () => boolean; now: () => number; wait: (ms: number) => Promise<unknown> }

export const zomaAdEventsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.ZOMA_META_EVENTS_ENABLED === 'true';

let store: ZomaAdEventStore | undefined;
const defaultStore = () => (store ??= new ZomaAdEventStore());
export const defaultAdEventDeps = (): AdEventDeps => ({
  store: defaultStore(),
  users: {
    getUser: async (id) => (await import('./db')).userDb.getUserById(id),
    setVisit: async (id, visit) => (await import('./db')).userDb.updateUser(id, { zomaAdVisit: visit }),
  },
  enabled: zomaAdEventsEnabled,
  now: Date.now,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

const warn = (step: string, error: unknown) => console.warn(`[zoma-ad-events] ${step}:`, error instanceof Error ? error.name : 'UnknownError');

/** POST /api/zoma/attribution. Returns the HTTP status. */
export async function recordAdVisit(
  body: unknown,
  req: { ip?: string; userAgent?: string; gpc: boolean },
  deps: AdEventDeps = defaultAdEventDeps(),
): Promise<204 | 400> {
  if (!deps.enabled() || req.gpc) return 204;
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const vid = safeAdVisitId(b.vid);
  if (!vid) return 400;
  let landing: URL;
  try { landing = new URL(String(b.landing_url)); } catch { return 400; }
  if (landing.protocol !== 'https:' || !/^(www\.)?zomamcp\.com$/.test(landing.hostname)) return 400;
  const cookie = (v: unknown) => (typeof v === 'string' && FB_COOKIE.test(v) ? v : undefined);
  const utm: Record<string, string> = {};
  if (b.utm && typeof b.utm === 'object') {
    for (const [k, v] of Object.entries(b.utm)) if (UTM_KEY.test(k) && typeof v === 'string') utm[k] = v.slice(0, 200);
  }
  const fbp = cookie(b.fbp);
  const fbc = cookie(b.fbc);
  await deps.store.saveVisit({
    vid, landingUrl: (landing.origin + landing.pathname).slice(0, 500), utm, at: deps.now(),
    ...(fbp ? { fbp } : {}), ...(fbc ? { fbc } : {}),
    ...(req.ip ? { ip: req.ip } : {}), ...(req.userAgent ? { userAgent: req.userAgent.slice(0, 500) } : {}),
  });
  return 204;
}

export function buildMetaEvent(name: MetaEvent['event_name'], eventId: string, email: string, visit: AdVisit, now: number, value?: number): MetaEvent {
  return {
    event_name: name,
    event_time: Math.floor(now / 1000),
    event_id: eventId,
    action_source: 'website',
    event_source_url: visit.landingUrl,
    user_data: {
      em: [createHash('sha256').update(email.trim().toLowerCase()).digest('hex')],
      ...(visit.fbp ? { fbp: visit.fbp } : {}),
      ...(visit.fbc ? { fbc: visit.fbc } : {}),
      ...(visit.ip ? { client_ip_address: visit.ip } : {}),
      ...(visit.userAgent ? { client_user_agent: visit.userAgent } : {}),
    },
    ...(value === undefined ? {} : { custom_data: { value, currency: 'USD' } }),
  };
}

export type AdEventOutcome = 'queued' | 'duplicate' | 'disabled' | 'no_visit' | 'error';

async function recentVisit(vid: string, deps: AdEventDeps): Promise<AdVisit | null> {
  const visit = await deps.store.getVisit(vid);
  return visit && deps.now() - visit.at <= ATTRIBUTION_WINDOW_MS ? visit : null;
}

const LINK_RETRY_MS = [1_000, 5_000, 15_000];

/** Call once, right after a NEW ZOMA account is stored. Never on sign-in or a new device. Never throws. */
export async function onZomaAccountCreated(
  account: { userId: string; email: string; vid?: string },
  deps: AdEventDeps = defaultAdEventDeps(),
): Promise<AdEventOutcome> {
  try {
    if (!deps.enabled()) return 'disabled';
    const vid = safeAdVisitId(account.vid);
    const visit = vid ? await recentVisit(vid, deps) : null;
    if (!visit) return 'no_visit';
    // The event first: a failed account write must not lose the sign-up.
    const queued = await deps.store.enqueue(buildMetaEvent('CompleteRegistration', `zoma_reg_${account.userId}`, account.email, visit, deps.now()), visit.vid, deps.now());
    // ENG-3655: the write finds the account through an index that can lag behind a new account, so try again.
    const link = { vid: visit.vid, utm: visit.utm };
    for (const ms of LINK_RETRY_MS) {
      try {
        await deps.users.setVisit(account.userId, link);
        return queued ? 'queued' : 'duplicate';
      } catch { await deps.wait(ms); }
    }
    await deps.users.setVisit(account.userId, link);
    return queued ? 'queued' : 'duplicate';
  } catch (error) {
    warn('sign-up not recorded', error);
    return 'error';
  }
}

/** Call from the verified Stripe webhook when the trial fee is paid. Never throws. */
export async function onZomaTrialPaid(userId: string, amountCents: number, deps: AdEventDeps = defaultAdEventDeps()): Promise<AdEventOutcome> {
  try {
    if (!deps.enabled()) return 'disabled';
    const user = await deps.users.getUser(userId);
    const vid = safeAdVisitId(user?.zomaAdVisit?.vid);
    const visit = vid ? await recentVisit(vid, deps) : null;
    if (!user?.email || !visit) return 'no_visit';
    const event = buildMetaEvent('StartTrial', `zoma_trial_${userId}`, user.email, visit, deps.now(), amountCents / 100);
    return (await deps.store.enqueue(event, visit.vid, deps.now())) ? 'queued' : 'duplicate';
  } catch (error) {
    warn('trial not recorded', error);
    return 'error';
  }
}

/** An opt-out request: deletes the visit and unsent events, and unlinks the visit so no later event can be sent. */
export async function forgetAdVisit(userId: string, deps: AdEventDeps = defaultAdEventDeps()): Promise<boolean> {
  const vid = safeAdVisitId((await deps.users.getUser(userId))?.zomaAdVisit?.vid);
  if (!vid) return false;
  await deps.store.forget(vid);
  await deps.users.setVisit(userId, null);
  return true;
}

export interface MetaSendConfig { datasetId: string; version: string; token: string; testEventCode?: string }
export function metaSendConfig(env: NodeJS.ProcessEnv = process.env): MetaSendConfig | null {
  const datasetId = env.ZOMA_META_DATASET_ID?.trim();
  const token = env.ZOMA_META_CAPI_TOKEN?.trim();
  if (!datasetId || !token) return null;
  const testEventCode = env.ZOMA_META_TEST_EVENT_CODE?.trim();
  return { datasetId, token, version: env.ZOMA_META_GRAPH_VERSION?.trim() || 'v25.0', ...(testEventCode ? { testEventCode } : {}) };
}

export async function sendMetaEvent(
  event: MetaEvent, cfg: MetaSendConfig, fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; retry: boolean; error: string }> {
  try {
    const res = await fetchImpl(`https://graph.facebook.com/${cfg.version}/${cfg.datasetId}/events`, {
      method: 'POST',
      // The token goes in a header so it never lands in a URL log.
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ data: [event], ...(cfg.testEventCode ? { test_event_code: cfg.testEventCode } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as { events_received?: number; error?: { code?: number; is_transient?: boolean } };
    if (res.ok && body.events_received === 1) return { ok: true };
    const code = body.error?.code;
    return {
      ok: false,
      // 190 is an expired or revoked token: ours to fix, so the event waits instead of being dropped.
      retry: res.status >= 500 || res.status === 429 || res.status === 401 || code === 190 || body.error?.is_transient === true,
      error: `HTTP ${res.status}${code === undefined ? '' : ` code ${code}`}`,
    };
  } catch (error) {
    return { ok: false, retry: true, error: error instanceof Error ? error.name : 'UnknownError' };
  }
}

/** 1, 2, 4 ... minutes, at most 6 hours. */
export const retryDelayMs = (attempts: number) => Math.min(2 ** attempts, 360) * 60_000;

/** Sends what is due. Runs every minute on every instance; claiming keeps two of them off the same event. */
export async function flushZomaAdEvents(
  deps: Pick<AdEventDeps, 'enabled' | 'now'> & { store?: AdEventStore } = { enabled: zomaAdEventsEnabled, now: Date.now },
  cfg: MetaSendConfig | null = metaSendConfig(),
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  if (!deps.enabled() || !cfg) return result;
  const events = deps.store ?? defaultStore();
  for (const event of await events.due(deps.now(), BATCH)) {
    if (!(await events.claim(event, deps.now() + retryDelayMs(event.attempts)))) continue;
    const sent = await sendMetaEvent(event.payload, cfg, fetchImpl);
    if (sent.ok) {
      await events.markSent(event.eventId);
      result.sent++;
    } else {
      const final = !sent.retry || event.attempts + 1 >= MAX_ATTEMPTS;
      await events.markFailed(event.eventId, sent.error, final);
      if (final) console.error(`[zoma-ad-events] gave up on ${event.payload.event_name}: ${sent.error}`);
      result.failed++;
    }
  }
  return result;
}
