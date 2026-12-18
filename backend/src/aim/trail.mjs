// The kit's half of the test trail ("Send a test" on the Setup page). When the platform visits a page of this app, the
// visit carries a signed ticket in the `aim-trail` header. servePage sees it (the host passes the request's headers) and
// tells the platform, right away and from this running app, with its own connection key: POST /ingest/v1/trail.
// answerTest does the same for the platform's direct check (GET /aim-test?n=<ticket>, a route the host adds).
// No row is written for a test visit, so nothing of it is ever counted. Never throws into the host app.
import { DOORS } from './codes.mjs';

/** The platform's origin: https, or http on this computer only (the same rule as push.mjs baseUrl, kept here so the
 *  kit's index does not load push.mjs). */
function baseUrl(url) {
  try {
    const u = new URL(String(url));
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (u.username || u.password || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) return null;
    return u.origin;
  } catch { return null; }
}

/** A trail ticket: trl_<trail>-<stop>-<try>-<signature>. Only the platform can sign one; the kit only passes it back. */
export const TICKET = /^trl_[0-9a-f]{24}-[a-z]{1,12}-[0-9]{1,2}-[0-9a-f]{32}$/;
/** At most this many trail answers a minute from one running app: a stranger who sends made-up tickets costs us little. */
export const TRAIL_PER_MINUTE = 20;
const sent = [];

const one = (v) => { const t = Array.isArray(v) ? v[0] : v; return typeof t === 'string' && TICKET.test(t) ? t : null; };

/** The ticket of a test visit from a request's headers (a Headers object or a plain object), or null. */
export function trailFrom(headers) {
  try {
    if (!headers) return null;
    return one(typeof headers.get === 'function' ? headers.get('aim-trail') : headers['aim-trail'] ?? headers['Aim-Trail']);
  } catch { return null; }
}

/** The ticket of the direct check: the `n` of the address (a URL, a string or the query value itself), or the header. */
export function testTicket({ headers, url, n } = {}) {
  try {
    if (typeof n === 'string') return one(n);
    if (url) { // only the query is read: the kit names no address, not even a placeholder one
      const u = String(url).split('#')[0];
      const q = u.indexOf('?');
      return one(new URLSearchParams(q < 0 ? '' : u.slice(q + 1)).get('n')) || trailFrom(headers);
    }
    return trailFrom(headers);
  } catch { return null; }
}

/** Tells the platform this app saw the visit. Only the door (a word from DOORS) goes with the ticket, never the page's
 *  address: an address can carry a person's details in its path or query. Resolves to { ok, status?, error? }; never
 *  rejects. */
export async function sendTrail({ config, key, ticket, door, kit, fetch = globalThis.fetch, now = Date.now }) {
  try {
    const t = now();
    while (sent.length && t - sent[0] > 60000) sent.shift();
    if (sent.length >= TRAIL_PER_MINUTE) return { ok: false, error: 'too_many' };
    sent.push(t);
    const base = baseUrl(config && config.platform);
    if (!base || !key) return { ok: false, error: 'not_set' };
    // redirect 'manual', as push.mjs's poster: Cloudflare Workers refuse 'error'. A redirect is never followed: the key
    // goes to the named platform only, and an opaque redirect or a 3xx answer is a failure.
    const res = await fetch(`${base}/ingest/v1/trail`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ trail: ticket, door: Object.hasOwn(DOORS, String(door)) ? door : null, kit }) });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { ok: false, status: res.status, error: 'redirect' };
    return { ok: res.ok, status: res.status };
  } catch { return { ok: false, error: 'failed' }; }
}
