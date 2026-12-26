// Fix: "Let the agent open the account, then the user claims it".
// An agent gets a working account at once. It can look around and see sample reports.
// It can't touch anyone's ads until a signed-in user claims it.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
const hash = s => createHash("sha256").update(s).digest("hex");
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const DEFAULTS = { expireMs: 24 * 3600_000, perIpPerHour: 5, maxWrongCodes: 5 };
export const ALLOWED = {
  unclaimed: ["list_tools", "status", "sample_report"],
  claimed: ["list_tools", "status", "connect_ads", "read", "draft"],
  paid: ["list_tools", "status", "connect_ads", "read", "draft", "go_live"]
};

// store needs: insert(a), get(id), byToken(hash), update(id, expectedState, changes, expectedWrong) -> true only if the
// state, and expectedWrong when given, still matched (one SQL "update ... where state = ? and wrong = ?", or a DynamoDB condition), and countSince(ip, time).
export function createAccounts({ store, claimUrl, now = Date.now, ...opts }) {
  const o = { ...DEFAULTS, ...opts };
  const live = a => a && !(a.state === "unclaimed" && a.expires_at <= now());
  return {
    async open({ ip }) {
      if (await store.countSince(ip, now() - 3600_000) >= o.perIpPerHour) return { error: "too_many_accounts" };
      const id = "zu_" + randomBytes(9).toString("base64url"), token = "zut_" + randomBytes(32).toString("base64url");
      const code = String(randomInt(0, 1e8)).padStart(8, "0");
      await store.insert({ id, token_hash: hash(token), code_hash: hash(id + code), state: "unclaimed", wrong: 0, ip, created_at: now(), expires_at: now() + o.expireMs });
      return { account_id: id, access_token: token, claim_url: `${claimUrl}?a=${id}`, claim_code: code, expires_in: o.expireMs / 1000 };
    },
    async claim({ accountId, code, userId }) {
      if (!userId) return { error: "sign_in_first" };
      const a = await store.get(accountId);
      if (!live(a)) return { error: "expired" };
      if (a.state !== "unclaimed") return { error: "already_claimed" };
      if (a.wrong >= o.maxWrongCodes) return { error: "locked" };
      if (!same(a.code_hash, hash(a.id + code))) { return { error: await store.update(a.id, "unclaimed", { wrong: a.wrong + 1 }, a.wrong) ? "wrong_code" : "try_again" } }
      return await store.update(a.id, "unclaimed", { state: "claimed", user_id: userId, code_hash: "" }, a.wrong) ? { ok: true } : { error: "try_again" };
    },
    async can(token, action) {
      const a = await store.byToken(hash(token));
      if (!live(a)) return { allowed: false, reason: "sign_in_again" };
      if (ALLOWED[a.state].includes(action)) return { allowed: true, account: a };
      return { allowed: false, reason: a.state === "unclaimed" ? "claim_needed" : "plan_needed" };
    },
    markPaid: id => store.update(id, "claimed", { state: "paid" })
  };
}
export function memoryStore() {
  const m = new Map();
  return { insert: async a => void m.set(a.id, { ...a }), get: async id => m.get(id), byToken: async h => [...m.values()].find(a => a.token_hash === h),
    update: async (id, state, c, wrong) => { const a = m.get(id); if (a?.state !== state || (wrong !== undefined && a.wrong !== wrong)) return false; Object.assign(a, c); return true },
    countSince: async (ip, t) => [...m.values()].filter(a => a.ip === ip && a.created_at > t).length };
}
