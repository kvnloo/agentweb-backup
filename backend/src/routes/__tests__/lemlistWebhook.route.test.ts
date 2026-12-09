/**
 * The public Lemlist event endpoint: token first (in the URL, and the body's echoed `secret` when present), then parse, then the service.
 * Off entirely while the integration flag is off; NOT behind the push kill switch.
 */
import request from "supertest";
import express from "express";

const mockHandle = jest.fn();
jest.mock("../../services/lemlistRuntime", () => ({ getLemlistEventService: () => ({ handle: mockHandle }) }));
jest.mock("../../config/jwt", () => ({ getJwtSecret: () => "route-test-secret" }));

import router, { lemlistWebhookPreParse } from "../lemlistWebhook";
import { signLemlistWebhookToken } from "../../services/lemlistWebhookToken";

const app = express();
app.use("/api/webhooks/lemlist", ...lemlistWebhookPreParse);
app.use("/api/webhooks/lemlist", router);

const ACC = "lemlist-u1";
const token = (type = "emailsReplied", acc = ACC, secret = "route-test-secret") => signLemlistWebhookToken(secret, acc, type);
const url = (type = "emailsReplied", t = token(type)) => `/api/webhooks/lemlist/${ACC}/${type}/${t}`;
const send = (path: string, body: unknown) => request(app).post(path).set("content-type", "application/json").send(typeof body === "string" ? body : JSON.stringify(body));
const reply = { _id: "act_reply0001", type: "emailsReplied", campaignId: "cam_abcd1234", leadEmail: "ann@x.com", subject: "Re: SECRET SUBJECT", text: "PRIVATE TEXT yes" };

describe("POST /api/webhooks/lemlist/:accountId/:eventType/:token", () => {
  let logs: string[];
  beforeEach(() => {
    process.env.LEMLIST_INTEGRATION_ENABLED = "true";
    delete process.env.LEMLIST_PUSH_ENABLED;
    mockHandle.mockReset();
    mockHandle.mockResolvedValue({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 2, stopFailures: 0 });
    logs = [];
    for (const m of ["log", "warn", "error"] as const) jest.spyOn(console, m).mockImplementation((...a) => { logs.push(a.join(" ")); });
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; });

  it("a bad token, another type's token, another connection's token, or an unknown type is a bare 404", async () => {
    for (const path of [url("emailsReplied", "nope"), url("emailsReplied", token("emailsBounced")), url("emailsReplied", token("emailsReplied", "lemlist-u2")), `/api/webhooks/lemlist/${ACC}/emailsOpened/${token("emailsOpened")}`]) {
      const res = await send(path, reply);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({});
    }
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("a good token hands the parsed event to the service (push kill switch off)", async () => {
    const res = await send(url(), reply);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, matched: 1, stoppedElsewhere: 2 });
    expect(mockHandle).toHaveBeenCalledWith({ accountId: ACC }, expect.objectContaining({ kind: "reply", eventKey: "act_reply0001" }));
    expect(logs.join("\n")).not.toMatch(/SECRET SUBJECT|PRIVATE TEXT|ann@x\.com/);
  });

  it("refuses a body whose echoed secret is not our token", async () => {
    expect((await send(url(), { ...reply, secret: "someone-else" })).status).toBe(404);
    expect((await send(url(), { ...reply, secret: token() })).status).toBe(200);
  });

  it("acknowledges what it will not act on with 200 (out-of-office, bad JSON, a mismatched type)", async () => {
    expect((await send(url(), { ...reply, subject: "Automatic reply: out of office" })).body).toEqual({ ok: true, ignored: "out_of_office" });
    expect((await send(url(), "{not json")).body).toEqual({ ok: true, ignored: "bad_json" });
    expect((await send(url("emailsBounced"), reply)).body).toEqual({ ok: true, ignored: "type_mismatch" });
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("answers 500 when handling failed, so Lemlist may retry (every effect is idempotent)", async () => {
    mockHandle.mockRejectedValueOnce(new Error("db down"));
    expect((await send(url(), reply)).status).toBe(500);
  });

  it("is dark while the integration is off", async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect((await send(url(), reply)).status).toBe(404);
    expect(mockHandle).not.toHaveBeenCalled();
  });
});
