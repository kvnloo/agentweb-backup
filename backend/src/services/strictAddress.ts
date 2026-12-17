/**
 * Strict address reading for what may write a lead off as do-not-contact (ENG-3401). The lenient `addressOf` in dripNativeMailCheck finds the person in `Name <a@b> (comment)`, which lets a
 * quoted local part such as `"x<victim@live.example>"@evil.example` read as `victim@live.example`. Here a mailbox is a bare address, or one display name plus ONE `<address>`, and an address
 * has no quotes, brackets, parentheses, commas, colons, semicolons, white space or second at-sign. Anything else is not an address for this purpose (null), and a value that is too long is
 * refused rather than cut (a cut could turn `me@ourco.com.evil.example` into `me@ourco.com`).
 */
const ADDR_SRC = String.raw`[^\s<>()"\\,;:@\[\]]+@[^\s<>()"\\,;:@\[\]]+`;
const BARE_ADDRESS = new RegExp(`^(${ADDR_SRC})$`);
const SINGLE_MAILBOX = new RegExp(String.raw`^\s*(?:(${ADDR_SRC})|(?:[^<>()"\\,;:@]*|"[^"\\]*"\s*)<(${ADDR_SRC})>)\s*$`);

/** The one address of a value that holds exactly one plainly written mailbox, lower-cased; null otherwise. */
export const plainMailbox = (value: string | undefined): string | null => {
  const text = String(value ?? '');
  if (text.length > 2000) return null;
  const m = SINGLE_MAILBOX.exec(text);
  return (m?.[1] ?? m?.[2])?.toLowerCase() ?? null;
};

/** The address of a value that is just an address (optionally in angle brackets), lower-cased; null otherwise. */
export const plainAddress = (value: string | undefined): string | null => {
  const text = String(value ?? '').trim();
  if (text.length > 500) return null;
  return BARE_ADDRESS.exec(text.replace(/^<|>$/g, ''))?.[1]?.toLowerCase() ?? null;
};

/** The plainly written mailboxes of a recipient header (To, Cc, Bcc); an entry that is not plainly written (a quoted local part, a comment ...) is left out. */
export const plainMailboxList = (header: string | undefined): string[] => {
  const text = String(header ?? '');
  if (text.length > 8192) return [];
  // A quoted display name (before `<`) may hold commas; it carries no address.
  const withoutNames = text.replace(/"(?:[^"\\]|\\.)*"\s*(?=<)/g, 'x ');
  return withoutNames.split(',').map((entry) => (entry.includes('"') ? null : plainMailbox(entry))).filter((a): a is string => !!a);
};
