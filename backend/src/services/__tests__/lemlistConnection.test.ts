const mockAccounts = jest.fn();
const mockUpdateConfig = jest.fn();
const mockGetTeam = jest.fn();
jest.mock("../connectedAccountsDb", () => ({ getAccountsWithOwnerIncludingOrgShared: (...a: any[]) => mockAccounts(...a), updateAccountConfig: (...a: any[]) => mockUpdateConfig(...a) }));
jest.mock("../../utils/crypto", () => ({ decryptPassword: (v: string) => { if (v === "bad") throw new Error("x"); return { password: `plain-${v}` }; } }));
jest.mock("../lemlistService", () => {
  const actual = jest.requireActual("../lemlistService");
  return { ...actual, getTeam: (...a: any[]) => mockGetTeam(...a) };
});

import { lemlistAccountId, ownerOfLemlistAccountId, reportLemlistFailure, resolveLemlist } from "../lemlistConnection";
import { LemlistApiError } from "../lemlistService";

const acc = (userId: string, extra: any = {}) => ({ platform: "lemlist", userId, account_id: `lemlist-${userId}`, account_name: "Lemlist", config: { access_token: "enc", team_id: "tea_1", ...extra } });

describe("lemlistConnection", () => {
  beforeEach(() => { mockAccounts.mockReset(); mockUpdateConfig.mockReset(); mockGetTeam.mockReset(); });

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
});
