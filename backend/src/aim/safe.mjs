// Fail-open guard and time box, and the one setting AIM_SECRET. Nothing in this file can throw into the host app.
const OFF = new Set(['0', 'false', 'off', 'no']);
export const SLOW_MS = 150;

/** The kill switch: AIM_ENABLED=0 (or false, off, no) turns every call into a no-op. */
export const enabled = (env = {}) => !OFF.has(String(env.AIM_ENABLED ?? '').trim().toLowerCase());

/** Runs fn. Any error is swallowed and counted; the fallback is returned instead. */
export function guard(fn, fallback, stats = {}) {
  const t0 = Date.now();
  try {
    return fn();
  } catch {
    stats.errors = (stats.errors || 0) + 1;
    return fallback;
  } finally {
    if (Date.now() - t0 > SLOW_MS) stats.slow = (stats.slow || 0) + 1;
  }
}

/** Runs an async fn with an abort signal; rejects with "timeout" after ms. */
export async function boxed(fn, ms) {
  const ac = new AbortController();
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => { ac.abort(); no(new Error('timeout')); }, ms); });
  try { return await Promise.race([fn(ac.signal), late]); } finally { clearTimeout(timer); }
}

// One setting in place of four. AIM_SECRET holds the three server secrets and the connection key in one
// value, so a host needs one setting, not four. The old names still work, and where both are set the old name wins:
// a moved install keeps its AIM_SALT byte for byte, so no account gets a new hash. Nothing here prints a value.
export const SECRET_NAME = 'AIM_SECRET';
/** The four old names, and the short field each one has inside AIM_SECRET. */
export const PACKED = Object.freeze({ AIM_CODES_SECRET: 'c', AIM_KEYS_SECRET: 'k', AIM_SALT: 's', AIM_PLATFORM_KEY: 'p' });
const HEAD = 'aim1.';
const PLAIN_KEY = /^aik_[a-z0-9-]{1,32}_[A-Za-z0-9]{32}$/;
const MAX = 8192;
const FIELD = /^[^\x00-\x1f\x7f]{1,1024}$/; // one value: any text with no line break or control sign, kept as it is

/** The one value for AIM_SECRET, made from the old names that are set. @returns {string | null} null: nothing to pack */
export function packSecret(values = {}) {
  const o = {};
  for (const [name, f] of Object.entries(PACKED)) {
    const v = values[name];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || !FIELD.test(v)) return null;
    o[f] = v;
  }
  if (!Object.keys(o).length) return null;
  return HEAD + Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
}

/** The old names inside one AIM_SECRET value. @returns {Record<string, string> | null} null: not a value this kit made */
export function unpackSecret(text) {
  if (typeof text === 'string' && PLAIN_KEY.test(text.trim())) return { AIM_PLATFORM_KEY: text.trim() };
  if (typeof text !== 'string' || text.length > MAX || !text.startsWith(HEAD)) return null;
  const body = text.slice(HEAD.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  let o;
  try { o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  const fields = Object.entries(PACKED);
  for (const [k, v] of Object.entries(o)) {
    const hit = fields.find(([, f]) => f === k);
    if (!hit || typeof v !== 'string' || !FIELD.test(v)) return null;
    out[hit[0]] = v;
  }
  return Object.keys(out).length ? out : null;
}

const warnedTwice = new Set();
/** The environment as the kit reads it: every name as it is, and an old name that is not set taken from AIM_SECRET.
 *  An old name that is set always wins. A bad AIM_SECRET adds nothing (the kit then acts as if it were not set).
 *  When an old name is set AND AIM_SECRET holds another value for it, the host is told once, by the NAMES only (never
 *  a value): taking the old name off then would change the value the kit uses (for AIM_SALT, every account's hash). */
export function withSecret(env = {}) {
  const e = env || {};
  const inner = unpackSecret(e[SECRET_NAME]);
  if (!inner) return e;
  const out = { ...e };
  const differ = [];
  for (const [name, v] of Object.entries(inner)) {
    if (out[name] === undefined || out[name] === '') out[name] = v;
    else if (out[name] !== v) differ.push(name);
  }
  if (differ.length) {
    const said = differ.join(', ');
    if (!warnedTwice.has(said)) {
      if (warnedTwice.size >= 20) warnedTwice.clear();
      warnedTwice.add(said);
      const one = differ.length === 1;
      try {
        console.warn(`[aim] ${said} ${one ? 'is' : 'are'} set on ${one ? 'its' : 'their'} own and also inside ${SECRET_NAME}, with a different value. The one on ${one ? 'its' : 'their'} own is used. Do not take ${one ? 'it' : 'them'} off your host yet: first put the same value${one ? '' : 's'} in ${SECRET_NAME} (node aim.mjs host).`);
      } catch { /* never into the host app */ }
    }
  }
  return out;
}

/** Names a web build puts into the page that every visitor gets. A secret must never have one of them. */
export const PUBLIC_PREFIXES = Object.freeze(['NEXT_PUBLIC_', 'VITE_', 'PUBLIC_', 'REACT_APP_', 'NUXT_PUBLIC_', 'NUXT_ENV_',
  'EXPO_PUBLIC_', 'GATSBY_', 'VUE_APP_', 'STORYBOOK_', 'SANITY_STUDIO_', 'REDWOOD_ENV_']);
export const isPublicName = (name) => typeof name === 'string' && PUBLIC_PREFIXES.some((p) => name.toUpperCase().startsWith(p));
