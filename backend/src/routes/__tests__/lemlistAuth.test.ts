import request from "supertest";
import express from "express";

const mockGetTeam = jest.fn();
const mockCreate = jest.fn();
const mockDelete = jest.fn();
const mockSync = jest.fn();
const mockCleanupRun = jest.fn();
const mockPrepare = jest.fn();
jest.mock("../../middleware/auth", () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: "u1" }; next(); } }));
jest.mock("../../services/connectedAccountsDb", () => ({ createAccount: (...a: any[]) => mockCreate(...a), deleteAccountById: (...a: any[]) => mockDelete(...a) }));
jest.mock("../../services/lemlistService", () => {
  const actual = jest.requireActual("../../services/lemlistService");
  return { ...actual, getTeam: (...a: any[]) => mockGetTeam(...a) };
});
jest.mock("../../services/lemlistRuntime", () => ({ getLemlistAccountService: () => ({ syncWebhooks: mockSync }), prepareLemlistWebhookCleanup: (...a: any[]) => mockPrepare(...a) }));
jest.mock("../../utils/crypto", () => ({ encryptPassword: (v: string) => `enc(${v.length})` }));
jest.mock("../../utils/cronJobRegistry", () => ({ cronJobRegistry: { track: (_n: string, p: Promise<unknown>) => p } }));
jest.mock("../../utils/accountSecretRedaction", () => ({ redactAccountSecrets: (a: any) => ({ ...a, config: { ...a.config, access_token: "[redacted]" } }) }));

import router from "../lemlistAuth";
import { LemlistApiError } from "../../services/lemlistService";

const app = express();
app.use(express.json());
app.use("/api/oauth/lemlist", router);
const KEY = "lemlist-api-key-123";

describe("Lemlist connect / disconnect", () => {
  beforeEach(() => {
    process.env.LEMLIST_INTEGRATION_ENABLED = "true";
    for (const m of [mockGetTeam, mockCreate, mockDelete, mockSync, mockCleanupRun, mockPrepare]) m.mockReset();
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

  it("disconnect removes our webhooks (best effort) and the caller's own stored key", async () => {
    mockPrepare.mockResolvedValueOnce({ run: mockCleanupRun.mockResolvedValue(undefined) });
    const res = await request(app).delete("/api/oauth/lemlist/disconnect");
    expect(res.status).toBe(200);
    expect(mockPrepare).toHaveBeenCalledWith("u1", "lemlist-u1");
    expect(mockDelete).toHaveBeenCalledWith("u1", "lemlist", "lemlist-u1");
    expect(mockCleanupRun).toHaveBeenCalled();
  });

  it("is dark while the integration flag is off", async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect((await request(app).post("/api/oauth/lemlist/connect").send({ api_key: KEY })).status).toBe(404);
    expect(mockGetTeam).not.toHaveBeenCalled();
  });
});
