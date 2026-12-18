const mockScan = jest.fn();
const mockResolve = jest.fn();
const mockReport = jest.fn();
const mockListActivities = jest.fn();
const mockListHooks = jest.fn();
const mockDeleteHook = jest.fn();
const mockPlacements = jest.fn();
const mockPause = jest.fn();
const mockOoo = jest.fn();
const mockFindByEmail = jest.fn();
const mockAddHook = jest.fn();
const mockExists = jest.fn();
const mockReadSettled = jest.fn();
const mockWriteSettled = jest.fn();
jest.mock("../db", () => ({ userDb: { scanWithFilter: (...a: any[]) => mockScan(...a) }, crmDb: { findAllLeadsByEmail: (...a: any[]) => mockFindByEmail(...a) } }));
jest.mock("../crmAccessControl", () => ({ canDestructiveCrmList: jest.fn() }));
jest.mock("../leadListAlertService", () => ({ leadListAlertService: { notifyLeadListOwnerIfConfigured: jest.fn() } }));
jest.mock("../../config/jwt", () => ({ getJwtSecret: () => "s" }));
jest.mock("../lemlistConnection", () => ({
  ...jest.requireActual("../lemlistConnection"),
  resolveLemlist: (...a: any[]) => mockResolve(...a),
  reportLemlistFailure: (...a: any[]) => mockReport(...a),
  lemlistConnectionExists: (...a: any[]) => mockExists(...a),
  readLemlistSettledEvents: (...a: any[]) => mockReadSettled(...a),
  writeLemlistSettledEvents: (...a: any[]) => mockWriteSettled(...a),
}));
jest.mock("../lemlistService", () => ({
  ...jest.requireActual("../lemlistService"),
  listActivities: (...a: any[]) => mockListActivities(...a),
  listHooks: (...a: any[]) => mockListHooks(...a),
  addHook: (...a: any[]) => mockAddHook(...a),
  deleteHook: (...a: any[]) => mockDeleteHook(...a),
  getLeadPlacements: (...a: any[]) => mockPlacements(...a),
  pauseLeadInCampaign: (...a: any[]) => mockPause(...a),
  getOutOfOfficeActivities: (...a: any[]) => mockOoo(...a),
}));

import { DISCONNECT_CLEANUP_WAIT_MS, getLemlistAccountService, getLemlistEventService, getLemlistPushService, POLL_LOOKBACK_MS, pollLemlistEvents, prepareLemlistWebhookCleanup, removeLemlistWebhooksBeforeDisconnect } from "../lemlistRuntime";
import { lemlistWebhookUrlFor } from "../lemlistEventRegistration";
import { cronJobRegistry } from "../../utils/cronJobRegistry";

const ok = (userId: string) => ({ ok: true, apiKey: `key-${userId}`, ownerUserId: userId, accountId: `lemlist-${userId}`, accountName: "Lemlist" });

describe("lemlistRuntime", () => {
  beforeEach(() => {
    for (const m of [mockScan, mockResolve, mockReport, mockListActivities, mockListHooks, mockDeleteHook, mockPlacements, mockPause, mockOoo, mockFindByEmail, mockAddHook, mockExists, mockReadSettled, mockWriteSettled]) m.mockReset();
    mockReadSettled.mockResolvedValue([]);
    mockWriteSettled.mockResolvedValue(undefined);
    // a team whose webhooks are all in place: the poll's self-check finds nothing to do unless a test says otherwise
    mockListHooks.mockResolvedValue([]);
    mockAddHook.mockImplementation(async (_k: string, input: any) => ({ id: "hoo_new00001", targetUrl: input.targetUrl, type: input.type }));
    mockExists.mockResolvedValue(true);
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

  it("logs what finding the connections costs: one line with the users read, how long the scan took and how many Lemlist connections there are (there is no index to ask instead)", async () => {
    const times = [1_000, 1_450];
    jest.spyOn(Date, "now").mockImplementation(() => times.shift() ?? 9_999);
    mockScan.mockResolvedValue([
      { userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }, { platform: "gmail", account_id: "g" }] },
      { userId: "u2", connected_accounts: [{ platform: "smartlead", account_id: "smartlead-u2" }] },
      { userId: "u3" },
    ]);
    mockResolve.mockResolvedValue({ ok: false, reason: "key_rejected", message: "x" });
    jest.spyOn(console, "warn").mockImplementation(() => {});
    await pollLemlistEvents();
    const lines = (console.log as jest.Mock).mock.calls.map(c => c.join(" ")).filter(l => l.includes("connection scan"));
    expect(lines).toEqual(["[LemlistPoll] connection scan: 3 users read in 450 ms, 1 Lemlist connections"]);
    expect(mockScan).toHaveBeenCalledWith("attribute_exists(connected_accounts)", {});
    expect(mockScan).toHaveBeenCalledTimes(1);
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

  describe("the poll puts each connection's webhooks right before it reads", () => {
    const connections = () => mockScan.mockResolvedValue([
      { userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }] },
      { userId: "u2", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u2" }] },
    ]);
    const errorsLogged = () => (console.error as jest.Mock).mock.calls.map(c => c.join(" ")).join("\n");

    it("checks the team's webhooks first for every connection, and registers the missing ones", async () => {
      connections();
      mockResolve.mockImplementation(async (userId: string) => ok(userId));
      mockListActivities.mockResolvedValue([]);
      const order: string[] = [];
      mockListHooks.mockImplementation(async (apiKey: string) => { order.push(`hooks:${apiKey}`); return []; });
      mockListActivities.mockImplementation(async (apiKey: string, q: any) => { order.push(`activities:${apiKey}:${q.type}`); return []; });
      await pollLemlistEvents();
      expect(order.filter(o => o.startsWith("hooks:"))).toEqual(["hooks:key-u1", "hooks:key-u2"]);
      expect(order.indexOf("hooks:key-u1")).toBeLessThan(order.findIndex(o => o.startsWith("activities:key-u1")));
      expect(order.indexOf("hooks:key-u2")).toBeLessThan(order.findIndex(o => o.startsWith("activities:key-u2")));
      const lastU1Read = order.map((o, i) => (o.startsWith("activities:key-u1") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
      expect(order.indexOf("hooks:key-u2")).toBeGreaterThan(lastU1Read); // one connection at a time
      expect(mockAddHook).toHaveBeenCalledTimes(14); // seven event types each
      expect(mockAddHook.mock.calls[0][1].targetUrl).toContain("/api/webhooks/lemlist/lemlist-u1/");
    });

    it("replaces a webhook Lemlist disabled, then polls", async () => {
      mockScan.mockResolvedValue([{ userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }] }]);
      mockResolve.mockResolvedValue(ok("u1"));
      mockListActivities.mockResolvedValue([]);
      const deadUrl = lemlistWebhookUrlFor("https://api.agentweb.pro", "s", "lemlist-u1", "emailsReplied");
      const hooks = (["emailsReplied", "emailsBounced", "emailsUnsubscribed", "entityUnsubscribed", "variableUnsubscribed", "emailsInterested", "emailsNotInterested"]).map((t, i) => ({
        id: `hoo_hook000${i}`, targetUrl: lemlistWebhookUrlFor("https://api.agentweb.pro", "s", "lemlist-u1", t), type: t, ...(t === "emailsReplied" ? { disabled: true, disabledReason: "deliveryError" } : {}),
      }));
      mockListHooks.mockResolvedValue(hooks);
      await pollLemlistEvents();
      expect(mockDeleteHook.mock.calls.map(c => c[1])).toEqual(["hoo_hook0000"]);
      expect(mockAddHook).toHaveBeenCalledTimes(1);
      expect(mockAddHook.mock.calls[0][1]).toMatchObject({ targetUrl: deadUrl, type: "emailsReplied" });
      expect(mockListActivities).toHaveBeenCalled();
      expect((console.log as jest.Mock).mock.calls.map(c => c.join(" ")).join("\n")).toMatch(/webhooks of lemlist-u1 put right: created=1 repaired=1 removed=0/);
    });

    it("a failure of the webhook check is logged without the key, never stops the poll, and never throws out of the cron", async () => {
      connections();
      mockResolve.mockImplementation(async (userId: string) => ok(userId));
      mockListActivities.mockResolvedValue([]);
      mockReport.mockResolvedValue("not_an_auth_error");
      mockListHooks.mockRejectedValueOnce(new Error("Lemlist GET /hooks failed (500) key-u1"));
      const r = await pollLemlistEvents();
      expect(r?.connections).toBe(2);
      expect(r?.results).toHaveLength(2); // both connections were still polled
      expect(mockListActivities.mock.calls.some(c => c[0] === "key-u1")).toBe(true);
      expect(errorsLogged()).toMatch(/could not check the webhooks of lemlist-u1/);
      expect(errorsLogged()).not.toContain("key-u1");
    });

    it("a rejected key during the check is handed to the connection layer to probe and flag", async () => {
      mockScan.mockResolvedValue([{ userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }] }]);
      mockResolve.mockResolvedValue(ok("u1"));
      mockListActivities.mockResolvedValue([]);
      mockReport.mockResolvedValue("key_rejected");
      mockListHooks.mockRejectedValueOnce(Object.assign(new Error("401"), { status: 401, name: "LemlistApiError" }));
      await pollLemlistEvents();
      expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ accountId: "lemlist-u1" }), expect.objectContaining({ status: 401 }));
    });

    it("without a public address it registers nothing and the poll carries on", async () => {
      delete process.env.BACKEND_URL;
      mockScan.mockResolvedValue([{ userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }] }]);
      mockResolve.mockResolvedValue(ok("u1"));
      mockListActivities.mockResolvedValue([]);
      const r = await pollLemlistEvents();
      expect(mockListHooks).not.toHaveBeenCalled();
      expect(mockAddHook).not.toHaveBeenCalled();
      expect(r?.results).toHaveLength(1);
    });
  });

  it("a connection skipped because its key is rejected or unavailable is warned about (its id and why, never a key), once per pass", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    mockScan.mockResolvedValue([
      { userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }] },
      { userId: "u2", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u2" }] },
    ]);
    mockResolve.mockImplementation(async (userId: string) => (userId === "u1" ? { ok: false, reason: "key_rejected", message: "rejected key-u1" } : ok(userId)));
    mockListActivities.mockResolvedValue([]);
    const r = await pollLemlistEvents();
    expect(r?.results).toHaveLength(1);
    const lines = warn.mock.calls.map(c => c.join(" ")).filter(l => l.includes("[LemlistPoll] skipped"));
    expect(lines).toEqual(["[LemlistPoll] skipped connection lemlist-u1: its key cannot be used (key_rejected)"]);
    expect(lines.join("\n")).not.toMatch(/key-u1|rejected key/);
  });

  describe("the poll's lookback window (POLL_LOOKBACK_MS) bounds how long a failed stop is retried", () => {
    const NOW = Date.parse("2026-12-10T12:00:00.000Z");
    let seq = 0; // the event service is one per process and remembers finished replies, so each test reads rows with ids of its own
    let ids = { recent: "", old: "" };
    const row = (id: string, minutesAgo: number) => ({ _id: id, type: "emailsReplied", campaignId: "cam_source01", leadId: "lea_source01", leadEmail: "a@x.com", createdAt: new Date(NOW - minutesAgo * 60_000).toISOString() });

    beforeEach(() => {
      seq++;
      ids = { recent: `act_lbr${String(seq).padStart(5, "0")}`, old: `act_lbo${String(seq).padStart(5, "0")}` };
      jest.spyOn(Date, "now").mockReturnValue(NOW);
      jest.spyOn(console, "warn").mockImplementation(() => {});
      mockScan.mockResolvedValue([{ userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: "lemlist-u1" }] }]);
      mockResolve.mockResolvedValue(ok("u1"));
      mockFindByEmail.mockResolvedValue([]);
      mockOoo.mockResolvedValue([]);
      mockPlacements.mockResolvedValue([{ leadId: "lea_other001", campaignId: "cam_other001", campaignName: "x", status: "running" }]);
      // Lemlist answers only rows newer than minDate, as its API does
      mockListActivities.mockImplementation(async (_key: string, q: { type: string; minDate: string }) => (q.type === "emailsReplied" ? [row(ids.recent, 90), row(ids.old, 150)].filter(r => Date.parse(r.createdAt) >= Date.parse(q.minDate)) : []));
    });

    it("is two hours", () => {
      expect(POLL_LOOKBACK_MS).toBe(2 * 60 * 60 * 1000);
    });

    it("asks every event type for activities since exactly now minus the lookback", async () => {
      await pollLemlistEvents();
      const minDates = new Set(mockListActivities.mock.calls.map(c => c[1].minDate));
      expect([...minDates]).toEqual([new Date(NOW - POLL_LOOKBACK_MS).toISOString()]);
      expect(mockListActivities.mock.calls.length).toBeGreaterThanOrEqual(7);
    });

    it("a reply whose stop failed 90 minutes ago is retried by the poll; one from 150 minutes ago is out of the window and is not", async () => {
      mockPause.mockRejectedValue(Object.assign(new Error("Lemlist POST /leads/pause/lea_other001 failed (500)"), { status: 500 }));
      mockReport.mockResolvedValue("not_an_auth_error");
      const r = await pollLemlistEvents();
      expect(mockPause).toHaveBeenCalledTimes(1); // the 90-minute row only
      expect(r?.results[0]).toMatchObject({ read: 1, failed: 1 });
      // the 150-minute row was never read, so nothing was asked about it
      expect(mockPlacements).toHaveBeenCalledTimes(1);
      mockPause.mockResolvedValue("paused");
      await pollLemlistEvents(); // the next pass finishes the 90-minute one and remembers it
      expect(mockPause).toHaveBeenCalledTimes(2);
      await pollLemlistEvents();
      expect(mockPause).toHaveBeenCalledTimes(2);
    });
  });

  describe("the kill switch is wired to the real flags (it can never be a constant)", () => {
    afterEach(() => { delete process.env.LEMLIST_PUSH_ENABLED; });

    it("a push cannot start unless BOTH LEMLIST_INTEGRATION_ENABLED and LEMLIST_PUSH_ENABLED are exactly 'true': it is off by default, off with only one of them, off for 'TRUE' or '1'", async () => {
      const refused = async () => (await getLemlistPushService().start("u1", { token: "x", acknowledgements: { lawfulBasis: true } })) as { ok: boolean; code?: string };
      delete process.env.LEMLIST_PUSH_ENABLED;
      expect(await refused()).toMatchObject({ ok: false, code: "push_disabled" }); // integration on (beforeEach), push switch unset
      for (const v of ["false", "TRUE", "1", "yes", ""]) { process.env.LEMLIST_PUSH_ENABLED = v; expect(await refused()).toMatchObject({ ok: false, code: "push_disabled" }); }
      process.env.LEMLIST_PUSH_ENABLED = "true";
      delete process.env.LEMLIST_INTEGRATION_ENABLED;
      expect(await refused()).toMatchObject({ ok: false, code: "push_disabled" }); // the push switch alone is not enough
      process.env.LEMLIST_INTEGRATION_ENABLED = "true";
      expect(await refused()).toMatchObject({ ok: false, code: "invalid_token" }); // both on: it gets past the switch and fails on the token
    });

    it("the switch is read on every call: turning it off between two starts stops the second", async () => {
      process.env.LEMLIST_PUSH_ENABLED = "true";
      expect(await getLemlistPushService().start("u1", { token: "x" })).toMatchObject({ code: "invalid_token" });
      delete process.env.LEMLIST_PUSH_ENABLED;
      expect(await getLemlistPushService().start("u1", { token: "x" })).toMatchObject({ code: "push_disabled" });
    });

    it("a change that loosens reply handling needs the same switch, and a protective one does not", async () => {
      const account = getLemlistAccountService();
      expect(await account.updateReplySettings("u1", "cam_abcd1234", { campaignProgress: "continue" })).toMatchObject({ ok: false, status: 503, code: "push_disabled" });
      expect(await account.updateReplySettings("u1", "cam_abcd1234", { disableOutOfOffice: true })).toMatchObject({ ok: false, code: "push_disabled" });
      mockResolve.mockResolvedValue({ ok: false, reason: "not_connected", message: "none" });
      expect(await account.updateReplySettings("u1", "cam_abcd1234", { campaignProgress: "stop" })).toMatchObject({ ok: false, code: "not_connected" }); // got past the switch
      process.env.LEMLIST_PUSH_ENABLED = "true";
      expect(await account.updateReplySettings("u1", "cam_abcd1234", { campaignProgress: "continue" })).toMatchObject({ ok: false, code: "not_connected" }); // and the loosening one too, with the switch on
    });
  });

  it("an event for a connection that was removed is ignored: no key is read and Lemlist is not called", async () => {
    mockExists.mockResolvedValue(false);
    const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { kind: "reply", eventKey: "act_r0000009", type: "emailsReplied", email: "a@x.com", campaignId: "cam_source01" });
    expect(out).toMatchObject({ ignored: "unknown_connection", matched: 0 });
    expect(mockExists).toHaveBeenCalledWith("u1", "lemlist-u1");
    expect(mockPlacements).not.toHaveBeenCalled();
    expect(mockFindByEmail).not.toHaveBeenCalled();
    expect(await getLemlistEventService().handle({ accountId: "not-a-connection-id" }, { kind: "reply", eventKey: "act_r0000010", type: "emailsReplied", email: "a@x.com", campaignId: "cam_source01" })).toMatchObject({ ignored: "unknown_connection" });
  });

  describe("the stop on reply, wired to the connection named in the webhook URL", () => {
    const replyEvent = { kind: "reply" as const, eventKey: "act_r0000001", type: "emailsReplied", email: "a@x.com", campaignId: "cam_source01", leadId: "lea_source01", occurredAt: "2026-12-09T11:00:00.000Z" };
    const warns = () => (console.warn as jest.Mock).mock.calls.map(c => c.join(" ")).join("\n");
    const errorsOut = () => (console.error as jest.Mock).mock.calls.map(c => c.join(" ")).join("\n");

    beforeEach(() => {
      jest.spyOn(console, "warn").mockImplementation(() => {});
      mockResolve.mockResolvedValue(ok("u1"));
      mockOoo.mockResolvedValue([]);
      mockFindByEmail.mockResolvedValue([]);
      mockPlacements.mockResolvedValue([{ leadId: "lea_other001", campaignId: "cam_other001", campaignName: "x", status: "running" }]);
      mockPause.mockResolvedValue("paused");
    });

    it("C1: a completed stop is written to the owner's connection record (the real event service, wired to the connection layer), in the background", async () => {
      const service = getLemlistEventService();
      await service.handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_settle0001", replyText: "yes please" });
      await service.flushSettled();
      expect(mockWriteSettled).toHaveBeenCalledTimes(1);
      const [owner, accountId, entries, nowMs] = mockWriteSettled.mock.calls[0];
      expect([owner, accountId, entries.map((e: any) => [e.k, e.o]), typeof nowMs]).toEqual(["u1", "lemlist-u1", [["act_settle0001", "done"]], "number"]);
    });

    it("C1: a reply the record names as ignored is skipped on this instance although its memory is empty: no key, no Lemlist call, nothing recorded", async () => {
      mockReadSettled.mockResolvedValue([{ k: "act_settle0002", o: "ignored", t: Date.now() - 1000 }]);
      const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_settle0002" });
      expect(out).toMatchObject({ ignored: "previously_ignored" });
      expect(mockReadSettled).toHaveBeenCalledWith("u1", "lemlist-u1");
      for (const m of [mockResolve, mockOoo, mockPlacements, mockPause, mockFindByEmail]) expect(m).not.toHaveBeenCalled();
    });

    it("C1: a reply the record names as done is not stopped again (the customer may have resumed the lead)", async () => {
      mockReadSettled.mockResolvedValue([{ k: "act_settle0003", o: "done", t: Date.now() - 1000 }]);
      await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_settle0003" });
      expect(mockPlacements).not.toHaveBeenCalled();
      expect(mockPause).not.toHaveBeenCalled();
    });

    it("C1: a failing record write is only a warning, and a failing read is handled as a new reply", async () => {
      mockWriteSettled.mockRejectedValue(new Error("Connected account changed while updating its config; retry"));
      mockReadSettled.mockRejectedValue(new Error("dynamo down"));
      const service = getLemlistEventService();
      const out = await service.handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_settle0004", replyText: "yes" });
      await service.flushSettled();
      expect(out).toMatchObject({ stoppedElsewhere: 1, stopFailures: 0 });
      expect(warns()).toContain("could not store 1 settled reply");
      expect(warns()).toContain("could not be read, handling it as new");
      expect(errorsOut()).not.toContain("act_settle0004");
    });

    it("uses that connection's key: one out-of-office check, then a pause of the other placement by its lead id", async () => {
      const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000001" });
      expect(mockResolve).toHaveBeenCalledWith("u1", "lemlist-u1");
      expect(mockOoo).toHaveBeenCalledTimes(1);
      expect(mockOoo).toHaveBeenCalledWith("key-u1", { leadId: "lea_source01", minDate: "2026-12-09T10:55:00.000Z", maxDate: "2026-12-09T11:05:00.000Z" }, { maxRetries: 1 });
      expect(mockPause).toHaveBeenCalledWith("key-u1", "lea_other001", "cam_other001", { maxRetries: 2 });
      expect(out.stoppedElsewhere).toBe(1);
    });

    it("an out-of-office in Lemlist's own log means nothing is paused", async () => {
      mockOoo.mockResolvedValue([{ _id: "act_ooo00001", type: "outOfOffice", createdAt: "2026-12-09T11:01:00.000Z" }]);
      const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000002" });
      expect(out.ignored).toBe("lemlist_out_of_office");
      expect(mockPlacements).not.toHaveBeenCalled();
      expect(mockPause).not.toHaveBeenCalled();
    });

    it("a failed out-of-office check warns (without the key) and the pause still happens", async () => {
      mockOoo.mockRejectedValue(new Error("Lemlist GET /activities failed (500)"));
      mockReport.mockResolvedValue("not_an_auth_error");
      const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000003" });
      expect(mockPause).toHaveBeenCalledTimes(1);
      expect(out.stoppedElsewhere).toBe(1);
      expect(warns()).toMatch(/could not check Lemlist for an out-of-office/);
      expect(warns()).not.toContain("key-u1");
    });

    it("a refused pause is an error-level failure and a rejected key is handed to the connection layer to probe and flag", async () => {
      mockPause.mockRejectedValue(Object.assign(new Error("Lemlist POST /leads/pause/lea_other001 failed (401)"), { status: 401 }));
      mockReport.mockResolvedValue("key_rejected");
      const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000004" });
      expect(out.stopFailures).toBe(1);
      expect(errorsOut()).toMatch(/stop-on-reply FAILED in campaign cam_other001/);
      expect(errorsOut()).not.toContain("key-u1");
      expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ accountId: "lemlist-u1" }), expect.objectContaining({ status: 401 }));
    });

    it("a connection whose key cannot be used is reported as keyUnavailable and nothing is asked of Lemlist", async () => {
      mockResolve.mockResolvedValue({ ok: false, reason: "key_rejected", message: "rejected" });
      const out = await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000005" });
      expect(out.keyUnavailable).toBe(true);
      expect(mockOoo).not.toHaveBeenCalled();
      expect(mockPlacements).not.toHaveBeenCalled();
      expect(errorsOut()).toMatch(/key is unavailable \(key_rejected\)/);
    });

    it("the service is one per process, so a finished reply is not stopped again on a replay", async () => {
      await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000006" });
      await getLemlistEventService().handle({ accountId: "lemlist-u1" }, { ...replyEvent, eventKey: "act_rt000006", polled: true });
      expect(mockPause).toHaveBeenCalledTimes(1);
      expect(mockOoo).toHaveBeenCalledTimes(1);
    });
  });

  describe("removing a connection waits for the webhooks to come off (at most 10 seconds in all) before the stored record goes", () => {
    const mine = () => lemlistWebhookUrlFor("https://api.agentweb.pro", "s", "lemlist-u1", "emailsReplied");

    it("is ten seconds", () => {
      expect(DISCONNECT_CLEANUP_WAIT_MS).toBe(10_000);
    });

    it("one clock for everything: the time spent reading (and probing) the key counts against the ten seconds", async () => {
      jest.useFakeTimers();
      try {
        jest.spyOn(console, "warn").mockImplementation(() => {});
        mockResolve.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(ok("u1")), 7000)));
        mockListHooks.mockReturnValue(new Promise(() => undefined)); // never answers
        let outcome: string | undefined;
        void removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1").then(o => { outcome = o; });
        await jest.advanceTimersByTimeAsync(9_999);
        expect(outcome).toBeUndefined();
        await jest.advanceTimersByTimeAsync(1);
        expect(outcome).toBe("timeout");
      } finally {
        jest.useRealTimers();
      }
    });

    it("a key probe that hangs does not hold the disconnect either, and the webhooks still come off once it answers", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      let answer!: () => void;
      mockResolve.mockReturnValue(new Promise(resolve => { answer = () => resolve(ok("u1")); }));
      mockListHooks.mockResolvedValue([{ id: "hoo_mine0001", targetUrl: mine() }]);
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1", 30)).toBe("timeout");
      expect(warn.mock.calls.map(c => c.join(" ")).join("\n")).toContain("did not finish");
      expect(mockListHooks).not.toHaveBeenCalled();
      answer();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockDeleteHook.mock.calls.map(c => c[1])).toEqual(["hoo_mine0001"]);
    });

    it("cleanup done: our webhooks are deleted by the time it returns, with the key read BEFORE anything is deleted; the customer's own are untouched", async () => {
      const order: string[] = [];
      mockResolve.mockImplementation(async () => { order.push("key-read"); return ok("u1"); });
      mockListHooks.mockResolvedValue([{ id: "hoo_mine0001", targetUrl: mine() }, { id: "hoo_zapier01", targetUrl: "https://hooks.zapier.com/x" }]);
      mockDeleteHook.mockImplementation(async () => { order.push("hook-deleted"); });
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1")).toBe("done");
      expect(order).toEqual(["key-read", "hook-deleted"]);
      expect(mockDeleteHook.mock.calls.map(c => c[1])).toEqual(["hoo_mine0001"]);
      expect(mockListHooks.mock.calls[0][0]).toBe("key-u1");
    });

    it("cleanup timed out: returns 'timeout' after the wait, names the connection in a warning (no key), and the cleanup carries on in the background", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      mockResolve.mockResolvedValue(ok("u1"));
      let release!: () => void;
      mockListHooks.mockReturnValue(new Promise(resolve => { release = () => resolve([{ id: "hoo_mine0001", targetUrl: mine() }]); }));
      const t0 = Date.now();
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1", 60)).toBe("timeout");
      expect(Date.now() - t0).toBeLessThan(1000);
      const lines = warn.mock.calls.map(c => c.join(" ")).filter(l => l.includes("did not finish"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("lemlist-u1");
      expect(lines[0]).not.toContain("key-u1");
      expect(mockDeleteHook).not.toHaveBeenCalled();
      release(); // the slow Lemlist call finally answers: the work finishes without anyone waiting for it
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockDeleteHook.mock.calls.map(c => c[1])).toEqual(["hoo_mine0001"]);
    });

    it("the wait's timer does not outlive the call (nothing left pending after a fast cleanup), and a cleanup that outlasts the wait is handed to the shutdown registry", async () => {
      jest.useFakeTimers();
      try {
        mockResolve.mockResolvedValue(ok("u1"));
        mockListHooks.mockResolvedValue([]);
        expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1")).toBe("done");
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
      const track = jest.spyOn(cronJobRegistry, "track");
      jest.spyOn(console, "warn").mockImplementation(() => {});
      mockListHooks.mockReturnValue(new Promise(() => undefined)); // never answers
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1", 20)).toBe("timeout");
      expect(track).toHaveBeenCalledWith("LemlistWebhookCleanup", expect.any(Promise));
      track.mockClear();
      mockListHooks.mockResolvedValue([]);
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1", 20)).toBe("done");
      expect(track).not.toHaveBeenCalled();
    });

    it("skipped when there is nothing to remove: no usable key, no public address, or a connection that is not the caller's", async () => {
      mockResolve.mockResolvedValue({ ok: false, reason: "key_rejected", message: "x" });
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1")).toBe("skipped");
      mockResolve.mockResolvedValue(ok("someone-else"));
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1")).toBe("skipped");
      mockResolve.mockResolvedValue(ok("u1"));
      delete process.env.BACKEND_URL;
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1")).toBe("skipped");
      expect(mockListHooks).not.toHaveBeenCalled();
    });

    it("never throws: a Lemlist failure while removing is a warning and the answer is still 'done' (the record is removed by the caller regardless)", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      mockResolve.mockResolvedValue(ok("u1"));
      mockListHooks.mockRejectedValue(new Error("Lemlist GET /hooks failed (500) key-u1"));
      expect(await removeLemlistWebhooksBeforeDisconnect("u1", "lemlist-u1")).toBe("done");
      const lines = warn.mock.calls.map(c => c.join(" ")).join("\n");
      expect(lines).toContain("could not remove webhooks for lemlist-u1");
      expect(lines).not.toContain("key-u1");
    });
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
