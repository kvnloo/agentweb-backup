const mockScan = jest.fn();
const mockResolve = jest.fn();
const mockReport = jest.fn();
const mockListActivities = jest.fn();
const mockListHooks = jest.fn();
const mockDeleteHook = jest.fn();
const mockPlacements = jest.fn();
const mockEnd = jest.fn();
const mockFindByEmail = jest.fn();
jest.mock("../db", () => ({ userDb: { scanWithFilter: (...a: any[]) => mockScan(...a) }, crmDb: { findAllLeadsByEmail: (...a: any[]) => mockFindByEmail(...a) } }));
jest.mock("../crmAccessControl", () => ({ canDestructiveCrmList: jest.fn() }));
jest.mock("../leadListAlertService", () => ({ leadListAlertService: { notifyLeadListOwnerIfConfigured: jest.fn() } }));
jest.mock("../../config/jwt", () => ({ getJwtSecret: () => "s" }));
jest.mock("../lemlistConnection", () => ({
  ...jest.requireActual("../lemlistConnection"),
  resolveLemlist: (...a: any[]) => mockResolve(...a),
  reportLemlistFailure: (...a: any[]) => mockReport(...a),
}));
jest.mock("../lemlistService", () => ({
  ...jest.requireActual("../lemlistService"),
  listActivities: (...a: any[]) => mockListActivities(...a),
  listHooks: (...a: any[]) => mockListHooks(...a),
  deleteHook: (...a: any[]) => mockDeleteHook(...a),
  getLeadPlacements: (...a: any[]) => mockPlacements(...a),
  endLeadInCampaign: (...a: any[]) => mockEnd(...a),
}));

import { getLemlistEventService, pollLemlistEvents, prepareLemlistWebhookCleanup } from "../lemlistRuntime";
import { lemlistWebhookUrlFor } from "../lemlistEventRegistration";

const ok = (userId: string) => ({ ok: true, apiKey: `key-${userId}`, ownerUserId: userId, accountId: `lemlist-${userId}`, accountName: "Lemlist" });

describe("lemlistRuntime", () => {
  beforeEach(() => {
    for (const m of [mockScan, mockResolve, mockReport, mockListActivities, mockListHooks, mockDeleteHook, mockPlacements, mockEnd, mockFindByEmail]) m.mockReset();
    process.env.LEMLIST_INTEGRATION_ENABLED = "true";
    process.env.BACKEND_URL = "https://api.agentweb.pro";
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; delete process.env.BACKEND_URL; });

  it("the poll does nothing while the integration is off", async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect(await pollLemlistEvents()).toBeNull();
    expect(mockScan).not.toHaveBeenCalled();
  });

  it("polls every Lemlist connection on record; one failing does not stop the others, and an unusable key is skipped", async () => {
    mockScan.mockResolvedValue([
      { userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }, { platform: "smartlead", account_id: "smartlead-u1" }] },
      { userId: "u2", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u2" }] },
      { userId: "u3", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u3" }] },
    ]);
    mockResolve.mockImplementation(async (userId: string) => (userId === "u3" ? { ok: false, reason: "key_rejected" } : ok(userId)));
    mockListActivities.mockImplementation(async (apiKey: string) => { if (apiKey === "key-u1") throw Object.assign(new Error("Lemlist GET /activities failed (401)"), { status: 401 }); return []; });
    mockReport.mockResolvedValue("not_an_auth_error");
    const r = await pollLemlistEvents();
    expect(r?.connections).toBe(3);
    expect(r?.results).toHaveLength(1);
    expect(mockListActivities.mock.calls.some(c => c[0] === "key-u2")).toBe(true);
    expect(mockListActivities.mock.calls.some(c => c[0] === "key-u3")).toBe(false);
    const errors = (console.error as jest.Mock).mock.calls.map(c => c.join(" ")).join("\n");
    expect(errors).toContain("lemlist-u1");
    expect(errors).not.toContain("key-u1");
    // the rejected key is probed and flagged by the connection layer
    expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ accountId: "lemlist-u1" }), expect.objectContaining({ status: 401 }));
  });

  it("the stop on reply uses the key of the connection named in the webhook URL", async () => {
    mockResolve.mockResolvedValue(ok("u1"));
    mockPlacements.mockResolvedValue([{ leadId: "lea_other001", campaignId: "cam_other001", campaignName: "x", status: "running" }]);
    mockEnd.mockResolvedValue("ended");
    mockFindByEmail.mockResolvedValue([]);
    const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { kind: "reply", eventKey: "act_r0000001", type: "emailsReplied", email: "a@x.com", campaignId: "cam_source01" });
    expect(mockResolve).toHaveBeenCalledWith("u1", "lemlist-u1");
    expect(mockEnd).toHaveBeenCalledWith("key-u1", "cam_other001", "a@x.com", { maxRetries: 2 });
    expect(out.stoppedElsewhere).toBe(1);
  });

  it("disconnect cleanup removes only this connection's webhooks, and only the owner's own", async () => {
    mockResolve.mockResolvedValue(ok("u1"));
    const mine = lemlistWebhookUrlFor("https://api.agentweb.pro", "s", "lemlist-u1", "emailsReplied");
    mockListHooks.mockResolvedValue([{ id: "hoo_mine0001", targetUrl: mine }, { id: "hoo_zapier01", targetUrl: "https://hooks.zapier.com/x" }]);
    const cleanup = await prepareLemlistWebhookCleanup("u1", "lemlist-u1");
    await cleanup!.run();
    expect(mockDeleteHook.mock.calls.map(c => c[1])).toEqual(["hoo_mine0001"]);
    mockResolve.mockResolvedValue(ok("someone-else"));
    expect(await prepareLemlistWebhookCleanup("u1", "lemlist-u1")).toBeNull();
  });
});
