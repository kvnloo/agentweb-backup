import request from "supertest";
import express from "express";

let selfCall = false;
const push = { campaigns: jest.fn(), preview: jest.fn(), start: jest.fn() };
const account = { sequences: jest.fn(), stats: jest.fn(), replySettings: jest.fn(), updateReplySettings: jest.fn(), mailboxes: jest.fn(), syncWebhooks: jest.fn() };
jest.mock("../../middleware/auth", () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: "u1" }; req.isSelfCall = selfCall; next(); } }));
jest.mock("../../services/lemlistRuntime", () => ({ getLemlistPushService: () => push, getLemlistAccountService: () => account }));

import router from "../lemlist";

const app = express();
app.use(express.json());
app.use("/api/lemlist", router);
const C = "cam_abcd1234";

describe("/api/lemlist routes", () => {
  beforeEach(() => {
    process.env.LEMLIST_INTEGRATION_ENABLED = "true";
    selfCall = false;
    for (const f of [...Object.values(push), ...Object.values(account)]) (f as jest.Mock).mockReset();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; });

  it("reads: campaigns, sequences, stats, settings, senders, passing the chosen connection", async () => {
    push.campaigns.mockResolvedValue({ ok: true, campaigns: [] });
    account.sequences.mockResolvedValue({ ok: true, steps: [] });
    account.stats.mockResolvedValue({ ok: true, stats: {} });
    account.replySettings.mockResolvedValue({ ok: true, settings: {} });
    account.mailboxes.mockResolvedValue({ ok: true, mailboxes: [] });
    expect((await request(app).get("/api/lemlist/campaigns?accountId=lemlist-u2")).body).toEqual({ campaigns: [] });
    expect(push.campaigns).toHaveBeenCalledWith("u1", "lemlist-u2");
    expect((await request(app).get(`/api/lemlist/campaigns/${C}/sequences`)).status).toBe(200);
    expect((await request(app).get(`/api/lemlist/campaigns/${C}/stats`)).status).toBe(200);
    expect((await request(app).get(`/api/lemlist/campaigns/${C}/settings`)).status).toBe(200);
    expect((await request(app).get(`/api/lemlist/senders?campaignId=${C}`)).status).toBe(200);
    expect(account.mailboxes).toHaveBeenCalledWith("u1", { campaignId: C, accountId: undefined });
  });

  it("refuses a malformed campaign id with 400 before any service call", async () => {
    const res = await request(app).get("/api/lemlist/campaigns/123/stats");
    expect(res.status).toBe(400);
    expect(account.stats).not.toHaveBeenCalled();
  });

  it("translates a service refusal to its status", async () => {
    push.campaigns.mockResolvedValue({ ok: false, status: 409, code: "choose_connection", message: "choose", details: [{ accountId: "a" }] });
    const res = await request(app).get("/api/lemlist/campaigns");
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "choose", code: "choose_connection", details: [{ accountId: "a" }] });
  });

  it("settings update: only the reply fields, and never from an agent self-call", async () => {
    account.updateReplySettings.mockResolvedValue({ ok: true, settings: { campaignProgress: "stop" } });
    expect((await request(app).patch(`/api/lemlist/campaigns/${C}/settings`).send({ campaignProgress: "stop" })).status).toBe(200);
    expect(account.updateReplySettings).toHaveBeenCalledWith("u1", C, { campaignProgress: "stop" }, undefined);
    expect((await request(app).patch(`/api/lemlist/campaigns/${C}/settings`).send({ campaignProgress: "nuke" })).status).toBe(400);
    selfCall = true;
    expect((await request(app).patch(`/api/lemlist/campaigns/${C}/settings`).send({ campaignProgress: "stop" })).status).toBe(403);
    expect(account.updateReplySettings).toHaveBeenCalledTimes(1);
  });

  it("settings update: a loosening change the service refuses because the kill switch is off is answered 503 with the service's message", async () => {
    account.updateReplySettings.mockResolvedValue({ ok: false, status: 503, code: "push_disabled", message: "Changing a campaign so that contacts who reply keep being emailed ... Nothing was changed." });
    const res = await request(app).patch(`/api/lemlist/campaigns/${C}/settings`).send({ campaignProgress: "continue" });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: "push_disabled", error: expect.stringContaining("Nothing was changed") });
    expect(account.updateReplySettings).toHaveBeenCalledWith("u1", C, { campaignProgress: "continue" }, undefined);
  });

  it("push: the portal gets the token; an agent's preview never does, and an agent cannot start", async () => {
    push.preview.mockResolvedValue({ ok: true, preview: { token: "SIGNED", canStart: true } });
    expect((await request(app).post("/api/lemlist/push/preview").send({ listId: "l1", campaignId: C })).body.preview.token).toBe("SIGNED");
    push.start.mockResolvedValue({ ok: true, added: 3 });
    expect((await request(app).post("/api/lemlist/push/start").send({ token: "SIGNED", acknowledgements: { lawfulBasis: true } })).body).toEqual({ added: 3 });
    selfCall = true;
    const agentPreview = await request(app).post("/api/lemlist/push/preview").send({ listId: "l1", campaignId: C });
    expect(agentPreview.body.preview.token).toBeUndefined();
    expect((await request(app).post("/api/lemlist/push/start").send({ token: "SIGNED" })).status).toBe(403);
    expect(push.start).toHaveBeenCalledTimes(1);
  });

  it("push start: a push that stopped on our side is a 200 with its counts and the warning, never 'Nothing was changed'", async () => {
    push.start.mockResolvedValue({ ok: true, added: 3, notRecorded: 1, stopped: "not_recorded", warning: "1 contact is in the Lemlist campaign but could not be recorded in AgentWeb." });
    const res = await request(app).post("/api/lemlist/push/start").send({ token: "SIGNED", acknowledgements: { lawfulBasis: true } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ added: 3, notRecorded: 1, stopped: "not_recorded", warning: expect.stringContaining("could not be recorded") });
  });

  it("an unexpected error is a generic 500", async () => {
    push.campaigns.mockRejectedValue(new Error("db exploded"));
    const res = await request(app).get("/api/lemlist/campaigns");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("exploded");
  });

  it("is dark while the integration flag is off", async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect((await request(app).get("/api/lemlist/campaigns")).status).toBe(404);
  });
});
