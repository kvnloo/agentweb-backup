const mockAccounts = jest.fn();
const mockUpdateConfig = jest.fn();
const mockAccountConsistent = jest.fn();
const mockGetTeam = jest.fn();
jest.mock("../connectedAccountsDb", () => ({ getAccountsWithOwnerIncludingOrgShared: (...a: any[]) => mockAccounts(...a), updateAccountConfig: (...a: any[]) => mockUpdateConfig(...a), getAccountByIdConsistent: (...a: any[]) => mockAccountConsistent(...a) }));
jest.mock("../../utils/crypto", () => ({ decryptPassword: (v: string) => { if (v === "bad") throw new Error("x"); return { password: `plain-${v}` }; } }));
jest.mock("../lemlistService", () => {
  const actual = jest.requireActual("../lemlistService");
  return { ...actual, getTeam: (...a: any[]) => mockGetTeam(...a) };
});

import { lemlistAccountId, lemlistConnectionExists, ownerOfLemlistAccountId, readLemlistSettledEvents, reportLemlistFailure, resolveLemlist, writeLemlistSettledEvents } from "../lemlistConnection";
import { SETTLED_MAX } from "../lemlistSettledEvents";
import { LemlistApiError } from "../lemlistService";

const acc = (userId: string, extra: any = {}) => ({ platform: "lemlist", userId, account_id: `lemlist-${userId}`, account_name: "Lemlist", config: { access_token: "enc", team_id: "tea_1", ...extra } });

describe("lemlistConnection", () => {
  beforeEach(() => { mockAccounts.mockReset(); mockUpdateConfig.mockReset(); mockGetTeam.mockReset(); mockAccountConsistent.mockReset(); });

  it("names one connection per user and reads the owner back", () => {
    expect(lemlistAccountId("u1")).toBe("lemlist-u1");
    expect(ownerOfLemlistAccountId("lemlist-u1")).toBe("u1");
    expect(ownerOfLemlistAccountId("smartlead-u1")).toBeNull();
  });

  it("uses the user's own connection, else the single shared one; asks when it is unclear", async () => {
    mockAccounts.mockResolvedValueOnce([acc("u1"), acc("u2")]);
    expect(await resolveLemlist("u1")).toMatchObject({ ok: true, apiKey: "plain-enc", ownerUserId: "u1", accountId: "lemlist-u1", teamId: "tea_1" });
    mockAccounts.mockResolvedValueOnce([acc("u2")]);
    expect(await resolveLemlist("u1")).toMatchObject({ ok: true, ownerUserId: "u2" });
    mockAccounts.mockResolvedValueOnce([acc("u2"), acc("u3")]);
    expect(await resolveLemlist("u1")).toMatchObject({ ok: false, reason: "choose" });
    mockAccounts.mockResolvedValueOnce([{ platform: "smartlead", account_id: "x" }]);
    expect(await resolveLemlist("u1")).toMatchObject({ ok: false, reason: "not_connected" });
  });

  it("an unreadable key is refused, and a flagged key is re-probed (cleared if it works, refused if Lemlist still rejects it)", async () => {
    mockAccounts.mockResolvedValueOnce([acc("u1", { access_token: "bad" })]);
    expect(await resolveLemlist("u1")).toMatchObject({ ok: false, reason: "key_unreadable" });
    mockAccounts.mockResolvedValueOnce([acc("u1", { needs_reconnect: true })]);
    mockGetTeam.mockResolvedValueOnce({ id: "tea_1", name: "x" });
    expect(await resolveLemlist("u1")).toMatchObject({ ok: true });
    expect(mockUpdateConfig).toHaveBeenCalledWith("u1", "lemlist", "lemlist-u1", expect.any(Function));
    mockAccounts.mockResolvedValueOnce([acc("u1", { needs_reconnect: true })]);
    mockGetTeam.mockRejectedValueOnce(new LemlistApiError("401", 401));
    expect(await resolveLemlist("u1")).toMatchObject({ ok: false, reason: "key_rejected" });
  });

  describe("lemlistConnectionExists (a webhook delivery asks this, so it reads no key and calls nothing)", () => {
    it("is true for the owner's own stored connection", async () => {
      mockAccounts.mockResolvedValueOnce([acc("u1")]);
      expect(await lemlistConnectionExists("u1", "lemlist-u1")).toBe(true);
      expect(mockAccounts).toHaveBeenCalledWith("u1");
    });

    it("is false for an id that is not stored, one of another platform, an empty account list, and a teammate's connection named as the owner's", async () => {
      mockAccounts.mockResolvedValueOnce([acc("u1")]);
      expect(await lemlistConnectionExists("u1", "lemlist-u9")).toBe(false);
      mockAccounts.mockResolvedValueOnce([{ platform: "smartlead", account_id: "lemlist-u1", userId: "u1", config: {} }]);
      expect(await lemlistConnectionExists("u1", "lemlist-u1")).toBe(false);
      mockAccounts.mockResolvedValueOnce([]);
      expect(await lemlistConnectionExists("u1", "lemlist-u1")).toBe(false);
      mockAccounts.mockResolvedValueOnce([acc("u2")]); // shared with u1 by u2: the id names u2's connection, not u1's
      expect(await lemlistConnectionExists("u1", "lemlist-u2")).toBe(false);
    });

    it("is true for a connection whose key Lemlist rejected (its events are still wanted), without decrypting or probing anything", async () => {
      mockAccounts.mockResolvedValueOnce([acc("u1", { needs_reconnect: true, access_token: "bad" })]); // "bad" would throw if it were decrypted
      expect(await lemlistConnectionExists("u1", "lemlist-u1")).toBe(true);
      expect(mockGetTeam).not.toHaveBeenCalled();
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it("treats a row with no owner field as the owner's own, and lets a read error through (the delivery is retried)", async () => {
      mockAccounts.mockResolvedValueOnce([{ platform: "lemlist", account_id: "lemlist-u1", account_name: "Lemlist", config: {} }]);
      expect(await lemlistConnectionExists("u1", "lemlist-u1")).toBe(true);
      mockAccounts.mockRejectedValueOnce(new Error("dynamo down"));
      await expect(lemlistConnectionExists("u1", "lemlist-u1")).rejects.toThrow("dynamo down");
    });
  });

  it("flags a key dead only after an independent probe agrees", async () => {
    const r = { ok: true as const, apiKey: "k", ownerUserId: "u1", accountId: "lemlist-u1", accountName: "Lemlist" };
    expect(await reportLemlistFailure(r, new Error("x"))).toBe("not_an_auth_error");
    mockGetTeam.mockResolvedValueOnce({ id: "tea_1" });
    expect(await reportLemlistFailure(r, new LemlistApiError("403", 403))).toBe("forbidden_resource");
    mockGetTeam.mockRejectedValueOnce(new LemlistApiError("timeout"));
    expect(await reportLemlistFailure(r, new LemlistApiError("401", 401))).toBe("transient_auth_error");
    expect(mockUpdateConfig).not.toHaveBeenCalled();
    mockGetTeam.mockRejectedValueOnce(new LemlistApiError("401", 401));
    expect(await reportLemlistFailure(r, new LemlistApiError("401", 401))).toBe("key_rejected");
    expect(mockUpdateConfig).toHaveBeenCalledWith("u1", "lemlist", "lemlist-u1", { needs_reconnect: true });
  });

  describe("the connection's record of settled replies (C1)", () => {
    const NOW = Date.parse("2026-12-09T12:00:00.000Z");
    const entry = (k: string, o: "done" | "ignored" = "done", ageMs = 1000) => ({ k, o, t: NOW - ageMs });

    it("reads them with a consistent read of the owner's record, only the well-formed ones; an old record without the field, or one that cannot be found, has none", async () => {
      mockAccountConsistent.mockResolvedValueOnce({ platform: "lemlist", config: { recentEvents: [entry("act_1"), { k: 1 }, "x"] } });
      expect(await readLemlistSettledEvents("u1", "lemlist-u1")).toEqual([entry("act_1")]);
      expect(mockAccountConsistent).toHaveBeenCalledWith("lemlist-u1", "u1", "lemlist");
      mockAccountConsistent.mockResolvedValueOnce({ platform: "lemlist", config: { access_token: "enc" } });
      expect(await readLemlistSettledEvents("u1", "lemlist-u1")).toEqual([]);
      mockAccountConsistent.mockResolvedValueOnce(null);
      expect(await readLemlistSettledEvents("u1", "lemlist-u1")).toEqual([]);
    });

    it("writes through updateAccountConfig as a derived mutation (it re-reads and re-applies on a collision), on the OWNER's record", async () => {
      mockUpdateConfig.mockResolvedValue(undefined);
      await writeLemlistSettledEvents("u1", "lemlist-u1", [entry("act_new")], NOW);
      const [userId, platform, accountId, mutation] = mockUpdateConfig.mock.calls[0];
      expect([userId, platform, accountId, typeof mutation]).toEqual(["u1", "lemlist", "lemlist-u1", "function"]);
    });

    it("the mutation is a UNION with what is stored at that moment: another instance's entries are kept (the merge is recomputed from the fresh record on every try)", async () => {
      mockUpdateConfig.mockResolvedValue(undefined);
      await writeLemlistSettledEvents("u1", "lemlist-u1", [entry("act_mine")], NOW);
      const mutation = mockUpdateConfig.mock.calls[0][3];
      const first = mutation({ access_token: "enc", recentEvents: [entry("act_theirs", "ignored")] });
      expect(first.updates.recentEvents.map((x: any) => [x.k, x.o]).sort()).toEqual([["act_mine", "done"], ["act_theirs", "ignored"]]);
      // a collision: the record now holds yet another instance's entry, and the same mutation is applied to it
      const second = mutation({ access_token: "enc", recentEvents: [entry("act_theirs", "ignored"), entry("act_third", "done", 500)] });
      expect(second.updates.recentEvents.map((x: any) => x.k).sort()).toEqual(["act_mine", "act_theirs", "act_third"]);
      expect(first.updates).not.toHaveProperty("access_token"); // only this one field is written
    });

    it("prunes entries older than 72 hours on write and keeps the record to 300", async () => {
      mockUpdateConfig.mockResolvedValue(undefined);
      await writeLemlistSettledEvents("u1", "lemlist-u1", [entry("act_mine")], NOW);
      const mutation = mockUpdateConfig.mock.calls[0][3];
      const stored = [entry("act_stale", "done", 73 * 3600 * 1000), ...Array.from({ length: SETTLED_MAX + 20 }, (_, i) => entry(`act_${i}`, "done", 10_000 + (SETTLED_MAX + 20 - i)))];
      const out = mutation({ recentEvents: stored }).updates.recentEvents;
      expect(out).toHaveLength(SETTLED_MAX);
      expect(out.some((x: any) => x.k === "act_stale")).toBe(false);
      expect(out.some((x: any) => x.k === "act_mine")).toBe(true);
    });

    it("a write that would change nothing is skipped (no write at all)", async () => {
      mockUpdateConfig.mockResolvedValue(undefined);
      await writeLemlistSettledEvents("u1", "lemlist-u1", [entry("act_1", "done", 100)], NOW);
      const mutation = mockUpdateConfig.mock.calls[0][3];
      expect(mutation({ recentEvents: [entry("act_1", "done", 5000)] })).toEqual({ updates: {}, skip: true });
      expect(mutation({ recentEvents: [entry("act_1", "ignored", 5000)] }).updates).toBeDefined();
    });

    it("an old record with no field gets one", async () => {
      mockUpdateConfig.mockResolvedValue(undefined);
      await writeLemlistSettledEvents("u1", "lemlist-u1", [entry("act_1")], NOW);
      expect(mockUpdateConfig.mock.calls[0][3]({ access_token: "enc" }).updates.recentEvents).toEqual([entry("act_1")]);
    });

    it("a failed write is thrown to the caller (which logs it and carries on)", async () => {
      mockUpdateConfig.mockRejectedValue(Object.assign(new Error("changed while updating"), { code: "ConnectedAccountChanged" }));
      await expect(writeLemlistSettledEvents("u1", "lemlist-u1", [entry("act_1")], NOW)).rejects.toThrow(/changed while updating/);
    });
  });
});
