// Cleaning: what is taken out of a row before it is written, and again before it is sent.
import { createHmac } from 'node:crypto';

export const MAX_ROW_BYTES = 2048;
// A payment provider's id: letters, digits, _ and -, 4 to 100 of them, starting with a letter or digit and holding at least one
// letter (Stripe pi_..., PayPal 8MC585209K746392H, Paddle txn_..., a UUID). Since 0.1.33; until then only letters, _,
// then letters or digits, so another provider's payments were left out with bad_input. No e-mail (@ or .) or other text
// fits, and an id of digits alone needs a prefix (ls_1234567), so a card or phone number is never taken for one.
export const ID_SHAPE = /^(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9][A-Za-z0-9_-]{3,99}$/;
export const EMAIL = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi;
const hmac = (secret, text) => createHmac('sha256', String(secret)).update(String(text)).digest('hex').slice(0, 24);

/** An account id leaves only as this salted hash. The salt stays on the client's server. */
export const accountRef = (salt, id) => `acct_${hmac(salt, `acct:${id}`)}`;
export const credentialRef = (secret, id) => `cred_${hmac(secret, `cred:${id}`)}`;
export const hasEmail = (s) => typeof s === 'string' && s.search(EMAIL) >= 0;

/** At most `max` characters of a text, cut between whole characters (code points), never inside one: an emoji at the
 *  cut is left out whole, not cut in half. Half of one (a lone surrogate) makes the platform refuse the whole batch it
 *  is in, so one already in the text becomes U+FFFD. */
export function cut(text, max) {
  let out = '', n = 0;
  for (const ch of String(text)) {
    if (n++ >= max) break;
    out += ch.length === 1 && ch >= '\ud800' && ch <= '\udfff' ? '\ufffd' : ch;
  }
  return out;
}

/** A page path: no query string, no fragment, no e-mail-shaped text, no control character, at most 200 characters (cut).
 *  A control character (U+0000-U+001F, U+007F) becomes U+FFFD: a NUL in a row makes the platform refuse the whole
 *  batch it is in, and every row after it would wait behind it. */
export function cleanPath(p) {
  if (typeof p !== 'string') return null;
  return cut(p.split(/[?#]/)[0].replace(EMAIL, '[email]').replace(/[\u0000-\u001f\u007f]/g, '\ufffd'), 200);
}

const luhn = (digits) => {
  let sum = 0;
  for (let i = digits.length - 1, alt = false; i >= 0; i--, alt = !alt) {
    let n = digits.charCodeAt(i) - 48;
    if (alt && (n *= 2) > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
};

/** True when any text in the value holds 13 to 19 digits (spaces and dashes allowed) that pass the card check. */
export function looksLikeCard(value) {
  if (typeof value === 'string') {
    for (const m of value.match(/\d(?:[ -]?\d){12,18}/g) || []) if (luhn(m.replace(/\D/g, ''))) return true;
    return false;
  }
  if (value && typeof value === 'object') return Object.values(value).some(looksLikeCard);
  return false;
}

/**
 * @returns {{ row: object, changed: boolean, held: string|null }} held = why the row must not leave.
 */
export function clean(input) {
  const row = { ...input, data: { ...(input && input.data) } };
  let changed = false;
  if ('client' in row) { delete row.client; changed = true; }
  if ('page' in row.data) {
    const page = cleanPath(row.data.page);
    if (page !== row.data.page) { changed = true; if (page === null) delete row.data.page; else row.data.page = page; }
  }
  let held = null;
  if (looksLikeCard(row.data)) held = 'card';
  else if (/^payment\./.test(row.type) && !ID_SHAPE.test(String(row.data.object_id ?? ''))) held = 'bad_id';
  else if (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES) held = 'too_big';
  return { row, changed, held };
}
