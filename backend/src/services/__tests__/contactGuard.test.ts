jest.mock("../db", () => ({
  crmDb: { findAllLeadsByEmail: jest.fn(), getLeadListById: jest.fn(), getLeadListOwners: jest.fn() },
  userDb: { getUserById: jest.fn() },
  orgDb: { getOrgMembers: jest.fn() },
}));
import { addressesOf, blockedMessage, blockedRecipients, leadAddressVerdicts, ourLeadRowsFor, unverifiedContactError } from "../contactGuard";
import { crmDb, orgDb, userDb } from "../db";

const db = crmDb as unknown as { findAllLeadsByEmail: jest.Mock; getLeadListById: jest.Mock; getLeadListOwners: jest.Mock };
const users = userDb as unknown as { getUserById: jest.Mock };
const orgs = orgDb as unknown as { getOrgMembers: jest.Mock };
beforeEach(() => {
  jest.resetAllMocks();
  users.getUserById.mockResolvedValue({ userId: "u1" }); // no org by default
  orgs.getOrgMembers.mockResolvedValue([]);
  // The guard reads list owners in one batch; the fixtures below say who owns each list through getLeadListById, which the guard itself never calls.
  db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map(await Promise.all(ids.map(async (id) => [id, ((await db.getLeadListById(id)) as any)?.userId || undefined] as const))));
});

describe("ourLeadRowsFor (ENG-3401: which rows one opt-out may mark)", () => {
  const row = (leadId: string, listId: string, extra = {}) => ({ leadId, listId, email: "pat@x.com", ...extra });
  const ownersOf = (map: Record<string, string>) => db.getLeadListById.mockImplementation(async (id: string) => (map[id] ? { listId: id, userId: map[id] } : null));

  it("returns our rows and our org's rows, never another customer's", async () => {
    users.getUserById.mockResolvedValue({ userId: "u1", orgId: "org1" });
    orgs.getOrgMembers.mockResolvedValue([{ userId: "u1" }, { userId: "mate" }]);
    ownersOf({ mine: "u1", mates: "mate", theirs: "stranger" });
    db.findAllLeadsByEmail.mockResolvedValue([row("a", "mine"), row("b", "mates"), row("c", "theirs"), row("d", "gone")]);
    expect((await ourLeadRowsFor(["u1"], " Pat@X.com ")).map((r) => r.leadId)).toEqual(["a", "b"]);
    expect(db.findAllLeadsByEmail).toHaveBeenCalledWith("pat@x.com", expect.any(Number), expect.any(Function));
  });

  it("ENG-3401: whose a row is comes from its list, never from the row's own userId (a client can set it); each list read once", async () => {
    ownersOf({ mine: "u1", theirs: "stranger" });
    db.findAllLeadsByEmail.mockResolvedValue([
      row("forged-in", "theirs", { userId: "u1", contactStatus: "do-not-contact" }), // another customer's row claiming to be ours
      row("forged-out", "mine", { userId: "stranger" }), // our row claiming to be theirs
      row("plain", "mine", { userId: "u1" }),
    ]);
    expect((await ourLeadRowsFor(["u1"], "pat@x.com")).map((r) => r.leadId)).toEqual(["forged-out", "plain"]);
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
    expect([...db.getLeadListOwners.mock.calls[0][0]].sort()).toEqual(["mine", "theirs"]);
    expect(await blockedRecipients(["u1"], "pat@x.com")).toEqual([]); // the other customer's do-not-contact row blocks nothing of ours
  });

  it("refuses when the read may be cut short, and reads nothing for an empty address", async () => {
    ownersOf({ mine: "u1" });
    db.findAllLeadsByEmail.mockImplementation(async (_e: string, cap: number) => Array.from({ length: cap }, (_, i) => row(`l${i}`, "mine")));
    await expect(ourLeadRowsFor(["u1"], "pat@x.com")).rejects.toThrow(/too many/);
    db.findAllLeadsByEmail.mockClear();
    expect(await ourLeadRowsFor(["u1"], "  ")).toEqual([]);
    expect(db.findAllLeadsByEmail).not.toHaveBeenCalled();
  });
});

describe("addresses in a to/cc/bcc value", () => {
  it("handles strings, lists, display names, separators, mailto: and case", () => {
    expect(addressesOf("a@x.com")).toEqual(["a@x.com"]);
    expect(addressesOf("Ann <A@X.com>, b@y.com; \"C, D\" <c@z.com>")).toEqual(["a@x.com", "b@y.com", "c@z.com"]);
    expect(addressesOf(["a@x.com", "A@X.COM", "b@y.com"])).toEqual(["a@x.com", "b@y.com"]);
    expect(addressesOf("mailto:a@x.com")).toEqual(["a@x.com"]);
    expect(addressesOf("Ann <mailto:a@x.com>")).toEqual(["a@x.com"]);
    expect(addressesOf("a@x.com c@y.com")).toEqual(["a@x.com", "c@y.com"]);
    expect(addressesOf("(a@x.com)")).toEqual(["a@x.com"]);
    expect(addressesOf("[a@x.com]")).toEqual(["a@x.com"]);
    expect(addressesOf("a@x.com.")).toEqual(["a@x.com"]);
    expect(addressesOf("a@x.com)")).toEqual(["a@x.com"]);
    expect(addressesOf("mailto:a@x.com?subject=hi")).toEqual(["a@x.com"]);
    expect(addressesOf([["a@x.com"], [["b@x.com"]]])).toEqual(["a@x.com", "b@x.com"]);
    // a `?` inside the local part is part of the address; only a query AFTER the domain is cut
    expect(addressesOf("what?@x.com")).toEqual(["what?@x.com"]);
    expect(addressesOf("a@x.com?subject=hi&body=b")).toEqual(["a@x.com"]);
    // an apostrophe is legal in a local part: o'brien@x.com is looked up as written, not as brien@x.com
    expect(new Set(addressesOf("o'brien@x.com"))).toEqual(new Set(["o'brien@x.com", "brien@x.com"])); // as written, and as a quoted address
    expect(new Set(addressesOf("Pat O'Brien <o'brien@x.com>"))).toEqual(new Set(["o'brien@x.com", "brien@x.com"]));
    expect(addressesOf("'a@x.com'")).toEqual(expect.arrayContaining(["a@x.com"]));
    // quoting that is not at the very start: the address is still found (the old parser found all of these)
    for (const wrapped of ["name='a@x.com'", "{'a@x.com'}", "*'a@x.com'", "<'a@x.com'>", "to=\"'a@x.com'\"", "x:'a@x.com'", "[''a@x.com'']", "list=['a@x.com', 'b@y.com']"]) {
      expect(addressesOf(wrapped)).toEqual(expect.arrayContaining(["a@x.com"]));
    }
    expect(addressesOf("list=['a@x.com', 'b@y.com']")).toEqual(expect.arrayContaining(["a@x.com", "b@y.com"]));
    expect(addressesOf("o'brien@x.com")).toEqual(expect.arrayContaining(["o'brien@x.com"])); // and a real apostrophe is still looked up as written
    expect(addressesOf("'".repeat(10) + "a@x.com").length).toBeLessThanOrEqual(6); // a hostile run of quotes cannot mean hundreds of lookups
    expect(new Set(addressesOf("x@y.com, o'neil@z.com"))).toEqual(new Set(["x@y.com", "o'neil@z.com", "neil@z.com"]));
    // `{` and `}` are legal in a local part and are not stripped
    expect(addressesOf("{a}@x.com")).toEqual(["{a}@x.com"]);
    expect(addressesOf(undefined)).toEqual([]);
    expect(addressesOf(42)).toEqual([]);
    expect(addressesOf("no address here")).toEqual([]);
  });
});

/**
 * The address parser as it was BEFORE the apostrophe handling was added (the main pass, unchanged). The new parser must find every clean address this one
 * finds, for any input: an apostrophe change once lost addresses this caught (`name='a@x.com'`, `'(a@x.com)'`, `'a@x.com'|'b@y.com'`), and a lost address is a
 * blocked contact that can be emailed. Found by differential testing against this baseline (2,895 hand-built inputs and 300,000 random strings, zero losses).
 */
function baselineAddressesOf(value: unknown): string[] {
  const clean = (raw: string) => {
    let t = raw.trim().toLowerCase();
    const at = t.indexOf("@");
    const q = at >= 0 ? t.indexOf("?", at) : -1;
    if (q >= 0) t = t.slice(0, q);
    let start = 0, end = t.length;
    while (start < end && "([".includes(t[start])) start++;
    while (end > start && ")].".includes(t[end - 1])) end--;
    return t.slice(start, end);
  };
  const out = new Set<string>();
  const parts = Array.isArray(value) ? value.flat(Infinity) : typeof value === "string" ? [value] : [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    for (const piece of part.split(/[;,]/)) {
      if (piece.length > 600) continue;
      const bracketed = [...piece.matchAll(/<(?:mailto:)?([^<>\s]+@[^<>\s]+)>/gi)];
      const found = bracketed.length > 0 ? bracketed : [...piece.matchAll(/(?:mailto:)?([^\s<>";,:]+@[^\s<>"';,]+)/gi)];
      for (const m of found) { const c = clean(m[1]); if (c.includes("@")) out.add(c); }
    }
  }
  return [...out];
}

describe("the parser never loses an address the baseline parser found (ENG-673)", () => {
  it("forms that an earlier apostrophe change lost: quoted, joined by punctuation, wrapped in brackets after a quote, or behind many quotes", () => {
    const forms = [
      "name='a@x.com'", "{'a@x.com'}", "*'a@x.com'", "<'a@x.com'>", "x:'a@x.com'", "'(a@x.com)'", "['(a@x.com)']", "'[a@x.com]'", "name='(a@x.com)'", "x'(a@x.com)",
      "'a@x.com'|'b@y.com'", "'a@x.com''b@y.com'", "a@x.com'b@y.com", "'a@x.com'+'b@y.com'", "'a@x.com'/'b@y.com'", "'a@x.com'&'b@y.com'", "'a@x.com'='b@y.com'",
      "['a@x.com'|'b@y.com']", "a@x.com'&cc=b@y.com", "a@x.com'/b@y.com", "x:'a@x.com'|b@y.com", "a@x.com", "x'x'x'x'x'x'a@x.com", "'a'b'c'd'e'f'g'a@x.com",
      "a'b@o'brien@x.com",
    ];
    for (const f of forms) for (const addr of baselineAddressesOf(f).filter(a => !/['"]/.test(a))) expect({ f, found: addressesOf(f).includes(addr), addr }).toEqual({ f, found: true, addr });
  });

  it("for 20,000 random strings of quote, bracket, punctuation and address fragments, nothing clean from the baseline is missing", () => {
    const tokens = ["'", "'", "\"", "a@x.com", "b@y.com", "o'b@x.com", " ", ",", "<", ">", "(", ")", "[", "]", "{", "}", ":", "=", "mailto:", "?", "n", ".", " <", "> ", "*", "|", "&", "+", "/"];
    let seed = 4242;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const losses: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      let str = "";
      for (let j = 0, k = 1 + Math.floor(rnd() * 9); j < k; j++) str += tokens[Math.floor(rnd() * tokens.length)];
      const now = addressesOf(str);
      for (const addr of baselineAddressesOf(str)) if (!/['"]/.test(addr) && !now.includes(addr)) losses.push(`${JSON.stringify(str)} lost ${addr}`);
    }
    expect(losses.slice(0, 5)).toEqual([]);
  });

  it("a bounded number of readings of one address, and the bare address inside the quotes is always among them", () => {
    for (const n of [3, 6, 10, 40, 200]) {
      for (const input of ["'".repeat(n) + "a@x.com", "x'".repeat(n) + "a@x.com"]) {
        expect(addressesOf(input).length).toBeLessThanOrEqual(7); // the main pass's one plus at most 6 extra readings
        expect(addressesOf(input)).toContain("a@x.com");
      }
    }
    expect(addressesOf("x'".repeat(40) + "a@x.com").length).toBeGreaterThan(3); // and the readings are really produced (the cap is not hiding a broken pass)
    expect(addressesOf("'a'b'c'd'e'f'g'a@x.com")).toContain("a@x.com");
  });
});

describe("blocking by address (agent email tools, the Emma API) (ENG-673)", () => {
  it("blocks an address that belongs to a do-not-contact lead of the sender, in any of the three statuses", async () => {
    for (const status of [{ contactStatus: "do-not-contact" }, { contactStatus: "unsubscribed" }, { unsubscribedFromGroupEmail: true }]) {
      db.findAllLeadsByEmail.mockResolvedValue([{ userId: "u1", ...status }]);
      expect(await blockedRecipients(["u1"], "a@x.com")).toEqual(["a@x.com"]);
    }
  });
  it("also checks cc and bcc, and the mailbox owner as well as the caller", async () => {
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => (a === "bcc@x.com" ? [{ userId: "owner", contactStatus: "do-not-contact" }] : []));
    expect(await blockedRecipients(["caller", "owner"], "a@x.com", "b@x.com", "bcc@x.com")).toEqual(["bcc@x.com"]);
  });
  it("ignores another customer's block, an active lead, and an unknown address", async () => {
    db.findAllLeadsByEmail.mockResolvedValue([{ userId: "someone-else", contactStatus: "do-not-contact" }]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
    db.findAllLeadsByEmail.mockResolvedValue([{ userId: "u1", contactStatus: "active" }, { userId: "u1" }]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
    db.findAllLeadsByEmail.mockResolvedValue([]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
  });
  it("blocks when ANY copy of the contact (several lists) is blocked", async () => {
    db.findAllLeadsByEmail.mockResolvedValue([{ userId: "u1", contactStatus: "active" }, { userId: "u1", contactStatus: "unsubscribed" }]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual(["a@x.com"]);
  });

  it("a block set by a teammate in the same org holds for the whole team, whether or not CRM sharing is on", async () => {
    users.getUserById.mockResolvedValue({ userId: "u1", orgId: "org1" });
    orgs.getOrgMembers.mockResolvedValue([{ userId: "u1" }, { userId: "teammate" }]);
    db.findAllLeadsByEmail.mockResolvedValue([{ userId: "teammate", contactStatus: "do-not-contact" }]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual(["a@x.com"]);
    db.findAllLeadsByEmail.mockResolvedValue([{ userId: "other-org-user", contactStatus: "do-not-contact" }]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
  });

  it("a lead with no owner recorded is resolved through its list, and blocked when the list is ours (never silently allowed)", async () => {
    db.findAllLeadsByEmail.mockResolvedValue([{ listId: "L1", contactStatus: "unsubscribed" }]);
    db.getLeadListById.mockResolvedValue({ userId: "u1" });
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual(["a@x.com"]);
    db.getLeadListById.mockResolvedValue({ userId: "someone-else" });
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
    db.getLeadListById.mockResolvedValue(null);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
  });

  it("ENG-3401: the lists are read in ONE batch per call (50 lists, several addresses); a list that is gone or names no owner falls back to the row's own userId for blocking only", async () => {
    const lists = Array.from({ length: 50 }, (_, i) => `L${i}`);
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => lists.map((listId) => ({ listId, email: a, contactStatus: "do-not-contact", userId: "someone-else" })));
    db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, "someone-else"])));
    expect(await blockedRecipients(["u1"], "a@x.com", "b@x.com")).toEqual([]);
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
    expect(db.getLeadListOwners.mock.calls[0][0]).toHaveLength(50);
    expect(db.getLeadListById).not.toHaveBeenCalled();
    db.getLeadListOwners.mockClear();
    expect(await ourLeadRowsFor(["u1"], "a@x.com")).toEqual([]);
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
    // The list is gone (or names no owner): the row's own userId blocks, as on main; it never makes the row "ours" for marking.
    db.findAllLeadsByEmail.mockResolvedValue([{ listId: "gone", email: "a@x.com", userId: "u1", contactStatus: "do-not-contact" }]);
    db.getLeadListOwners.mockResolvedValue(new Map([["gone", undefined]]));
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual(["a@x.com"]);
    expect(await ourLeadRowsFor(["u1"], "a@x.com")).toEqual([]);
    // Only do-not-contact rows have their lists read for blocking.
    db.getLeadListOwners.mockClear();
    db.findAllLeadsByEmail.mockResolvedValue([{ listId: "L1", email: "a@x.com", contactStatus: "active" }]);
    expect(await blockedRecipients(["u1"], "a@x.com")).toEqual([]);
    expect(db.getLeadListOwners).not.toHaveBeenCalled();
  });

  it("ENG-3401: a list read that fails refuses (throws), as a failed lookup always did: the send is refused or held, never sent unverified", async () => {
    db.findAllLeadsByEmail.mockResolvedValue([{ listId: "L1", email: "a@x.com", userId: "u1", contactStatus: "do-not-contact" }]);
    db.getLeadListOwners.mockRejectedValue(new Error("lists unreadable"));
    await expect(blockedRecipients(["u1"], "a@x.com")).rejects.toThrow("lists unreadable");
    await expect(ourLeadRowsFor(["u1"], "a@x.com")).rejects.toThrow("lists unreadable");
  });

  it("ENG-3401 with #4563: leadAddressVerdicts blocks by the blocking rule, takes validation only from rows whose list is ours, and shares list reads between lookups", async () => {
    const undeliverable = { customFields: { email_validation: { status: "undeliverable" } } };
    const deliverable = { customFields: { email_validation: { status: "deliverable" } } };
    db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, id === "theirs" ? "someone-else" : id === "gone" ? undefined : "u1"])));
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => ({
      "orphan@x.com": [{ listId: "gone", userId: "u1", email: a, contactStatus: "do-not-contact" }],
      "orphanvalid@x.com": [{ listId: "gone", userId: "u1", email: a, ...undeliverable }, { listId: "L1", email: a, ...deliverable }],
      "theirs@x.com": [{ listId: "theirs", userId: "u1", email: a, contactStatus: "do-not-contact", ...undeliverable }],
    } as Record<string, any[]>)[a] ?? []);
    const v = await leadAddressVerdicts(["u1"], ["orphan@x.com", "orphanvalid@x.com", "theirs@x.com"]);
    expect(v.get("orphan@x.com")).toMatchObject({ blocked: true, unsure: false });
    expect(v.get("orphanvalid@x.com")).toMatchObject({ blocked: false, trust: "deliverable" }); // the orphan row's result is not taken for validation
    expect(v.get("theirs@x.com")).toMatchObject({ blocked: false, trust: "unvalidated" }); // another customer's list: nothing of it counts
    // Lookups running side by side read a shared list once.
    db.getLeadListOwners.mockClear();
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => [{ listId: "L1", email: a }]);
    await leadAddressVerdicts(["u1"], ["a@x.com", "b@x.com", "c@x.com"]);
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
  });

  it("leadAddressVerdicts tells an opt-out apart from a bounce (optedOut), so a bounced person can still be phoned; blocked is unchanged", async () => {
    db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, "u1"])));
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => ({
      "bounced@x.com": [{ listId: "L1", email: a, contactStatus: "do-not-contact", contactStatusReason: "bounced" }],
      "optout@x.com": [{ listId: "L1", email: a, contactStatus: "do-not-contact", contactStatusReason: "bounced" }, { listId: "L2", email: a, contactStatus: "unsubscribed", contactStatusReason: "opted-out" }],
      "legacy@x.com": [{ listId: "L1", email: a, unsubscribedFromGroupEmail: true }],
      "flagged@x.com": [{ listId: "L1", email: a, contactStatus: "do-not-contact" }],
      "fine@x.com": [{ listId: "L1", email: a }],
    } as Record<string, any[]>)[a] ?? []);
    const v = await leadAddressVerdicts(["u1"], ["bounced@x.com", "optout@x.com", "legacy@x.com", "flagged@x.com", "fine@x.com"]);
    expect(v.get("bounced@x.com")).toMatchObject({ blocked: true, optedOut: false });
    expect(v.get("optout@x.com")).toMatchObject({ blocked: true, optedOut: true });
    expect(v.get("legacy@x.com")).toMatchObject({ blocked: true, optedOut: true });
    expect(v.get("flagged@x.com")).toMatchObject({ blocked: true, optedOut: true });
    expect(v.get("fine@x.com")).toMatchObject({ blocked: false, optedOut: false });
  });

  it("a bounce written by the system, or the validation auto-mark, is not an opt-out", async () => {
    db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, "u1"])));
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => ({
      "sys@x.com": [{ listId: "L1", email: a, contactStatus: "do-not-contact", contactStatusReason: "bounced", contactStatusUpdatedBy: "system" }],
      "val@x.com": [{ listId: "L1", email: a, contactStatus: "do-not-contact", contactStatusReason: "bounced", contactStatusUpdatedBy: "u1", contactStatusNote: "Email undeliverable" }],
    } as Record<string, any[]>)[a] ?? []);
    const v = await leadAddressVerdicts(["u1"], ["sys@x.com", "val@x.com"]);
    expect(v.get("sys@x.com")).toMatchObject({ blocked: true, optedOut: false });
    expect(v.get("val@x.com")).toMatchObject({ blocked: true, optedOut: false });
  });

  it("an unsubscribe written over an earlier bounce (Emma or bulk status keep the old reason) is optedOut; blocked is the same as before", async () => {
    db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, "u1"])));
    db.findAllLeadsByEmail.mockImplementation(async (a: string) => ({
      "jane@x.com": [{ listId: "L1", email: a, contactStatus: "unsubscribed", contactStatusReason: "bounced" }],
      "bulk@x.com": [{ listId: "L1", email: a, contactStatus: "do-not-contact", contactStatusReason: "bounced", contactStatusUpdatedBy: "u1" }],
    } as Record<string, any[]>)[a] ?? []);
    const v = await leadAddressVerdicts(["u1"], ["jane@x.com", "bulk@x.com"]);
    expect(v.get("jane@x.com")).toMatchObject({ blocked: true, optedOut: true });
    // A person (not the system) wrote "do not contact" over a bounce and the old reason stayed: read as an opt-out, never as a bounce.
    expect(v.get("bulk@x.com")).toMatchObject({ blocked: true, optedOut: true });
    // The send path reads only blocked/unsure, which are unchanged:
    await expect(blockedRecipients(["u1"], "jane@x.com, bulk@x.com")).resolves.toEqual(["jane@x.com", "bulk@x.com"]);
  });

  it("refuses (throws) when the lookup failed or hit its row cap, instead of sending unverified", async () => {
    db.findAllLeadsByEmail.mockRejectedValue(new Error("dynamo down"));
    await expect(blockedRecipients(["u1"], "a@x.com")).rejects.toThrow("dynamo down");
    // Blocking looks only at marked rows: 200 unmarked rows of ours do not fill the cap (the index read goes on past them), and 200 marked ones block.
    db.findAllLeadsByEmail.mockResolvedValue(Array.from({ length: 200 }, () => ({ userId: "u1", contactStatus: "active" })));
    await expect(blockedRecipients(["u1"], "info@x.com")).resolves.toEqual([]);
    db.findAllLeadsByEmail.mockResolvedValue(Array.from({ length: 200 }, () => ({ userId: "u1", contactStatus: "do-not-contact" })));
    await expect(blockedRecipients(["u1"], "info@x.com")).resolves.toEqual(["info@x.com"]);
    db.findAllLeadsByEmail.mockRejectedValue(new Error("too many contacts share this address")); // the index read could not finish
    await expect(blockedRecipients(["u1"], "info@x.com")).rejects.toThrow("too many contacts share this address");
    // ENG-3401: another customer's rows do not count towards the cap.
    db.findAllLeadsByEmail.mockResolvedValue(Array.from({ length: 200 }, () => ({ userId: "other", contactStatus: "active" })));
    await expect(blockedRecipients(["u1"], "info@x.com")).resolves.toEqual([]);
  });

  it("long hostile input is bounded: a piece over the length limit is skipped, and 100,000 characters take well under a second", () => {
    const started = Date.now();
    expect(addressesOf("a".repeat(100_000))).toEqual([]);
    expect(addressesOf(".".repeat(100_000) + "x")).toEqual([]);
    expect(addressesOf("(".repeat(50_000) + ")".repeat(50_000))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    // a normal address next to a hostile piece is still found
    expect(addressesOf(`${"a".repeat(5000)}, ok@x.com`)).toEqual(["ok@x.com"]);
  });

  it("a recipient too long to look at REFUSES the send instead of being skipped, even next to a fine address", async () => {
    db.findAllLeadsByEmail.mockResolvedValue([]);
    await expect(blockedRecipients(["u1"], `"${"N".repeat(700)}" <hidden@x.com>`)).rejects.toThrow("too long to check");
    await expect(blockedRecipients(["u1"], "ok@x.com", ["fine@x.com", "z".repeat(700)])).rejects.toThrow("too long to check");
    expect(await blockedRecipients(["u1"], "ok@x.com")).toEqual([]);
  });

  it("does no lookup at all for a send with no address", async () => {
    expect(await blockedRecipients(["u1"], undefined, "")).toEqual([]);
    expect(db.findAllLeadsByEmail).not.toHaveBeenCalled();
  });

  it("the messages name only the caller's own addresses, tell the agent not to route around, and carry no internal wording", () => {
    expect(blockedMessage(["a@x.com"])).toContain("a@x.com is marked do-not-contact");
    expect(blockedMessage(["a@x.com", "b@x.com"])).toContain("are marked");
    expect(blockedMessage(["a@x.com"]) + unverifiedContactError).not.toMatch(/ENG|Linear|ticket|slice/i);
    expect(unverifiedContactError).toContain("nothing was sent");
  });
});
