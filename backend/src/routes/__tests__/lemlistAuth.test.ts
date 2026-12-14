import request from "supertest";
import express from "express";

const mockGetTeam = jest.fn();
const mockCreate = jest.fn();
const mockDelete = jest.fn();
const mockSync = jest.fn();
const mockRemoveWebhooks = jest.fn();
let mockUserId = "u1"; // a test that connects many times uses ids of its own, so the per-user connect limiter does not stop it
jest.mock("../../middleware/auth", () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: mockUserId }; next(); } }));
jest.mock("../../services/connectedAccountsDb", () => ({ createAccount: (...a: any[]) => mockCreate(...a), deleteAccountById: (...a: any[]) => mockDelete(...a) }));
jest.mock("../../services/lemlistService", () => {
  const actual = jest.requireActual("../../services/lemlistService");
  return { ...actual, getTeam: (...a: any[]) => mockGetTeam(...a) };
});
jest.mock("../../services/lemlistRuntime", () => ({ getLemlistAccountService: () => ({ syncWebhooks: mockSync }), removeLemlistWebhooksBeforeDisconnect: (...a: any[]) => mockRemoveWebhooks(...a) }));
jest.mock("../../utils/crypto", () => ({ encryptPassword: (v: string) => `enc(${v.length})` }));
jest.mock("../../utils/accountSecretRedaction", () => ({ redactAccountSecrets: (a: any) => ({ ...a, config: { ...a.config, access_token: "[redacted]" } }) }));

import router from "../lemlistAuth";
import { LemlistApiError } from "../../services/lemlistService";

const app = express();
app.use(express.json());
app.use("/api/oauth/lemlist", router);
const KEY = "lemlist-api-key-123";

describe("Lemlist connect / disconnect", () => {
  beforeEach(() => {
    mockUserId = "u1";
    process.env.LEMLIST_INTEGRATION_ENABLED = "true";
    for (const m of [mockGetTeam, mockCreate, mockDelete, mockSync, mockRemoveWebhooks]) m.mockReset();
    mockCreate.mockImplementation(async (_u, _p, input) => ({ platform: "lemlist", ...input }));
    mockSync.mockResolvedValue({ ok: true, webhooks: { status: "ok", created: ["emailsReplied"] } });
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; });

  it("validates the key with GET /team, stores it encrypted under one connection per user, and registers the webhooks", async () => {
    mockGetTeam.mockResolvedValueOnce({ id: "tea_abcd1234", name: "KeenSight" });
    const res = await request(app).post("/api/oauth/lemlist/connect").send({ api_key: ` ${KEY} ` });
    expect(res.status).toBe(200);
    expect(mockGetTeam).toHaveBeenCalledWith(KEY, { maxRetries: 0 });
    const [userId, platform, input, opts] = mockCreate.mock.calls[0];
    expect([userId, platform, opts]).toEqual(["u1", "lemlist", { resetSharing: true }]);
    expect(input).toMatchObject({ account_id: "lemlist-u1", account_name: "Lemlist (KeenSight)", config: { account_type: "api_key", team_id: "tea_abcd1234" } });
    expect(JSON.stringify(input)).not.toContain(KEY);
    expect(res.body).toMatchObject({ success: true, team: { id: "tea_abcd1234" }, webhooks: { status: "ok" } });
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it("the team name is stored and echoed as a short plain label: no markup, no line breaks, no direction override, at most 60 characters in all", async () => {
    const hostile = [
      ["markup", "<img src=x onerror=alert(1)>Acme <b>Corp</b>"],
      ["line breaks", "Acme\nCorp\r\n[FORGED]"],
      ["direction override", "Acme\u202e Corp"],
      ["500 characters", "A".repeat(500)],
      ["template syntax", "{{evil}} Acme"],
    ] as const;
    let n = 0;
    for (const [label, name] of hostile) {
      mockUserId = `u-name-${++n}`;
      mockCreate.mockClear();
      mockGetTeam.mockResolvedValueOnce({ id: "tea_abcd1234", name });
      const res = await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY });
      expect(res.status).toBe(200);
      const stored: string = mockCreate.mock.calls[0][2].account_name;
      expect(stored.length).toBeLessThanOrEqual(60);
      expect(stored.startsWith("Lemlist (")).toBe(true);
      expect(stored).not.toMatch(/[<>{}\u0000-\u001f\u202e]/);
      expect(res.body.team.name.length).toBeLessThanOrEqual(60);
      expect(res.body.team.name).not.toMatch(/[<>{}\u0000-\u001f\u202e]/);
      expect(JSON.stringify(res.body.account)).not.toMatch(/<img|onerror|FORGED\n/);
      if (label === "markup") expect(stored).toContain("Acme Corp");
    }
  });

  it("a team name that is nothing but markup or blanks leaves the plain label 'Lemlist'", async () => {
    let n = 0;
    for (const name of ["<script></script>", "   ", "\n\u202e", undefined]) {
      mockUserId = `u-blank-${++n}`;
      mockCreate.mockClear();
      mockGetTeam.mockResolvedValueOnce({ id: "tea_abcd1234", name });
      expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY })).status).toBe(200);
      expect(mockCreate.mock.calls[0][2].account_name).toBe("Lemlist");
    }
  });

  it("refuses a missing or malformed key without calling Lemlist", async () => {
    expect((await request(app).post("/api/oauth/lemlist/connect").send({})).status).toBe(400);
    expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: "two words" })).status).toBe(400);
    expect(mockGetTeam).not.toHaveBeenCalled();
  });

  it("maps a rejected key to 422 and a rate limit to 429, saving nothing", async () => {
    mockGetTeam.mockRejectedValueOnce(new LemlistApiError("401", 401));
    expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY })).status).toBe(422);
    mockGetTeam.mockRejectedValueOnce(new LemlistApiError("429", 429));
    expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY })).status).toBe(429);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("still connects when webhook registration fails (the hourly poll covers it)", async () => {
    mockGetTeam.mockResolvedValueOnce({ id: "tea_abcd1234", name: "" });
    mockSync.mockRejectedValueOnce(new Error("boom"));
    const res = await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY });
    expect(res.status).toBe(200);
    expect(res.body.webhooks).toEqual({ status: "failed" });
  });

  it("disconnect takes our webhooks off FIRST (waited for) and only then removes the caller's own stored connection", async () => {
    const order: string[] = [];
    mockRemoveWebhooks.mockImplementation(async () => { order.push("webhooks"); return "done"; });
    mockDelete.mockImplementation(async () => { order.push("delete"); });
    const res = await request(app).delete("/api/oauth/lemlist/disconnect");
    expect(res.status).toBe(200);
    expect(mockRemoveWebhooks).toHaveBeenCalledWith("u1", "lemlist-u1");
    expect(mockDelete).toHaveBeenCalledWith("u1", "lemlist", "lemlist-u1");
    expect(order).toEqual(["webhooks", "delete"]);
  });

  it.each(["timeout", "skipped"])("a cleanup that %s still ends with the connection removed", async outcome => {
    mockRemoveWebhooks.mockResolvedValue(outcome);
    expect((await request(app).delete("/api/oauth/lemlist/disconnect")).status).toBe(200);
    expect(mockDelete).toHaveBeenCalledWith("u1", "lemlist", "lemlist-u1");
  });

  it("a failure to remove the stored connection is a 500, after the cleanup was attempted", async () => {
    mockRemoveWebhooks.mockResolvedValue("done");
    mockDelete.mockRejectedValue(new Error("dynamo down"));
    expect((await request(app).delete("/api/oauth/lemlist/disconnect")).status).toBe(500);
  });

  describe("GET /status (the one route that answers while the integration is off)", () => {
    it("says enabled:true with the flag on and enabled:false with it off, both 200, and nothing else", async () => {
      const on = await request(app).get("/api/oauth/lemlist/status");
      expect([on.status, on.body]).toEqual([200, { enabled: true }]);
      delete process.env.LEMLIST_INTEGRATION_ENABLED;
      const off = await request(app).get("/api/oauth/lemlist/status");
      expect([off.status, off.body]).toEqual([200, { enabled: false }]);
    });

    it("is never cached, and is limited to 60 a minute for each user on their own count", async () => {
      mockUserId = "u-status-a";
      const first = await request(app).get("/api/oauth/lemlist/status");
      expect(first.headers["cache-control"]).toBe("no-store");
      for (let i = 1; i < 60; i++) expect((await request(app).get("/api/oauth/lemlist/status")).status).toBe(200);
      const over = await request(app).get("/api/oauth/lemlist/status");
      expect(over.status).toBe(429);
      expect(over.body).not.toHaveProperty("enabled");
      mockUserId = "u-status-b";
      expect((await request(app).get("/api/oauth/lemlist/status")).status).toBe(200);
    });

    it("reads no connection: nothing is looked up, created, deleted, synced or sent to Lemlist, so there is nothing for it to leak", async () => {
      await request(app).get("/api/oauth/lemlist/status");
      for (const m of [mockGetTeam, mockCreate, mockDelete, mockSync, mockRemoveWebhooks]) expect(m).not.toHaveBeenCalled();
    });

    it("does not open the other routes: with the flag off connect and disconnect are still 404 and do nothing", async () => {
      delete process.env.LEMLIST_INTEGRATION_ENABLED;
      expect((await request(app).get("/api/oauth/lemlist/status")).status).toBe(200);
      expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY })).status).toBe(404);
      expect((await request(app).delete("/api/oauth/lemlist/disconnect")).status).toBe(404);
      expect((await request(app).get("/api/oauth/lemlist/anything-else")).status).toBe(404);
      for (const m of [mockGetTeam, mockCreate, mockDelete, mockRemoveWebhooks]) expect(m).not.toHaveBeenCalled();
    });
  });

  it("is dark while the integration flag is off", async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY })).status).toBe(404);
    expect(mockGetTeam).not.toHaveBeenCalled();
  });
});
