// One-time codes. Made and checked with a secret that lives only on the client's server.
// A check needs no storage: it says whether this server made the code and when. Whether a code
// was used more than once is visible to the platform (two rows carry the same code id).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const DOORS = Object.freeze({ llms: 'l', mcp: 'm', agent: 'a', docs: 'd' });
const BY_LETTER = Object.fromEntries(Object.entries(DOORS).map(([door, letter]) => [letter, door]));
export const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const mac = (secret, body) => createHmac('sha256', String(secret)).update(body).digest('hex').slice(0, 24);
const usable = (secret) => typeof secret === 'string' && secret.length >= 32;

/** @returns {{ code: string, code_id: string } | null} null when the door or the secret is not usable. */
export function makeCode(secret, door, now = Date.now()) {
  if (!usable(secret) || !DOORS[door]) return null;
  const id = randomBytes(8).toString('hex');
  const body = `aim1.${DOORS[door]}.${id}.${Math.floor(now / 1000).toString(36)}`;
  return { code: `${body}.${mac(secret, body)}`, code_id: `c_${id}` };
}

/** @returns {{ status: 'absent'|'invalid'|'expired'|'valid', code_id, door, issued_at }} */
export function checkCode(secret, text, now = Date.now(), { maxAgeMs = MAX_AGE_MS } = {}) {
  const none = { code_id: null, door: null, issued_at: null };
  if (text === undefined || text === null || text === '') return { status: 'absent', ...none };
  const m = /^(aim1\.([a-z])\.([0-9a-f]{16})\.([0-9a-z]{1,10}))\.([0-9a-f]{24})$/.exec(String(text).trim());
  if (!usable(secret) || !m || !BY_LETTER[m[2]]) return { status: 'invalid', ...none };
  if (!timingSafeEqual(Buffer.from(mac(secret, m[1])), Buffer.from(m[5]))) return { status: 'invalid', ...none };
  const issued = parseInt(m[4], 36) * 1000;
  const known = { code_id: `c_${m[3]}`, door: BY_LETTER[m[2]], issued_at: issued };
  const old = issued > now + 300000 || now - issued > maxAgeMs;
  return { status: old ? 'expired' : 'valid', ...known };
}
