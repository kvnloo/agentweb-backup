/**
 * Values that come from outside (a webhook body, a Lemlist answer, a key in a CRM sidecar a user can write) and end up in a log line. One helper, so that
 * none of them can carry a line break or other control character into the log (a forged "[LemlistWebhook] ..." line), a text-direction override, or an
 * unbounded amount of text.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/** The value as one short, printable line: control, line-break and direction characters become a space, runs of space collapse, and it is cut at `max` characters. */
export function logSafe(value: unknown, max = 80): string {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
  return text.replace(UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** A list of ids for a log line: each made safe, comma separated, "-" when there are none. */
export const logIds = (ids: ReadonlyArray<unknown>): string => ids.map(i => logSafe(i)).filter(Boolean).join(",") || "-";

// A run of text up to the next space or URL / sentence delimiter. Tokenised this way the whole thing stays linear in the length of the text.
const TOKEN = /[^\s/\\"<>()\[\],;?#]+/g;
// An "@" with something on both sides, or its URL-encoded form (also encoded twice).
const HOLDS_ADDRESS = /[^]@[^]|%40|%2540/;

/**
 * The text with every email address replaced by "[email]", however it is written: URL-encoded in a request path ("ann%40x.com"), with non-ASCII
 * letters ("ann@münchen.de") or with an apostrophe ("o'brien@x.com"). Anything holding an "@" goes: a log line can lose a word, never keep an address.
 */
export const redactEmails = (text: string): string => text.replace(TOKEN, token => (HOLDS_ADDRESS.test(token) ? "[email]" : token));
