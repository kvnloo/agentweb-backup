import { crmDb, orgDb, userDb } from "./db";
import { isDoNotContact } from "../utils/leadContactStatus";
import { emailTrustReading, addressTrust, type EmailTrust } from "./emailTrust";

/**
 * "Blocked means blocked" for email sends that name an ADDRESS rather than a lead record (ENG-673, slice 3): an agent email tool, the Emma HTTP API. Callers that hold the lead check `isDoNotContact(lead)` themselves.
 *
 * The lookup uses a global cross-tenant index, so ownership is enforced here. A lead counts only when its owner (the lead's `userId`, or the
 * owner of its list when that was never filled in) is the caller, the mailbox owner, or a member of the caller's org: an opt-out is the
 * contact's, so it holds for the whole team whether or not CRM sharing is switched on. Another customer's block on the same address is not ours to
 * act on or reveal. Anything that cannot be checked is thrown, never skipped: a lookup that failed or hit its row cap (so the caller's own row
 * might be missing) refuses the send, because an unverified send to a possibly blocked contact must not go out.
 */

/** More rows of OURS than this for one address: cannot be sure, so refuse. Other customers' rows for the same address do not count. */
const EMAIL_ROW_CAP = 200;

/** The user ids whose leads count as "ours": the given ids plus every member of the first id's org. */
async function ownerSet(userIds: Array<string | undefined>): Promise<Set<string>> {
  const owners = new Set(userIds.filter((u): u is string => !!u));
  const caller = userIds.find(u => !!u);
  if (caller) {
    const user = (await userDb.getUserById(caller)) as any;
    if (user?.orgId) for (const m of (await orgDb.getOrgMembers(user.orgId)) as any[]) owners.add(m.userId);
  }
  return owners;
}

/**
 * The owners of lead lists, read in batches (crmDb.getLeadListOwners) and kept for one call: undefined when the list is gone or names no owner. Lookups running
 * side by side share a list being read. A read that fails throws (the caller refuses, as for a failed lookup).
 */
class ListOwners {
  private readonly known = new Map<string, string | undefined>();
  private readonly reading = new Map<string, Promise<void>>();
  get(listId: unknown): string | undefined {
    return typeof listId === 'string' ? this.known.get(listId) : undefined;
  }
  /** Reads, in one batch, the lists of these rows that are not read yet; waits for those another lookup is reading. */
  async load(rows: any[]): Promise<void> {
    const ids = [...new Set(rows.map((r) => r?.listId).filter((l): l is string => typeof l === 'string' && l !== ''))];
    const fresh = ids.filter((id) => !this.known.has(id) && !this.reading.has(id));
    if (fresh.length > 0) {
      const read = crmDb.getLeadListOwners(fresh)
        .then((owners) => { for (const id of fresh) this.known.set(id, owners.get(id)); })
        .finally(() => { for (const id of fresh) this.reading.delete(id); });
      for (const id of fresh) this.reading.set(id, read);
    }
    await Promise.all(ids.map((id) => this.reading.get(id)).filter((p): p is Promise<void> => !!p));
  }
}

/**
 * Is this lead one of ours? Whose a lead is comes from its list (`listOwners`), never from the row's own `userId` while the list names an owner: a client
 * could set that on a row of their own list, and so make another customer's checks count it, or mark it (ENG-3401). `orphans`: for a row whose list is gone
 * or names no owner, the row's own `userId` decides (used only for blocking, where counting a row wrongly can only refuse a send, never allow one).
 */
function isOurs(lead: any, owners: Set<string>, listOwners: { get(listId: unknown): string | undefined }, orphans = false): boolean {
  let owner: unknown = listOwners.get(lead?.listId);
  if (!owner && orphans) owner = lead?.userId;
  return typeof owner === 'string' && owner !== '' && owners.has(owner);
}

/**
 * The rows of ours for one address (lowercased), among those `only` keeps. Other customers' rows are left out while the index is read, so they never count
 * towards the cap; the lists of each page of the index are read in one batch (only for the rows `only` keeps). Throws when there are too many rows of ours to
 * see them all, or a read fails. No address in the message: it is logged.
 */
async function ourRows(address: string, owners: Set<string>, listOwners: ListOwners, orphans = false, only: (lead: any) => boolean = () => true): Promise<any[]> {
  const loaded = new WeakMap<object, Promise<void>>();
  const keep = async (lead: any, page?: any[]): Promise<boolean> => {
    if (!only(lead)) return false;
    if (page) {
      let load = loaded.get(page);
      if (!load) loaded.set(page, (load = listOwners.load(page.filter(only))));
      await load;
    } else await listOwners.load([lead]);
    return isOurs(lead, owners, listOwners, orphans);
  };
  const rows = ((await crmDb.findAllLeadsByEmail(address, EMAIL_ROW_CAP, keep)) as any[]).filter(only);
  await listOwners.load(rows); // nothing left to read when the index read kept them; a caller's own stand-in may not have
  const mine = rows.filter((lead) => isOurs(lead, owners, listOwners, orphans));
  if (mine.length >= EMAIL_ROW_CAP) throw new Error('Could not check a recipient: too many contacts share this address');
  return mine;
}

const MAX_PIECE = 600;
const MAX_READINGS = 6;

/** A matched address without the punctuation around it. A `?query` is cut only after the `@` (a local part may contain `?`); trimming is a loop, not a regex. */
function cleanAddress(raw: string): string {
  let s = raw.trim().toLowerCase();
  const at = s.indexOf("@");
  const q = at >= 0 ? s.indexOf("?", at) : -1;
  if (q >= 0) s = s.slice(0, q);
  let start = 0;
  let end = s.length;
  while (start < end && "([".includes(s[start])) start++;
  while (end > start && ")].".includes(s[end - 1])) end--;
  return s.slice(start, end);
}

/** The same, and also without quote marks at either end: for readings where an apostrophe may be quoting, not part of the address. */
function cleanQuoted(raw: string): string {
  let s = cleanAddress(raw);
  let start = 0;
  let end = s.length;
  while (start < end && "'\"([".includes(s[start])) start++;
  while (end > start && "'\")].".includes(s[end - 1])) end--;
  s = s.slice(start, end);
  return s;
}

/**
 * Extra readings for a piece that contains an apostrophe, ADDED to the ones the main pass finds (never instead of them, so nothing the main pass
 * catches can be lost). An apostrophe is legal in a local part (o'brien@x.com) but can also be quoting around an address (`'a@x.com'`,
 * `name='a@x.com'`, `x'(a@x.com)`), in which case everything up to it is not part of the address. Which is meant cannot be known, so the address is also
 * looked up as each apostrophe-delimited tail of its local part. The price
 * of a wrong extra reading is refusing a send to someone blocked under that other name (`brien@x.com` for `o'brien@x.com`): it fails safe and is rare.
 */
function apostropheReadings(piece: string): string[] {
  if (!piece.includes("'")) return [];
  const matches = [
    ...piece.matchAll(/<(?:mailto:)?([^<>\s]+@[^<>\s]+)>/gi),
    ...piece.matchAll(/(?:mailto:)?([^\s<>";,:]+@[^\s<>"';,]+)/gi),
  ];
  const out: string[] = [];
  for (const m of matches) {
    const base = cleanQuoted(m[1]);
    if (!base.includes("@")) continue;
    const readings = [base];
    const at = base.indexOf("@");
    for (let i = base.indexOf("'"); i >= 0 && i < at; i = base.indexOf("'", i + 1)) {
      const tail = cleanQuoted(base.slice(i + 1));
      if (tail.indexOf("@") > 0) readings.push(tail); // something is left before the @
    }
    // The number of lookups is capped. The plain address after the LAST apostrophe needs no special care here: the main pass always finds it.
    out.push(...readings.slice(0, MAX_READINGS));
  }
  return out;
}

/**
 * Splits on a comma or semicolon only OUTSIDE a quoted string, outside <angle brackets> and outside (comments), so `"Doe, John" <john@acme.com>` and
 * `john@acme.com (John, CEO)` are one recipient each. Used only to decide whether every recipient CAN be read (see parseAddresses): the addresses themselves are
 * always read from the plain split too, so no reading of a header can hide an address the old parser found.
 */
function splitRecipients(text: string): { pieces: string[]; wellFormed: boolean } {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  let inAngle = false;
  let parens = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      cur += ch;
      if (ch === "\\" && i + 1 < text.length) cur += text[++i];
      else if (ch === '"') inQuote = false;
      continue;
    }
    // Inside a comment a quote mark is just a character, and a backslash escapes the next one (`(c\(, ") dead @lead.com (")`): a comment never opens a quoted string.
    if (parens > 0) {
      cur += ch;
      if (ch === "\\" && i + 1 < text.length) cur += text[++i];
      else if (ch === "(") parens++;
      else if (ch === ")") parens--;
      continue;
    }
    if (ch === '"') { inQuote = true; cur += ch; continue; }
    if (ch === "<") inAngle = true;
    else if (ch === ">") inAngle = false;
    else if (ch === "(") parens++;
    if ((ch === "," || ch === ";") && !inAngle) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  // An unclosed quote, bracket or comment means the text is not well formed: split it at every separator, as before, so nothing is swallowed into one piece.
  return inQuote || inAngle || parens > 0 ? { pieces: text.split(/[;,]/), wellFormed: false } : { pieces: out, wellFormed: true };
}

/** `"dead"@x`, `dead@"x"`, `dead (c)@x`, `<a @b>`: white space, a comment or a quote beside the at-sign (RFC 5322 allows them). */
const HIDING_AT_SIGN = /["\\)]\s*@|@\s*["(]|<[^<>]*(?:\s@|@\s)[^<>]*>/;
/**
 * The only shapes that are read as recipients without doubt: `addr`, `<addr>`, `name <addr>`, `"name" <addr>`, with at most one trailing comment. Anything else that holds an
 * address (white space beside the at-sign, a comment or a quote in the middle of it, a decoy address in a comment) is written in a way that other software may read as a
 * different address, so the send is refused rather than looked up under the wrong one.
 */
const PLAIN_ADDR = `(?:mailto:)?[^\\s<>()"\\\\,;:@]+@[^\\s<>()"\\\\,;:@]+`;
// Tested on the TRIMMED piece, with no white-space group beside the display name (which takes the spaces itself): the groups must not overlap, or a long run of spaces backtracks cubically.
const PLAIN_PIECE = new RegExp(`^(?:${PLAIN_ADDR}|(?:[^@<>()"\\\\]*|${PLAIN_ADDR}\\s+|"(?:[^"\\\\]|\\\\.)*"\\s*)<${PLAIN_ADDR}>)(?:\\s*\\([^()@"<>\\\\]*\\))?$`, 'i');

/**
 * Whether a piece that holds an address is written so that nobody can read a different address out of it: one of the plain shapes above, or ANY at-sign-free text
 * before one final bracketed plain address (a display name with parentheses or quoted words: `Smith, John (Finance) <john@corp.com>`, `John "JD" Doe <john@acme.com>`).
 */
function isPlainPiece(piece: string): boolean {
  const t = piece.trim();
  if (PLAIN_PIECE.test(t)) return true;
  // Free text (a display name with parentheses or quoted words, `Smith, John (Finance) <john@corp.com>`) only BEFORE one final bracketed plain address, and it holds no at-sign itself:
  // text after or inside the address (`dead@lead .com`, `dead@lead (x).com`) is how an address is written so that two readers see two different ones.
  return /^[^@]*<(?:mailto:)?[^\s<>()"\\,;:@]+@[^\s<>()"\\,;:@]+>\s*(?:\([^()@"<>\\]*\))?$/i.test(t);
}

/** Characters that other software folds into an ordinary domain: an ideographic or fullwidth full stop for `.`, compatibility forms (`ｌead`), and invisible characters. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu; // soft hyphen, zero-width and bidi marks, variation selectors, tag characters...
const foldLookalikes = (text: string): string => text.replace(/[\u3002\uFF0E\uFF61]/g, ".").replace(INVISIBLE, "").normalize("NFKC");

/** More addresses than this in one send are refused: each is looked up, and the parser's own work grows with them. */
const MAX_RECIPIENT_ADDRESSES = 1000;
const BRACKETED = /<(?:mailto:)?([^<>\s]+@[^<>\s]+)>/gi;
const BARE = /(?:mailto:)?([^\s<>"';,:]+@[^\s<>"';,]+)/gi;

/** The addresses in one piece (the same reading as before: a bracketed address wins over bare ones in the same piece), and whether a piece with text has none. */
function addressesInPiece(piece: string): { addresses: string[]; tails: string[]; forTrust: string[]; readable: boolean; commented: boolean } {
  // Both readings, unioned: a comment or a display name can carry a bracketed address next to the one that is really addressed (`dead@lead.com (<ok@x.com>)`).
  // A quoted display name directly before <...> is a name, not a recipient: an address written inside it (`"john@oldco.com" <john@newco.com>`) is not looked up as one.
  // Only when the WHOLE piece is `"name" <addr>`: anything stranger is read raw (a pair of comments can make a quote that is not a name: `(") dead@lead.com ("< ok@x.com)`).
  const quotedNamePlusAddress = /^\s*"(?:[^"\\]|\\.)*"\s*(<[^<>\s]+@[^<>\s]+>)\s*$/.exec(piece);
  const forBare = quotedNamePlusAddress ? quotedNamePlusAddress[1] : piece;
  const found = [...piece.matchAll(BRACKETED), ...forBare.matchAll(BARE)];
  const addresses: string[] = [];
  let commented = false;
  for (const m of found) {
    const cleaned = cleanAddress(m[1]).replace(/^[,;]+/, ""); // a separator inside brackets that a quoted name kept together with the address is not part of it
    // An RFC 5322 comment anywhere inside the address (`dead(x)@lead.com`, `dead@lead.com(x)`) is delivered to the address without it: not guessed at.
    if (foldLookalikes(cleaned) !== cleaned.normalize("NFC")) commented = true; // (a decomposed accent, `jörg` as o + diaeresis, folds to the same address and is fine) // a domain written with look-alike or invisible characters reads as another address once folded: not guessed at
    if (/[()"\\:]/.test(cleaned) || cleaned.startsWith("@")) commented = true; // a comment, a quoted local part or a source route is the same address written another way: not guessed at
    if (cleaned.includes("@")) addresses.push(cleaned);
  }
  // Added on top, never instead: see apostropheReadings.
  // The apostrophe readings are returned apart: do-not-contact must not miss anyone, and validation looks them up too (see forTrust), because which reading is meant cannot be known.
  const apostrophe = apostropheReadings(piece);
  // Both readings stay for validation too: an apostrophe can be part of the address (o'brien@x.com) or quoting around it (name='a@x.com'), and which is meant cannot be known; the price of the wrong
  // extra reading is a refusal naming the other address, which fails safe and is rare.
  const forTrust = [...addresses, ...apostrophe];
  return { addresses, tails: apostrophe, forTrust, readable: found.length > 0 || apostrophe.length > 0, commented };
}

/** Addresses from a to/cc/bcc value, and whether any piece was too long to look at (see MAX_PIECE) or could not be read as an address. */
function parseAddresses(value: unknown): { addresses: string[]; strictAddresses: string[]; oversize: boolean; invalid: boolean } {
  let oversize = false;
  let invalid = false; // a line break (it would add headers the check never sees), a comment inside an address, or a piece with no address in it (`"dead"@x.com`): nothing is guessed, the send is refused
  const parts = Array.isArray(value) ? value.flat(Infinity) : typeof value === "string" ? [value] : [];
  const out = new Set<string>();
  const strict = new Set<string>(); // the addresses as written (an apostrophe address once, with its apostrophe), for validation verdicts
  for (const part of parts) {
    if (typeof part !== "string") continue;
    if (/[\r\n]/.test(part)) { invalid = true; continue; }
    // 1. The plain split, as the guard has always read it: this alone decides which addresses are looked up.
    for (const piece of part.split(/[;,]/)) {
      // No address is longer than 254 characters: a longer piece is not matched (the regexes are quadratic on long input with no address).
      if (piece.length > MAX_PIECE) { oversize = true; continue; }
      const first = addressesInPiece(piece);
      for (const a of first.addresses) out.add(a);
      for (const a of first.tails) out.add(a);
      for (const a of first.forTrust) strict.add(a);
    }
    // 2. The structure-aware split: it can only ADD addresses and decide that something could not be read.
    const { pieces, wellFormed } = splitRecipients(part);
    // Text that cannot be split along its own structure and has quotes or comments in it could be hiding an address in one: nothing is guessed.
    if (!wellFormed && /["()]/.test(part)) invalid = true;
    let lastBracketed = -1; // computed once: asking "is there one later" per piece is quadratic on `a,a,a,...`
    pieces.forEach((piece, i) => { if (piece.length <= MAX_PIECE && /<[^<>\s]+@[^<>\s]+>/.test(piece)) lastBracketed = i; });
    for (const [pieceIndex, piece] of pieces.entries()) {
      if (piece.length > MAX_PIECE) { oversize = true; continue; }
      const read = addressesInPiece(piece);
      for (const a of read.addresses) out.add(a);
      for (const a of read.tails) out.add(a);
      for (const a of read.forTrust) strict.add(a);
      const foldedPiece = foldLookalikes(piece);
      if (foldedPiece.split("@").length !== piece.split("@").length) invalid = true; // a fullwidth or small at-sign (＠ ﹫) is an at-sign once folded: the piece holds an address the lookup did not read
      if (read.commented || HIDING_AT_SIGN.test(piece) || (read.readable && !isPlainPiece(piece))) invalid = true; // white space or a comment around the at-sign hides the real address from both readings
      if (!piece.trim() || read.readable) continue;
      // A piece with text and no address is fine when it is a display name (an unquoted comma in `Acme, Inc. <sales@acme.com>`: a bracketed address follows it)
      // or an RFC 5322 group name (`undisclosed-recipients:`); otherwise nobody can say who it is for.
      const isGroupName = /^\s*[^@<>()"]+:\s*$/.test(piece);
      // A name fragment has no at-sign, or one with nothing but a word after it (`Sales @ Acme, Inc. <...>`); `dead @lead .com` is an address with a space in it.
      const nameBeforeAddress = !/[<>]/.test(piece) && (!piece.includes('@') || /^[^@]*@[^@.]*$/.test(foldLookalikes(piece))) && pieceIndex < lastBracketed;
      if (!isGroupName && !nameBeforeAddress) invalid = true;
    }
  }
  return { addresses: [...out], strictAddresses: [...strict], oversize, invalid };
}

/**
 * The lead rows of ours (the caller's or the mailbox owner's, or their org's) that carry exactly this address (ENG-3401: the unsubscribe link of a
 * direct send names one of them). Same ownership rule as blockedRecipients; lower-cased exact match.
 */
export async function ourLeadRowsFor(userIds: Array<string | undefined>, address: string): Promise<any[]> {
  const email = String(address ?? '').trim().toLowerCase();
  if (!email) return [];
  return ourRows(email, await ownerSet(userIds), new ListOwners());
}

/** Plain addresses from a to/cc/bcc value: a string (comma or semicolon separated, "Name <a@b>" allowed) or an array of them. */
export function addressesOf(value: unknown): string[] {
  return parseAddresses(value).addresses;
}

/** The addresses among `recipients` that belong to a do-not-contact lead of ours (see above). Throws when it cannot be sure. */
export async function blockedRecipients(userIds: Array<string | undefined>, ...recipients: unknown[]): Promise<string[]> {
  const parsed = recipients.map(parseAddresses);
  // A piece too long to look at (a huge display name) could hide an address: not being able to check it means not sending, like a failed lookup.
  if (parsed.some(p => p.oversize)) throw new Error("A recipient is too long to check against do-not-contact");
  if (parsed.some(p => p.invalid)) throw new Error("A recipient could not be read as an email address, so it cannot be checked against do-not-contact");
  const addresses = [...new Set(parsed.flatMap(p => p.addresses))];
  if (addresses.length > MAX_RECIPIENT_ADDRESSES) throw new Error("Too many recipients to check against do-not-contact");
  if (addresses.length === 0) return [];
  const owners = await ownerSet(userIds);
  const listOwners = new ListOwners();
  const blocked: string[] = [];
  // Only the do-not-contact rows are looked at (and only their lists read), so rows of ours that are not marked never fill the cap: the index read goes on past
  // them (bounded by crmDb.findAllLeadsByEmail, which throws when it cannot finish). A row whose list is gone counts by its own userId (blocking only).
  for (const address of addresses) {
    try {
      if ((await ourRows(address, owners, listOwners, true, isDoNotContact)).length > 0) blocked.push(address);
    } catch (e) {
      // So many marked rows of ours that not all were seen: marked all the same.
      if (!(e instanceof Error && e.message.startsWith('Could not check a recipient: too many contacts'))) throw e;
      blocked.push(address);
    }
  }
  return blocked;
}

/**
 * What the CRM knows about whether each recipient address can receive mail (ENG-3401), for the addresses that are leads of ours; an address that is not
 * a lead of ours is left out. Same ownership rule, same refusal to guess as blockedRecipients: a recipient too long to read, or an address shared by so many
 * contacts that ours may be missing, throws.
 */
export async function recipientTrust(userIds: Array<string | undefined>, ...recipients: unknown[]): Promise<Array<{ address: string; trust: EmailTrust }>> {
  const parsed = recipients.map(parseAddresses);
  if (parsed.some(p => p.oversize)) throw new Error("A recipient is too long to check against email validation");
  if (parsed.some(p => p.invalid)) throw new Error("A recipient could not be read as an email address, so it cannot be checked against email validation");
  // `o'brien@x.com` is looked up as itself AND as its tail `brien@x.com` (which one is meant cannot be known); the price is a refusal naming the other address, which fails safe.
  const addresses = [...new Set(parsed.flatMap(p => p.strictAddresses))];
  if (addresses.length > MAX_RECIPIENT_ADDRESSES) throw new Error("Too many recipients to check against email validation");
  if (addresses.length === 0) return [];
  const owners = await ownerSet(userIds);
  const listOwners = new ListOwners();
  const out: Array<{ address: string; trust: EmailTrust }> = [];
  for (const address of addresses) {
    const mine = await ourRows(address, owners, listOwners);
    if (mine.length > 0) out.push({ address, trust: addressTrust(mine.map(emailTrustReading)) });
  }
  return out;
}

/**
 * One address's verdict. `blocked`: a copy of ours is do-not-contact (any reason, bounces included). `optedOut`: a copy of ours is do-not-contact and is
 * not a bounce (a bounce is status `do-not-contact` with reason `bounced`; status `unsubscribed` counts as an opt-out whatever reason it still carries,
 * since the status writers keep an earlier reason); the call list export tells the two apart, since a bounced person may still be phoned. Only the
 * export reads `optedOut`: no send decision uses it. `unsure`: too many contacts share the address to see all of ours.
 */
export interface LeadAddressVerdict { blocked: boolean; optedOut: boolean; unsure: boolean; trust: EmailTrust }

/**
 * The same two questions for leads' own addresses, one or many (a group email, a sequence step, the form auto-reply): is the address do-not-contact anywhere in our CRM, and what does validation
 * say about it. One lookup per address, a few at a time. `unsure`: too many contacts share the address to see all of ours, so it must not be sent to.
 * A lookup that fails throws. Addresses are taken as the plain address a lead holds, not parsed as a recipient header.
 */
export async function leadAddressVerdicts(userIds: Array<string | undefined>, leadAddresses: string[]): Promise<Map<string, LeadAddressVerdict>> {
  const addresses = [...new Set(leadAddresses.map((a) => a.trim().toLowerCase()))];
  const out = new Map<string, LeadAddressVerdict>();
  if (addresses.length === 0) return out;
  const owners = await ownerSet(userIds);
  const listOwners = new ListOwners();
  const CONCURRENT_LOOKUPS = 16;
  for (let i = 0; i < addresses.length; i += CONCURRENT_LOOKUPS) {
    await Promise.all(addresses.slice(i, i + CONCURRENT_LOOKUPS).map(async (address) => {
      let mine: any[] = [];
      let unsure = false;
      try {
        // Read once with the blocking rule (a row whose list is gone counts by its own userId); validation counts only the rows whose list is ours.
        mine = await ourRows(address, owners, listOwners, true);
      } catch (e) {
        if (!(e instanceof Error && /too many contacts share this address/.test(e.message))) throw e;
        unsure = true;
      }
      const strict = mine.filter((l) => isOurs(l, owners, listOwners));
      out.set(address, {
        blocked: mine.some((l) => isDoNotContact(l)),
        // A bounce is status do-not-contact with reason bounced; status unsubscribed is an opt-out whatever reason it still carries.
        optedOut: mine.some((l) => isDoNotContact(l) && !(l?.contactStatus === 'do-not-contact' && l?.contactStatusReason === 'bounced')),
        unsure,
        trust: addressTrust(strict.map(emailTrustReading)),
      });
    }));
  }
  return out;
}

export const blockedMessage = (blocked: string[]): string =>
  `Not sent: ${blocked.join(", ")} ${blocked.length === 1 ? "is" : "are"} marked do-not-contact (unsubscribed, bounced or opted out) in the CRM. Do not try to reach ${blocked.length === 1 ? "this person" : "these people"} another way: tell the user, and let them decide.`;

/** What the agent is told when the check itself could not be completed (the send is refused, not attempted). */
/** A recipient written in a way the guard cannot read safely: a different message from "could not check" (the agent can fix it by writing a plain address, and is told not to reach the person another way when the check itself failed). */
export const unreadableRecipientError = "Not sent: a recipient is not written as a plain email address that can be read safely (a comment, quotes or an extra @ sign in the name, a look-alike character, or a very long entry). Write each recipient as a plain address (name@domain.com, one per recipient) and send again. This is not a do-not-contact result.";
export const tooManyRecipientsError = "Not sent: too many recipients in one send to check (the limit is 1,000 addresses). Split it into smaller sends.";
export const contactCheckFailureMessage = (e: unknown): string => (e instanceof Error && /could not be read|is too long/.test(e.message) ? unreadableRecipientError : e instanceof Error && /Too many recipients/.test(e.message) ? tooManyRecipientsError : unverifiedContactError);
export const unverifiedContactError = "Not sent: could not check whether this contact is marked do-not-contact, so nothing was sent. Tell the user and let them decide; do not try to reach this person another way.";
