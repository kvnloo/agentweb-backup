/**
 * Strict address reading for what may write a lead off as do-not-contact (ENG-3401). The lenient `addressOf` in dripNativeMailCheck finds the person in `Name <a@b> (comment)`, which lets a
 * quoted local part such as `"x<victim@live.example>"@evil.example` read as `victim@live.example`. Here a mailbox is a bare address, or one display name plus ONE `<address>`, and an address
 * has no quotes, brackets, parentheses, commas, colons, semicolons, white space or second at-sign. Anything else is not an address for this purpose (null), and a value that is too long is
 * refused rather than cut (a cut could turn `me@ourco.com.evil.example` into `me@ourco.com`).
 */
const ADDR_SRC = String.raw`[^\s<>()"\\,;:@\[\]]+@[^\s<>()"\\,;:@\[\]]+`;
const BARE_ADDRESS = new RegExp(`^(${ADDR_SRC})$`);
// Only plain space, tab and line ends may surround a mailbox: JavaScript's `\s` and trim() also take a no-break space, a BOM and an ideographic space, which would turn `\u00A0victim@x.com` (a
// DIFFERENT address to a mail server) into `victim@x.com`.
const SINGLE_MAILBOX = new RegExp(String.raw`^[ \t\r\n]*(?:(${ADDR_SRC})|(?:[^<>()"\\,;:@]*|"[^"\\]*"[ \t]*)<(${ADDR_SRC})>)[ \t\r\n]*$`);
/** Printable ASCII only: a look-alike letter (the Kelvin sign lower-cases to a plain k) or an invisible character is never part of an address that may write a lead off. */
const ASCII_ADDRESS = /^[\x21-\x7E]+$/;
const asciiLower = (address: string | undefined): string | null => (address && ASCII_ADDRESS.test(address) ? address.toLowerCase() : null);

/** The one address of a value that holds exactly one plainly written mailbox, lower-cased; null otherwise. */
export const plainMailbox = (value: string | undefined): string | null => {
  const text = String(value ?? '');
  if (text.length > 2000) return null;
  const m = SINGLE_MAILBOX.exec(text);
  return asciiLower(m?.[1] ?? m?.[2]);
};

/** The address of a value that is just an address (optionally in angle brackets), lower-cased; null otherwise. */
export const plainAddress = (value: string | undefined): string | null => {
  const raw = String(value ?? '');
  if (raw.length > 600) return null; // before any pattern runs: the value is written by whoever sent the notice
  const text = trimBlanks(raw);
  if (text.length > 500) return null;
  return asciiLower(BARE_ADDRESS.exec(text.replace(/^<|>$/g, ''))?.[1]);
};

/** Space and tab only, removed from both ends in one linear pass (a pattern like `[ \t]+$` is quadratic on a long run of spaces that is not at the end). */
function trimBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === ' ' || text[start] === '\t')) start++;
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return text.slice(start, end);
}

/** The plainly written mailboxes of a recipient header (To, Cc, Bcc); an entry that is not plainly written (a quoted local part, a comment ...) is left out. */
export const plainMailboxList = (header: string | undefined): string[] => {
  const text = String(header ?? '');
  if (text.length > 8192) return [];
  // A quoted display name (before `<`) may hold commas; it carries no address.
  const withoutNames = text.replace(/"(?:[^"\\]|\\.)*"[ \t]*(?=<)/g, 'x ');
  // A quote or a comment that is not a display name could hide a comma inside it (`"x, victim@live.example, y"@evil.example`): nothing is read from such a header.
  if (withoutNames.includes('"') || withoutNames.includes('(')) return [];
  return withoutNames.split(',').map((entry) => plainMailbox(entry)).filter((a): a is string => !!a);
};
