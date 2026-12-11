/**
 * The public Lemlist event endpoint: token first (in the URL, and the body's echoed `secret` when present), then parse, then the service.
 * NOT behind the push kill switch. While the integration flag is off it acknowledges a good token and does nothing.
 *
 * Lemlist switches a webhook off for good when its address answers 404 or 410, so this endpoint must never answer either: a bad token is 401,
 * a good token while the flag is off or for a connection that no longer exists is 200 and a no-op, and only a retryable failure is 5xx.
 */
import request from "supertest";
import express from "express";

const mockHandle = jest.fn();
const mockRemember = jest.fn();
jest.mock("../../services/lemlistRuntime", () => ({ getLemlistEventService: () => ({ handle: mockHandle, rememberIgnored: mockRemember }) }));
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
    mockRemember.mockReset();
    mockHandle.mockResolvedValue({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 2, stopFailures: 0 });
    logs = [];
    for (const m of ["log", "warn", "error"] as const) jest.spyOn(console, m).mockImplementation((...a) => { logs.push(a.join(" ")); });
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; });

  it("a bad token, another type's token, another connection's token, or an unknown type is a bare 401 (never 404 or 410)", async () => {
    for (const path of [url("emailsReplied", "nope"), url("emailsReplied", token("emailsBounced")), url("emailsReplied", token("emailsReplied", "lemlist-u2")), `/api/webhooks/lemlist/${ACC}/emailsOpened/${token("emailsOpened")}`]) {
      const res = await send(path, reply);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({});
    }
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("a wrong method or a path that is not ours is a 401, not a 404", async () => {
    expect((await request(app).get(url())).status).toBe(401);
    expect((await send(`/api/webhooks/lemlist/${ACC}/emailsReplied`, reply)).status).toBe(401);
    expect((await send(`/api/webhooks/lemlist/`, reply)).status).toBe(401);
  });

  it("malformed percent-encoding in the connection part is a 401, not a server error", async () => {
    for (const bad of ["lemlist-%E0%A4%A", "%", "lemlist-%ZZ", "%C0%AF"]) {
      const res = await send(`/api/webhooks/lemlist/${bad}/emailsReplied/${token()}`, reply);
      expect(res.status).toBe(401);
    }
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("a good token hands the parsed event to the service (push kill switch off)", async () => {
    const res = await send(url(), reply);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(logs.join("\n")).toContain("matched=1 changed=1 duplicates=0 stoppedElsewhere=2"); // what happened is in our log, not in the answer
    expect(mockHandle).toHaveBeenCalledWith({ accountId: ACC }, expect.objectContaining({ kind: "reply", eventKey: "act_reply0001" }));
    expect(logs.join("\n")).not.toMatch(/SECRET SUBJECT|PRIVATE TEXT|ann@x\.com/);
  });

  it("refuses a body whose echoed secret is not our token with 401", async () => {
    expect((await send(url(), { ...reply, secret: "someone-else" })).status).toBe(401);
    expect((await send(url(), { ...reply, secret: token() })).status).toBe(200);
    expect(mockHandle).toHaveBeenCalledTimes(1);
  });

  it("acknowledges what it will not act on with 200 (out-of-office, bad JSON, a mismatched type)", async () => {
    expect((await send(url(), { ...reply, subject: "Automatic reply: out of office" })).body).toEqual({ ok: true, ignored: "out_of_office" });
    expect((await send(url(), "{not json")).body).toEqual({ ok: true, ignored: "bad_json" });
    expect((await send(url("emailsBounced"), reply)).body).toEqual({ ok: true, ignored: "type_mismatch" });
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("the log line of an ignored reply names the activity, the campaign and the reason, never the address, subject or text", async () => {
    await send(url(), { ...reply, subject: "Automatic reply: SECRET SUBJECT", text: "PRIVATE TEXT" });
    const line = logs.find(l => l.includes("ignored=out_of_office"))!;
    expect(line).toBeDefined();
    expect(line).toContain("event=act_reply0001");
    expect(line).toContain("campaign=cam_abcd1234");
    expect(line).toContain("ignored=out_of_office");
    expect(line).not.toMatch(/SECRET SUBJECT|PRIVATE TEXT|ann@x\.com/);
  });

  it("the payload's key names are cut and made safe too (a key with a line break cannot start a log line)", async () => {
    await send(url(), { ...reply, subject: "Automatic reply: x", ["evil\n[LemlistWebhook] FORGED " + "k".repeat(200)]: 1 });
    const all = logs.join("\n");
    expect(all.split("\n").filter(l => /^\[LemlistWebhook\]/.test(l))).toHaveLength(1);
    expect(all).not.toContain("k".repeat(41));
  });

  it("a value that arrives with a line break cannot forge a log line", async () => {
    await send(url(), { ...reply, _id: "act_x\n[LemlistWebhook] type=emailsReplied kind=reply matched=9 FORGED", campaignId: "cam_abcd1234\nFORGED2", subject: "Automatic reply: x" });
    const all = logs.join("\n");
    expect(all).toContain("FORGED");
    expect(all.split("\n").filter(l => /^\[LemlistWebhook\]/.test(l))).toHaveLength(1);
    expect(all).not.toMatch(/\nFORGED/);
  });

  it("the log line of a handled reply carries the placements read and the campaigns paused, unchanged and failed, and any 404 on a listed placement", async () => {
    mockHandle.mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 1, stopFailures: 0, stopDetail: { placements: 4, paused: ["cam_pau00001"], unchanged: ["cam_unc00001", "cam_unc00002"], failed: [], suspicious404: ["cam_unc00002"] } });
    const answer = await send(url(), reply);
    expect(answer.body).toEqual({ ok: true }); // no campaign id, count or stop detail goes back to the caller
    expect(answer.text).not.toContain("cam_");
    const line = logs.find(l => l.includes("stoppedElsewhere=1"))!;
    expect(line).toContain("event=act_reply0001");
    expect(line).toContain("campaign=cam_abcd1234");
    expect(line).toContain("placements=4 paused=cam_pau00001 unchanged=cam_unc00001,cam_unc00002 failed=- suspicious404=cam_unc00002");
    mockHandle.mockResolvedValueOnce({ matched: 0, changed: 0, duplicates: 0, stoppedElsewhere: 0, stopFailures: 1, stopDetail: { placements: 2, paused: [], unchanged: [], failed: ["cam_fai00001"], suspicious404: [] } });
    await send(url(), { ...reply, _id: "act_reply0002" });
    expect(logs.find(l => l.includes("event=act_reply0002"))).toContain("failed=cam_fai00001");
  });

  it("remembers a reply it drops for what it says (auto-reply, quoted-only, third party), so the poll cannot count the same activity later", async () => {
    await send(url(), { ...reply, subject: "Automatic reply: out of office" });
    expect(mockRemember).toHaveBeenLastCalledWith(ACC, "act_reply0001");
    await send(url(), { ...reply, _id: "act_quoted001", text: "> only quoted" });
    expect(mockRemember).toHaveBeenLastCalledWith(ACC, "act_quoted001");
    await send(url(), { ...reply, _id: "act_third0001", isThirdPartyReply: true });
    expect(mockRemember).toHaveBeenLastCalledWith(ACC, "act_third0001");
    expect(mockRemember).toHaveBeenCalledTimes(3);
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("remembers nothing for a reply it handles, for another event kind, or for a body it cannot read", async () => {
    await send(url(), reply);
    await send(url("emailsBounced"), { ...reply, type: "emailsBounced", subject: "Automatic reply" });
    await send(url(), "{not json");
    await send(url(), { ...reply, leadEmail: "nope", email: undefined });
    expect(mockRemember).not.toHaveBeenCalled();
  });

  it("answers 500 when handling failed, so Lemlist may retry (every effect is idempotent)", async () => {
    mockHandle.mockRejectedValueOnce(new Error("db down"));
    expect((await send(url(), reply)).status).toBe(500);
  });

  it("answers 500 when the lead could not be stopped in another campaign, or the connection's key cannot be used, so Lemlist may deliver it again", async () => {
    mockHandle.mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 1, stopFailures: 1 });
    const failed = await send(url(), reply);
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: "Something went wrong." });
    mockHandle.mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, keyUnavailable: true });
    expect((await send(url(), reply)).status).toBe(500);
    // a clean stop, and a reply with no stop to do, are acknowledged
    mockHandle.mockResolvedValueOnce({ matched: 1, changed: 0, duplicates: 1, stoppedElsewhere: 0, stopFailures: 0 });
    expect((await send(url(), reply)).status).toBe(200);
  });

  it("an out-of-office Lemlist's own log shows is acknowledged with 200 and not retried", async () => {
    mockHandle.mockResolvedValueOnce({ matched: 0, changed: 0, duplicates: 0, ignored: "lemlist_out_of_office" });
    const res = await send(url(), reply);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "lemlist_out_of_office" });
  });

  it("the log line of a failed stop names the counts but never the address, the subject or the text", async () => {
    mockHandle.mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, stopFailures: 2, keyUnavailable: true });
    await send(url(), reply);
    const logged = logs.join("\n");
    expect(logged).toContain("stopFailures=2");
    expect(logged).toContain("keyUnavailable=true");
    expect(logged).not.toMatch(/SECRET SUBJECT|PRIVATE TEXT|ann@x\.com/);
  });

  it("while the integration is off a good token is answered 200 and nothing is done (a 404 would make Lemlist disable the webhook)", async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    for (const type of ["emailsReplied", "emailsBounced", "emailsUnsubscribed"]) {
      const res = await send(url(type), { ...reply, type });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, ignored: "disabled" });
    }
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it("while the integration is off a bad token is still a 401, and no state ever answers 404 or 410", async () => {
    const statuses = new Set<number>();
    for (const flag of [undefined, "true", "false"]) {
      if (flag === undefined) delete process.env.LEMLIST_INTEGRATION_ENABLED; else process.env.LEMLIST_INTEGRATION_ENABLED = flag;
      for (const path of [url(), url("emailsReplied", "nope"), `/api/webhooks/lemlist/${ACC}/emailsReplied`, `/api/webhooks/lemlist/%E0%A4%A/emailsReplied/${token()}`]) {
        statuses.add((await send(path, reply)).status);
      }
    }
    expect(statuses.has(404)).toBe(false);
    expect(statuses.has(410)).toBe(false);
    expect([...statuses].sort()).toEqual([200, 401]);
  });

  it("a delivery for a connection that no longer exists is acknowledged with 200 and not retried", async () => {
    mockHandle.mockResolvedValueOnce({ matched: 0, changed: 0, duplicates: 0, ignored: "unknown_connection" });
    const res = await send(url(), reply);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: "unknown_connection" });
  });

  it("percent-encoded spellings of the same connection id share ONE bucket (the limit is per connection, not per spelling), and the 601st delivery is 429", async () => {
    const acc = "lemlist-alias";
    const spellings = [acc, "lemlist%2Dalias", "%6Cemlist-alias", "lemlist-%61lias", "%6c%65mlist%2dalias"];
    const tokenOf = signLemlistWebhookToken("route-test-secret", acc, "emailsReplied");
    const post = (spelling: string) => send(`/api/webhooks/lemlist/${spelling}/emailsReplied/${tokenOf}`, reply);
    for (let i = 0; i < 600; i++) {
      const r = await post(spellings[i % spellings.length]);
      if (r.status !== 200) throw new Error(`delivery ${i + 1} (${spellings[i % spellings.length]}) got ${r.status}`);
    }
    for (const spelling of spellings) expect((await post(spelling)).status).toBe(429);
    // a different connection is a different bucket
    expect((await send(`/api/webhooks/lemlist/${ACC}/emailsReplied/${token()}`, reply)).status).toBe(200);
  }, 60_000);

  it("allows 600 deliveries a minute per connection and event type, then 429, without affecting another type or connection", async () => {
    const acc = "lemlist-flood";
    const flood = (type: string, account = acc) => send(`/api/webhooks/lemlist/${account}/${type}/${token(type, account)}`, { ...reply, type });
    for (let i = 0; i < 600; i++) {
      const r = await flood("emailsReplied");
      if (r.status !== 200) throw new Error(`delivery ${i + 1} got ${r.status}`);
    }
    expect((await flood("emailsReplied")).status).toBe(429);
    expect((await flood("emailsBounced")).status).toBe(200);
    expect((await flood("emailsReplied", "lemlist-quiet")).status).toBe(200);
  }, 60_000);
});
