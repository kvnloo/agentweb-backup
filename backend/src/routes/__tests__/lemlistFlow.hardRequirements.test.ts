/**
 * The two hard requirements, end to end at the HTTP boundary: a real webhook body goes through the REAL route, parser, event service, reply-stop and
 * lemlistService; only axios (the network), the CRM tables and the key lookup are faked. The assertions are on what reaches Lemlist (the exact
 * requests) and on what is written to the CRM.
 *
 *   1. A sequence must stop when a lead REALLY replies: the lead is paused in the customer's other campaigns.
 *   2. An out-of-office or other automatic reply must NOT count: no pause, no CRM engagement, no alert, whichever way it reaches us (the webhook, or
 *      the hourly poll that reads the same activity back from GET /activities, which carries no subject and no text).
 */
import request from "supertest";
import express from "express";
import axios from "axios";

const mockFind = jest.fn();
const mockAddEngagement = jest.fn();
const mockNotify = jest.fn();
const mockResolve = jest.fn();
const mockExists = jest.fn();
const mockScan = jest.fn();
jest.mock("axios");
jest.mock("../../services/db", () => ({
  userDb: { scanWithFilter: (...a: any[]) => mockScan(...a) },
  crmDb: {
    findAllLeadsByEmail: (...a: any[]) => mockFind(...a),
    getLeadListById: jest.fn(async (listId: string) => ({ listId, name: "List" })),
    getLeadById: jest.fn(async () => null),
    addLeadEngagement: (...a: any[]) => mockAddEngagement(...a),
    updateLead: jest.fn(),
  },
}));
jest.mock("../../services/crmAccessControl", () => ({ canDestructiveCrmList: jest.fn() }));
jest.mock("../../services/leadListAlertService", () => ({ leadListAlertService: { notifyLeadListOwnerIfConfigured: (...a: any[]) => mockNotify(...a) } }));
jest.mock("../../config/jwt", () => ({ getJwtSecret: () => "e2e-secret" }));
jest.mock("../../services/lemlistConnection", () => ({
  ...jest.requireActual("../../services/lemlistConnection"),
  resolveLemlist: (...a: any[]) => mockResolve(...a),
  lemlistConnectionExists: (...a: any[]) => mockExists(...a),
  reportLemlistFailure: jest.fn(async () => "not_an_auth_error"),
}));

import router, { lemlistWebhookPreParse } from "../lemlistWebhook";
import { pollLemlistEvents } from "../../services/lemlistRuntime";
import { signLemlistWebhookToken } from "../../services/lemlistWebhookToken";
import { buildLemlistMarker, lemlistMarkerKey } from "../../services/lemlistMarkers";
import { __configureLemlistClient } from "../../services/lemlistService";

const mockedAxios = axios as jest.Mocked<typeof axios>;
const app = express();
app.use("/api/webhooks/lemlist", ...lemlistWebhookPreParse);
app.use("/api/webhooks/lemlist", router);

const ACC = "lemlist-u1";
const SRC = "cam_src00001";
const url = (type = "emailsReplied") => `/api/webhooks/lemlist/${ACC}/${type}/${signLemlistWebhookToken("e2e-secret", ACC, type)}`;
const send = (type: string, body: unknown) => request(app).post(url(type)).set("content-type", "application/json").send(JSON.stringify(body));

type Call = { method: string; url: string; params: any; data: any };
let calls: Call[];
let activityRows: Record<string, unknown[]>;
let inbox: { status: number; body?: unknown };
let oooRows: unknown[];
let placements: unknown[];
let crmLead: { listId: string; leadId: string; email: string; engagements: any[]; updatedAt: string; system: Record<string, unknown> };
const writes = () => calls.filter(c => c.method !== "GET");
const pauses = () => calls.filter(c => c.url.includes("/leads/pause/"));

const now = Date.now();
const base = { _id: "act_e2ereply1", type: "emailsReplied", campaignId: SRC, campaignName: "Src", leadId: "lea_src00001", contactId: "ctc_src00001", leadEmail: "ann@x.com", createdAt: new Date(now - 60_000).toISOString() };

beforeEach(() => {
  process.env.LEMLIST_INTEGRATION_ENABLED = "true";
  process.env.LEMLIST_WEBHOOK_SECRET = "e2e-secret";
  delete process.env.BACKEND_URL; // no public address: the poll's webhook self-check does nothing
  __configureLemlistClient({ sleep: async () => undefined, now: () => 0, random: () => 0.5 });
  calls = [];
  activityRows = {};
  oooRows = [];
  inbox = { status: 500 };
  placements = [
    { _id: "lea_src00001", status: "running", campaign: { id: SRC, name: "Src" } },
    { _id: "lea_oth00001", status: "running", campaign: { id: "cam_oth00001", name: "Other" } },
    { _id: "lea_oth00002", status: "done", campaign: { id: "cam_oth00002", name: "Done one" } },
  ];
  // the CRM holds one contact pushed through this connection (a validly signed marker): any engagement written to it is a counted reply
  crmLead = { listId: "l1", leadId: "d1", email: "ann@x.com", engagements: [], updatedAt: "t0", system: { [lemlistMarkerKey(SRC)]: buildLemlistMarker({ campaignId: SRC, accountId: ACC, email: "ann@x.com" }) } };
  mockFind.mockReset().mockImplementation(async () => [{ ...crmLead, engagements: [...crmLead.engagements] }]);
  mockAddEngagement.mockReset().mockImplementation(async (_l: string, _id: string, engagement: any) => { crmLead.engagements.push(engagement); crmLead.updatedAt = `t${crmLead.engagements.length}`; });
  mockNotify.mockReset().mockResolvedValue(undefined);
  mockExists.mockReset().mockResolvedValue(true);
  mockResolve.mockReset().mockResolvedValue({ ok: true, apiKey: "key-u1", ownerUserId: "u1", accountId: ACC, accountName: "Lemlist" });
  mockScan.mockReset().mockResolvedValue([{ userId: "u1", connected_accounts: [{ platform: "lemlist", account_id: ACC }] }]);
  mockedAxios.request.mockReset().mockImplementation(async (cfg: any) => {
    calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data });
    const fail = (status: number) => { throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { error: "x" }, headers: {} } }); };
    if (cfg.method === "GET" && cfg.url.endsWith("/activities")) return { data: cfg.params?.type === "outOfOffice" ? oooRows : activityRows[cfg.params?.type] ?? [] } as any;
    if (cfg.method === "GET" && cfg.url.includes("/inbox/")) { if (inbox.status !== 200) fail(inbox.status); return { data: inbox.body } as any; }
    if (cfg.method === "GET" && cfg.url.includes("/leads/")) return { data: placements } as any;
    if (cfg.method === "POST" && cfg.url.includes("/leads/pause/")) return { data: {} } as any;
    throw new Error(`unexpected request ${cfg.method} ${cfg.url}`);
  });
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; delete process.env.LEMLIST_WEBHOOK_SECRET; });

describe("requirement 1: a real reply stops the lead in the customer's other campaigns, with exactly one reversible request", () => {
  let seq = 0;
  const reply = (extra: Record<string, unknown> = {}) => ({ ...base, _id: `act_hr1real${String(++seq).padStart(3, "0")}`, ...extra });

  it("with text: pauses the lead in the OTHER running campaign only, with the exact request, and answers 200", async () => {
    const res = await send("emailsReplied", reply({ subject: "Re: hello", text: "Yes, interested, call me Tuesday." }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const w = writes();
    expect(w).toHaveLength(1); // one write: not the source campaign, not the finished one, nothing deleted, no end, no unsubscribe
    expect(w[0]).toMatchObject({ method: "POST", url: "https://api.lemlist.com/api/leads/pause/lea_oth00001", params: { campaignId: "cam_oth00001" } });
    expect(w[0].data).toBeUndefined();
    const placementsAsk = calls.find(c => c.method === "GET" && c.url.includes("/leads/ann%40x.com"))!;
    expect(placementsAsk.params).toEqual({ version: "v2" });
    const ooo = calls.find(c => c.url.endsWith("/activities"))!;
    expect(ooo.params).toMatchObject({ version: "v2", type: "outOfOffice", leadId: "lea_src00001" });
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
  });

  it("with NO text and a plain 'Re:' subject (what the poll sees too): still paused", async () => {
    const res = await send("emailsReplied", reply({ subject: "Re: Quick question for you" }));
    expect(res.status).toBe(200);
    expect(writes().map(c => c.url)).toEqual(["https://api.lemlist.com/api/leads/pause/lea_oth00001"]);
  });

  it("with neither subject nor text: paused", async () => {
    const res = await send("emailsReplied", reply());
    expect(res.status).toBe(200);
    expect(pauses()).toHaveLength(1);
  });

  it("delivered again (a retry, or the poll): no second pause", async () => {
    const body = reply({ text: "yes" });
    await send("emailsReplied", body);
    await send("emailsReplied", body);
    expect(writes()).toHaveLength(1);
  });

  it("a pause Lemlist refuses is a 500 (so Lemlist retries) and the retry pauses again, exactly once more", async () => {
    let fail = true;
    mockedAxios.request.mockImplementation(async (cfg: any) => {
      calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data });
      if (cfg.method === "GET" && cfg.url.endsWith("/activities")) return { data: [] } as any;
      if (cfg.method === "GET") return { data: placements } as any;
      if (fail) throw Object.assign(new Error("Request failed with status code 402"), { response: { status: 402, data: { error: "upgrade" }, headers: {} } });
      return { data: {} } as any;
    });
    const body = reply({ text: "yes" });
    const first = await send("emailsReplied", body);
    expect(first.status).toBe(500);
    fail = false;
    const second = await send("emailsReplied", body);
    expect(second.status).toBe(200);
    expect(pauses()).toHaveLength(2);
    await send("emailsReplied", body);
    expect(pauses()).toHaveLength(2);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1); // the CRM side was recorded once across all three deliveries
  });

  it("when the out-of-office lookup itself fails the stop still goes ahead (a pause is reversible)", async () => {
    mockedAxios.request.mockImplementation(async (cfg: any) => {
      calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data });
      if (cfg.method === "GET" && cfg.url.endsWith("/activities")) throw Object.assign(new Error("boom"), { response: { status: 500, data: {}, headers: {} } });
      if (cfg.method === "GET") return { data: placements } as any;
      return { data: {} } as any;
    });
    const res = await send("emailsReplied", reply({ subject: "Re: hi", text: "yes" }));
    expect(res.status).toBe(200);
    expect(writes().map(c => c.url)).toEqual(["https://api.lemlist.com/api/leads/pause/lea_oth00001"]);
  });

  it("a lead in no other live campaign: nothing is written to Lemlist, and the reply is still recorded", async () => {
    placements = [{ _id: "lea_src00001", status: "running", campaign: { id: SRC, name: "Src" } }, { _id: "lea_oth00002", status: "done", campaign: { id: "cam_oth00002", name: "Done" } }];
    const res = await send("emailsReplied", reply({ text: "yes" }));
    expect(res.status).toBe(200);
    expect(writes()).toEqual([]);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
  });
});

describe("requirement 2: every out-of-office shape leaves ZERO Lemlist write requests", () => {
  let seq = 0;
  const ooo = (extra: Record<string, unknown>) => ({ ...base, _id: `act_hr2ooo${String(++seq).padStart(3, "0")}`, ...extra });

  it.each([
    ["Outlook subject label", { subject: "Automatic reply: Quick question", text: "I am out of the office until Monday." }],
    ["Gmail subject label", { subject: "Out of office: Hello", text: "I'm out of office from Dec 18 until Jan 2." }],
    ["body notice under a plain subject", { subject: "Re: hello", text: "Thanks for reaching out. I am currently out of the office and will return on January 5." }],
    ["German label", { subject: "Automatische Antwort: Anfrage", text: "" }],
    ["html body that opens with the label", { subject: "Re: hello", html: "<div>Automatic reply: <b>back Monday</b></div>" }],
    ["a label in the subject and no text at all", { subject: "Auto-Reply: your inquiry" }],
  ])("%s: no request of any kind reaches Lemlist, nothing is written to the CRM, no alert", async (_name, extra) => {
    const res = await send("emailsReplied", ooo(extra));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "out_of_office" });
    expect(calls).toEqual([]);
    expect(mockFind).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("an activity of type outOfOffice that arrives on the replies URL is ignored with no request", async () => {
    const res = await send("emailsReplied", ooo({ type: "outOfOffice" }));
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("a reply the words do not recognise but Lemlist's own log shows as an out-of-office: only GETs, no pause, no CRM write, 200", async () => {
    oooRows = [{ _id: "act_ooo00009", type: "outOfOffice", createdAt: base.createdAt }];
    const res = await send("emailsReplied", ooo({ subject: "Re: Quick question", text: "Thanks." }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "lemlist_out_of_office" });
    expect(writes()).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.method === "GET")).toBe(true);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it("a polled reply verified as an auto-reply through the contact's thread: only GETs, nothing written", async () => {
    inbox = { status: 200, body: { data: [{ type: "emailsReplied", subject: "Automatic reply: x", message: "<p>away</p>", createdAt: base.createdAt }] } };
    activityRows.emailsReplied = [{ _id: "act_hr2poll001", type: "emailsReplied", campaignId: SRC, leadId: "lea_src00001", contactId: "ctc_src00001", leadEmail: "ann@x.com", createdAt: base.createdAt }];
    await pollLemlistEvents();
    expect(writes()).toEqual([]);
    expect(calls.some(c => c.url.includes("/inbox/"))).toBe(true);
    expect(mockAddEngagement).not.toHaveBeenCalled();
  });
});

describe("webhook, then the hourly poll reads the same activity back (requirement 2)", () => {
  it("a reply the webhook ignored as an auto-reply is NOT counted when the poll delivers the same activity (no subject, no text) later", async () => {
    const id = "act_f1ooo0001";
    const hook = await send("emailsReplied", { ...base, _id: id, subject: "Automatic reply: Quick question", text: "I am out of the office until Monday." });
    expect(hook.status).toBe(200);
    expect(hook.body).toEqual({ ok: true, ignored: "out_of_office" });
    activityRows.emailsReplied = [{ _id: id, type: "emailsReplied", campaignId: SRC, leadId: "lea_src00001", contactId: "ctc_src00001", leadEmail: "ann@x.com", createdAt: base.createdAt }];
    await pollLemlistEvents();
    expect(mockAddEngagement).not.toHaveBeenCalled(); // no CRM engagement
    expect(mockNotify).not.toHaveBeenCalled(); // no owner alert
    expect(writes()).toEqual([]); // no pause anywhere
  });
});

describe("a reply read back by the poll is verified against the contact's thread before it is counted (requirement 2)", () => {
  const polledRow = (id: string, over: Record<string, unknown> = {}) => ({ _id: id, type: "emailsReplied", campaignId: SRC, leadId: "lea_src00001", contactId: "ctc_src00001", leadEmail: "ann@x.com", createdAt: base.createdAt, ...over });
  const inboxCalls = () => calls.filter(c => c.url.includes("/inbox/"));

  it("the webhook ignored it by the cross-check (Lemlist's own out-of-office log), and the poll does not count it later either", async () => {
    oooRows = [{ _id: "act_ooo00001", type: "outOfOffice", createdAt: base.createdAt }];
    const hook = await send("emailsReplied", { ...base, _id: "act_f1cross001", subject: "Re: Quick question", text: "Thanks." });
    expect(hook.body).toEqual({ ok: true, ignored: "lemlist_out_of_office" });
    oooRows = []; // the activity log no longer shows it (or the poll's lookup fails): only the memory of the first decision stands
    activityRows.emailsReplied = [polledRow("act_f1cross001")];
    await pollLemlistEvents();
    expect(mockAddEngagement).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("a polled reply whose thread message is an auto-reply is ignored: no pause, no CRM engagement, no alert", async () => {
    inbox = { status: 200, body: { data: [
      { type: "emailsSent", subject: "Quick question", message: "<p>Hello</p>", createdAt: new Date(now - 3_600_000).toISOString() },
      { type: "emailsReplied", subject: "Automatic reply: Quick question", message: "<div>I am out of the office until Monday.</div>", createdAt: new Date(now - 59_000).toISOString() },
    ] } };
    activityRows.emailsReplied = [polledRow("act_f1inbox001")];
    await pollLemlistEvents();
    expect(inboxCalls().map(c => c.url)).toEqual(["https://api.lemlist.com/api/inbox/ctc_src00001"]);
    expect(mockAddEngagement).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    // the next hourly pass reads the same activity again: remembered, the thread is not read a second time
    await pollLemlistEvents();
    expect(inboxCalls()).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it("an auto-reply read from a thread message that carries the text in `body` (the schema's name) is ignored too", async () => {
    inbox = { status: 200, body: { data: [{ type: "emailsReplied", subject: "Re: Quick question", body: "This is an automatic reply. I am traveling.", sentAt: new Date(now - 60_000).toISOString() }] } };
    activityRows.emailsReplied = [polledRow("act_f1inbox002")];
    await pollLemlistEvents();
    expect(writes()).toEqual([]);
    expect(mockAddEngagement).not.toHaveBeenCalled();
  });

  it("a polled reply whose thread message is a person's is counted: the lead is paused in the other campaign and the CRM is written once", async () => {
    inbox = { status: 200, body: { data: [{ type: "emailsReplied", subject: "Re: Quick question", message: "<p>Yes, interested, call me Tuesday.</p>", createdAt: new Date(now - 58_000).toISOString() }] } };
    activityRows.emailsReplied = [polledRow("act_f1inbox003")];
    await pollLemlistEvents();
    expect(pauses().map(c => c.url)).toEqual(["https://api.lemlist.com/api/leads/pause/lea_oth00001"]);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
    await pollLemlistEvents();
    expect(pauses()).toHaveLength(1);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
  });

  let seq = 0;
  it.each([
    ["the thread cannot be read (HTTP 500)", { status: 500 }],
    ["the plan does not include the inbox (HTTP 402)", { status: 402 }],
    ["the answer is not a list of messages", { status: 200, body: { unexpected: true } }],
    ["the thread holds no reply message", { status: 200, body: { data: [{ type: "emailsSent", subject: "Quick question", createdAt: base.createdAt }] } }],
    ["the thread's reply is hours away from the activity", { status: 200, body: { data: [{ type: "emailsReplied", subject: "Automatic reply: x", createdAt: new Date(now - 6 * 3_600_000).toISOString() }] } }],
  ])("%s: the reply is COUNTED (Lemlist itself classified it as a reply) and the lead is paused", async (_name, answer) => {
    inbox = answer as typeof inbox;
    activityRows.emailsReplied = [polledRow(`act_f1fallbk${String(++seq).padStart(2, "0")}`)];
    await pollLemlistEvents();
    expect(pauses().map(c => c.url)).toEqual(["https://api.lemlist.com/api/leads/pause/lea_oth00001"]);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
  });

  it("without a contact id nothing can be verified: the reply is counted (and the activity cross-check still runs)", async () => {
    activityRows.emailsReplied = [polledRow("act_f1nocontact", { contactId: undefined })];
    await pollLemlistEvents();
    expect(inboxCalls()).toEqual([]);
    expect(calls.some(c => c.url.endsWith("/activities") && c.params?.type === "outOfOffice")).toBe(true);
    expect(pauses()).toHaveLength(1);
  });

  it("a polled reply still goes through the activity cross-check after a usable thread read: an out-of-office in Lemlist's log ignores it", async () => {
    inbox = { status: 200, body: { data: [{ type: "emailsReplied", subject: "Re: Quick question", message: "Thanks.", createdAt: new Date(now - 60_000).toISOString() }] } };
    oooRows = [{ _id: "act_ooo00002", type: "outOfOffice", createdAt: base.createdAt }];
    activityRows.emailsReplied = [polledRow("act_f1both0001")];
    await pollLemlistEvents();
    expect(writes()).toEqual([]);
    expect(mockAddEngagement).not.toHaveBeenCalled();
  });

  it("a REAL reply that the webhook counted is not paused a second time when the poll reads it back", async () => {
    const id = "act_f1real0001";
    const hook = await send("emailsReplied", { ...base, _id: id, subject: "Re: Quick question", text: "Yes, interested." });
    expect(hook.status).toBe(200);
    activityRows.emailsReplied = [polledRow(id)];
    await pollLemlistEvents();
    expect(pauses()).toHaveLength(1);
    expect(inboxCalls()).toEqual([]);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
  });
});

describe("the cross-check against Lemlist's own out-of-office log only matches one dated next to the reply (requirement 1 must not lose a real reply)", () => {
  const oooAt = (offsetMs: number) => ({ _id: "act_ooo00009", type: "outOfOffice", createdAt: new Date(Date.parse(base.createdAt) + offsetMs).toISOString() });
  let n = 0;
  const reply = () => ({ ...base, _id: `act_f2win${String(++n).padStart(4, "0")}`, subject: "Re: Quick question", text: "Yes, interested." });

  it("asks for exactly the five minutes either side of the reply", async () => {
    await send("emailsReplied", reply());
    const ask = calls.find(c => c.url.endsWith("/activities") && c.params?.type === "outOfOffice")!;
    expect(ask.params).toEqual({ version: "v2", type: "outOfOffice", leadId: "lea_src00001", minDate: new Date(Date.parse(base.createdAt) - 300_000).toISOString(), maxDate: new Date(Date.parse(base.createdAt) + 300_000).toISOString() });
  });

  it.each([["six minutes before", -360_000], ["six minutes after", 360_000], ["last week", -7 * 24 * 3_600_000]])("an out-of-office %s the reply (whatever the server returns) does not drop it: the lead is paused", async (_n, offset) => {
    oooRows = [oooAt(offset)];
    const res = await send("emailsReplied", reply());
    expect(res.body).toEqual({ ok: true });
    expect(pauses()).toHaveLength(1);
    expect(mockAddEngagement).toHaveBeenCalledTimes(1);
  });

  it.each([["a minute before", -60_000], ["at the same time", 0], ["four minutes after", 240_000]])("an out-of-office %s the reply drops it: no pause, no CRM engagement", async (_n, offset) => {
    oooRows = [oooAt(offset)];
    const res = await send("emailsReplied", reply());
    expect(res.body).toEqual({ ok: true, ignored: "lemlist_out_of_office" });
    expect(writes()).toEqual([]);
    expect(mockAddEngagement).not.toHaveBeenCalled();
  });

  it("a reply with no timestamp is not cross-checked at all", async () => {
    const { createdAt: _c, ...noTime } = reply();
    const res = await send("emailsReplied", noTime);
    expect(res.status).toBe(200);
    expect(calls.some(c => c.url.endsWith("/activities"))).toBe(false);
    expect(pauses()).toHaveLength(1);
  });
});

describe("what the route logs for a reply it handled (so a live account can be read from the logs)", () => {
  const logged = (spy: unknown) => (spy as jest.Mock).mock.calls.map(c => c.join(" ")).join("\n");

  it("names the activity, the campaign, the placements read, and the campaigns paused and left unchanged", async () => {
    const res = await send("emailsReplied", { ...base, _id: "act_f6log0001", subject: "Re: hi", text: "yes" });
    expect(res.status).toBe(200);
    const line = logged(console.log).split("\n").find(l => l.includes("event=act_f6log0001"))!;
    expect(line).toContain("campaign=cam_src00001");
    expect(line).toContain("placements=3 paused=cam_oth00001 unchanged=cam_oth00002 failed=- suspicious404=-");
    expect(line).not.toMatch(/ann@x\.com|Re: hi/);
  });

  it("a pause Lemlist answers 404 for, on a placement it just listed, is warned about and shown as suspicious404 (and is not a failure: 200)", async () => {
    mockedAxios.request.mockImplementation(async (cfg: any) => {
      calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data });
      if (cfg.method === "GET" && cfg.url.endsWith("/activities")) return { data: [] } as any;
      if (cfg.method === "GET") return { data: placements } as any;
      throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404, data: { error: "Lead not found" }, headers: {} } });
    });
    const res = await send("emailsReplied", { ...base, _id: "act_f6log0002", subject: "Re: hi", text: "yes" });
    expect(res.status).toBe(200);
    expect(logged(console.warn)).toMatch(/pause answered 404 for a placement Lemlist had just listed \(campaign cam_oth00001, lead lea_oth00001\)/);
    expect(logged(console.log)).toContain("suspicious404=cam_oth00001");
  });

  it("a pause that fails is named by campaign in the route's log, and answered 500", async () => {
    mockedAxios.request.mockImplementation(async (cfg: any) => {
      calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data });
      if (cfg.method === "GET" && cfg.url.endsWith("/activities")) return { data: [] } as any;
      if (cfg.method === "GET") return { data: placements } as any;
      throw Object.assign(new Error("Request failed with status code 402"), { response: { status: 402, data: { error: "upgrade" }, headers: {} } });
    });
    const res = await send("emailsReplied", { ...base, _id: "act_f6log0003", subject: "Re: hi", text: "yes" });
    expect(res.status).toBe(500);
    expect(logged(console.log)).toContain("failed=cam_oth00001");
  });
});

describe("an address that cannot be a path segment never becomes a permanent failure (F7)", () => {
  it.each(["ann/../x@x.com", "ann@x.com?campaignId=cam_other", "ann@x.com#"])("%s: the webhook answers 200 ignored and nothing reaches Lemlist or the CRM", async address => {
    const res = await send("emailsReplied", { ...base, _id: "act_f7addr001", leadEmail: address, subject: "Re: hi", text: "yes" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "invalid_email" });
    expect(calls).toEqual([]);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it("the poll rejects the same row the same way and does not count a failure", async () => {
    activityRows.emailsReplied = [{ _id: "act_f7addr002", type: "emailsReplied", campaignId: SRC, leadId: "lea_src00001", leadEmail: "a/b@x.com", createdAt: base.createdAt }];
    const result = await pollLemlistEvents();
    expect(result?.results[0]).toMatchObject({ failed: 0, handled: 0 });
    expect(writes()).toEqual([]);
  });
});
