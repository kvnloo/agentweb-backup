import axios from 'axios';

/**
 * ENG-3401: Keensight's three sending domains were registered 27 days before their first cold emails and had no warm-up set. Nothing in the
 * product noticed, and 9 of the first bounces were "message blocked" by the receiving servers. This reads a sending domain's registration date
 * (RDAP, the public registry lookup) so the send gate can say so. It fails open: a lookup that cannot be made says nothing.
 */

/** A domain younger than this, with no warm-up set on its sender, is flagged. */
export const YOUNG_DOMAIN_DAYS = Number(process.env.YOUNG_DOMAIN_DAYS) > 0 ? Number(process.env.YOUNG_DOMAIN_DAYS) : 60;

/** Mail from these is not "a new domain of ours". */
const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com',
  'proton.me', 'protonmail.com', 'gmx.com', 'zoho.com',
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const FOUND_TTL_MS = DAY_MS;
const FAILED_TTL_MS = 60 * 60 * 1000;
const cache = new Map<string, { ageDays: number | null; until: number }>();

export function __resetSenderDomainAgeForTests(): void { cache.clear(); }

const domainOf = (email: string | undefined): string | null => {
  const at = (email ?? '').lastIndexOf('@');
  if (at < 1) return null;
  const domain = email!.slice(at + 1).trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) && domain.length <= 253 ? domain : null;
};

const inFlight = new Map<string, Promise<number | null>>();

/** Whole days since the domain was registered, or null when unknown. */
export async function domainAgeDays(domain: string, now: number = Date.now()): Promise<number | null> {
  const hit = cache.get(domain);
  if (hit && hit.until > now) return hit.ageDays;
  const pending = inFlight.get(domain); // one lookup per domain at a time: a burst of sends must not ask the registry once each
  if (pending) return pending;
  const lookup = (async (): Promise<number | null> => {
    let ageDays: number | null = null;
    try {
      // timeout bounds the connect and the wait for the first byte; the signal bounds the whole answer (a body that is dripped slowly).
      const { data } = await axios.get(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { timeout: 3000, signal: AbortSignal.timeout(3000), maxRedirects: 3, headers: { accept: 'application/rdap+json' } });
      const registered = (data?.events as Array<{ eventAction?: string; eventDate?: string }> | undefined)?.find((e) => e.eventAction === 'registration')?.eventDate;
      const at = registered ? Date.parse(registered) : NaN;
      if (Number.isFinite(at) && at <= now) ageDays = Math.floor((now - at) / DAY_MS);
    } catch { /* fail open */ }
    cache.set(domain, { ageDays, until: now + (ageDays === null ? FAILED_TTL_MS : FOUND_TTL_MS) });
    return ageDays;
  })();
  inFlight.set(domain, lookup);
  try { return await lookup; } finally { inFlight.delete(domain); }
}

/** A sentence for the user when this sender is on a young domain with no warm-up, else null. */
export async function youngSenderWarning(senderEmail: string | undefined, warmupStartedAt: string | undefined, now: number = Date.now()): Promise<string | null> {
  if (warmupStartedAt) return null;
  const domain = domainOf(senderEmail);
  if (!domain || FREE_MAIL.has(domain)) return null;
  const age = await domainAgeDays(domain, now);
  if (age === null || age >= YOUNG_DOMAIN_DAYS) return null;
  return `the sending domain ${domain} was registered ${age} days ago and has no warm-up set (new domains that start with cold email are often blocked by the receiving servers)`;
}
