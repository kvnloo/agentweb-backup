import test from "node:test";
import assert from "node:assert/strict";
import { connectGuide, sendConnectGuide } from "../connect-guide.mjs";
import { metaAuthUrl, missingForWrite, writeGate, META_WRITE } from "../meta-permissions.mjs";
import { createAccounts, memoryStore } from "../claim-account.mjs";

test("the error tells the agent how to connect, and holds nothing private", () => {
  const a = connectGuide({ id: 7 }), b = connectGuide({ id: 7 });
  assert.equal(a.id, 7); assert.equal(a.error.code, -32001); assert.match(a.error.message, /api\/zoma\/setup\?ref=connect_error/); assert.match(a.error.message, /2 minutes/); assert.match(a.error.message, /device_code private/);
  assert.deepEqual(a, b, "the same for everyone");
  assert.deepEqual(Object.keys(a.error.data).filter(k => /code|token|connect_url/.test(k)), []);
  assert.deepEqual([...a.error.message.matchAll(/"device_code":"([^"]*)"/g)].map(m => m[1]), ["..."], "only a placeholder");
});
test("the 401 and sign-in header stay", () => {
  const res = { h: {}, setHeader(k, v) { this.h[k] = v }, status(s) { this.s = s; return this }, json(b) { this.b = b } };
  sendConnectGuide(res, { id: 1, wwwAuthenticate: "Bearer x" });
  assert.equal(res.s, 401); assert.equal(res.h["WWW-Authenticate"], "Bearer x"); assert.equal(res.h["Cache-Control"], "no-store"); assert.equal(res.b.id, 1);
});
test("Meta asks for read first, then write once", () => {
  const p = { appId: "1", redirectUri: "https://a/b", state: "s", version: "v1" };
  assert.ok(!metaAuthUrl(p).includes("ads_management")); assert.match(metaAuthUrl({ ...p, level: "write" }), /ads_management.*auth_type=rerequest/);
  assert.throws(() => metaAuthUrl({ ...p, state: "" }));
  assert.deepEqual(missingForWrite(["ads_read", "pages_show_list"]), ["ads_management", "pages_read_engagement"]);
  assert.equal(writeGate(META_WRITE, "l"), null); assert.match(writeGate(["ads_read"], "https://l").content[0].text, /https:\/\/l/);
});
test("accounts: open, claim once, limits and expiry", async () => {
  let t = 1e12; const a = createAccounts({ store: memoryStore(), claimUrl: "https://z/claim", now: () => t });
  const x = await a.open({ ip: "1" });
  assert.equal((await a.can(x.access_token, "sample_report")).allowed, true);
  for (const act of ["read", "connect_ads", "draft", "go_live"]) assert.equal((await a.can(x.access_token, act)).reason, "claim_needed");
  assert.equal((await a.claim({ accountId: x.account_id, code: x.claim_code })).error, "sign_in_first");
  assert.equal((await a.claim({ accountId: x.account_id, code: "x", userId: "u" })).error, "wrong_code");
  const two = await Promise.all(["u1", "u2"].map(userId => a.claim({ accountId: x.account_id, code: x.claim_code, userId })));
  assert.equal(two.filter(r => r.ok).length, 1, "two people can't both claim it");
  assert.equal((await a.can(x.access_token, "draft")).allowed, true); assert.equal((await a.can(x.access_token, "go_live")).reason, "plan_needed");
  await a.markPaid(x.account_id); assert.equal((await a.can(x.access_token, "go_live")).allowed, true);
  const y = await a.open({ ip: "1" }); for (let i = 0; i < 5; i++) await a.claim({ accountId: y.account_id, code: "0", userId: "u" });
  assert.equal((await a.claim({ accountId: y.account_id, code: y.claim_code, userId: "u" })).error, "locked");
  const z = await a.open({ ip: "3" }); await Promise.all(Array.from({ length: 50 }, () => a.claim({ accountId: z.account_id, code: "0", userId: "u" }))); for (let i = 0; i < 4; i++) await a.claim({ accountId: z.account_id, code: "0", userId: "u" });
  assert.equal((await a.claim({ accountId: z.account_id, code: z.claim_code, userId: "u" })).error, "locked", "guesses sent at once still count");
  for (let i = 0; i < 3; i++) await a.open({ ip: "1" }); assert.equal((await a.open({ ip: "1" })).error, "too_many_accounts");
  const w = await a.open({ ip: "2" }); t += 25 * 3600_000; assert.equal((await a.claim({ accountId: w.account_id, code: w.claim_code, userId: "u" })).error, "expired"); assert.equal((await a.can(w.access_token, "status")).allowed, false);
});
