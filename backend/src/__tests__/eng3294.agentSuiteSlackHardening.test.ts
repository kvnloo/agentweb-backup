/**
 * ENG-3294: AgentSuite Slack Connect provisioning hardening. Mocked Slack client only.
 */
jest.mock("../services/db", () => ({ userDb: { updateUser: jest.fn(async () => undefined) } }));
jest.mock("@slack/web-api", () => ({ WebClient: jest.fn() }));
jest.mock("../services/slackStartFunnelEvents", () => ({ emitSlackStartFunnel: jest.fn(async () => null) }));

import {
  backoffDelayMs,
  channelNameCandidate,
  dueInviteResendStage,
  hardenSlackConnectClient,
  mapSlackError,
  runAgentSuiteInviteResendSweep,
  sendAgentSuiteProvisionFailureAlert,
  type InviteResendRecord,
} from "../services/agentSuiteSlackHardening";
import { provisionAgentSuiteSlackConnect } from "../services/agentSuiteSlackProvision";

const noSleep = jest.fn(async () => undefined);

function fakeClient(overrides: Partial<Record<"create" | "invite" | "inviteShared" | "postMessage", jest.Mock>> = {}) {
  return {
    conversations: {
      create: overrides.create ?? jest.fn(async () => ({ ok: true, channel: { id: "C123" } })),
      invite: overrides.invite ?? jest.fn(async () => ({ ok: true })),
      inviteShared: overrides.inviteShared ?? jest.fn(async () => ({ ok: true, invite_id: "I9" })),
    },
    chat: { postMessage: overrides.postMessage ?? jest.fn(async () => ({ ok: true })) },
  };
}

const input = { userId: "u1", orgId: "org-1", companyName: "Acme", companyEmail: "founder@acme.com", submittedAt: new Date("2026-12-09T10:00:00Z") };
const provisionDeps = (client: ReturnType<typeof fakeClient>, alert = jest.fn(async () => true)) => ({
  enabled: true,
  allowlist: ["org-1"],
  getToken: () => "xoxb-as",
  clientFactory: () => client,
  persist: jest.fn(async () => undefined),
  teamUserIds: [],
  hardening: { sleep: noSleep, maxAttempts: 3, maxNameAttempts: 3 },
  alert,
});

beforeEach(() => noSleep.mockClear());

describe("mapSlackError", () => {
  it.each([
    ["name_taken", "name_taken"],
    ["ratelimited", "rate_limited"],
    ["not_allowed_by_policy", "invite_blocked"],
    ["shared_channel_denied", "invite_blocked"],
    ["invalid_email", "invalid_email"],
    ["already_in_channel", "already_invited"],
    ["invalid_auth", "auth"],
    ["missing_scope", "missing_scope"],
    ["paid_teams_only", "restricted"],
    ["internal_error", "transient"],
    ["inviteShared failed: not_allowed_by_policy", "invite_blocked"],
    ["create failed: name_taken", "name_taken"],
    ["something_new", "unknown"],
  ])("%s -> %s", (code, kind) => {
    expect(mapSlackError(code)).toBe(kind);
  });

  it("reads the @slack/web-api thrown error shape", () => {
    expect(mapSlackError({ data: { error: "ratelimited" } })).toBe("rate_limited");
    expect(mapSlackError(new Error("socket hang up"))).toBe("transient");
    expect(mapSlackError(undefined)).toBe("unknown");
  });
});

describe("backoff + name candidates", () => {
  it("is bounded exponential", () => {
    expect([1, 2, 3, 10].map((a) => backoffDelayMs(a, 500, 4000))).toEqual([500, 1000, 2000, 4000]);
  });
  it("suffixes deterministically within 80 chars", () => {
    expect(channelNameCandidate("acme-agentweb", 1)).toBe("acme-agentweb");
    expect(channelNameCandidate("acme-agentweb", 3)).toBe("acme-agentweb-3");
    expect(channelNameCandidate("x".repeat(80), 2)).toHaveLength(80);
  });
});

describe("hardenSlackConnectClient", () => {
  it("walks -2, -3 on name_taken and stops after N names", async () => {
    const create = jest.fn(async () => ({ ok: false, error: "name_taken" }));
    const hard = hardenSlackConnectClient(fakeClient({ create }) as any, { sleep: noSleep, maxNameAttempts: 3 });
    const res = await hard.conversations.create({ name: "acme-agentweb", is_private: true });
    expect(res).toEqual({ ok: false, error: "name_taken" });
    expect(create.mock.calls.map((c: any[]) => c[0].name)).toEqual(["acme-agentweb", "acme-agentweb-2", "acme-agentweb-3"]);
  });

  it("returns the first free suffix", async () => {
    const create = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "name_taken" })
      .mockResolvedValueOnce({ ok: true, channel: { id: "C2" } });
    const hard = hardenSlackConnectClient(fakeClient({ create }) as any, { sleep: noSleep });
    expect(await hard.conversations.create({ name: "acme-agentweb" })).toEqual({ ok: true, channel: { id: "C2" } });
    expect(create).toHaveBeenLastCalledWith({ name: "acme-agentweb-2" });
  });

  it("retries rate limits with backoff, bounded by maxAttempts", async () => {
    const inviteShared = jest.fn(async () => ({ ok: false, error: "ratelimited" }));
    const hard = hardenSlackConnectClient(fakeClient({ inviteShared }) as any, { sleep: noSleep, maxAttempts: 3, baseDelayMs: 10 });
    expect(await hard.conversations.inviteShared({ channel: "C", emails: ["a@b.co"] })).toEqual({ ok: false, error: "ratelimited" });
    expect(inviteShared).toHaveBeenCalledTimes(3);
    expect(noSleep.mock.calls.map((c: any[]) => c[0])).toEqual([10, 20]);
  });

  it("retries a thrown transient error then succeeds", async () => {
    const postMessage = jest.fn().mockRejectedValueOnce({ data: { error: "internal_error" } }).mockResolvedValueOnce({ ok: true });
    const hard = hardenSlackConnectClient(fakeClient({ postMessage }) as any, { sleep: noSleep });
    expect(await hard.chat.postMessage({ channel: "C", text: "x" })).toEqual({ ok: true });
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-retryable errors", async () => {
    const inviteShared = jest.fn(async () => ({ ok: false, error: "not_allowed_by_policy" }));
    const hard = hardenSlackConnectClient(fakeClient({ inviteShared }) as any, { sleep: noSleep });
    await hard.conversations.inviteShared({ channel: "C", emails: ["a@b.co"] });
    expect(inviteShared).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it("rethrows a non-retryable thrown error without retry", async () => {
    const create = jest.fn().mockRejectedValue({ data: { error: "invalid_auth" } });
    const hard = hardenSlackConnectClient(fakeClient({ create }) as any, { sleep: noSleep });
    await expect(hard.conversations.create({ name: "a" })).rejects.toEqual({ data: { error: "invalid_auth" } });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

/** What the real @slack/web-api client throws when Slack answers `ok: false`. */
const slackApiError = (error: string) =>
  Object.assign(new Error(`An API error occurred: ${error}`), {
    code: "slack_webapi_platform_error",
    data: { ok: false, error },
  });

describe("provisionAgentSuiteSlackConnect hardening", () => {
  it("provisions on a suffixed name when the base is taken, no alert", async () => {
    const create = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "name_taken" })
      .mockResolvedValueOnce({ ok: true, channel: { id: "C2" } });
    const client = fakeClient({ create });
    const deps = provisionDeps(client);
    const out = await provisionAgentSuiteSlackConnect(input, deps);
    expect(out).toMatchObject({ ok: true, result: { status: "created", channelId: "C2" } });
    expect(deps.alert).not.toHaveBeenCalled();
  });

  it("types an invite block and alerts ops (not the customer)", async () => {
    const client = fakeClient({ inviteShared: jest.fn(async () => ({ ok: false, error: "not_allowed_by_policy" })) });
    const deps = provisionDeps(client);
    const out = await provisionAgentSuiteSlackConnect(input, deps);
    expect(out).toMatchObject({ ok: true, result: { status: "failed" }, errorKind: "invite_blocked" });
    expect(deps.alert).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", orgId: "org-1", step: "invite_shared", kind: "invite_blocked" }),
    );
    // The welcome message is only posted after a successful invite: nothing went to the customer.
    expect(client.chat.postMessage).not.toHaveBeenCalled();
  });

  it("types exhausted name_taken and a thrown auth error", async () => {
    const taken = fakeClient({ create: jest.fn(async () => ({ ok: false, error: "name_taken" })) });
    expect(await provisionAgentSuiteSlackConnect(input, provisionDeps(taken))).toMatchObject({ errorKind: "name_taken" });
    expect(taken.conversations.create).toHaveBeenCalledTimes(3);

    const thrown = fakeClient({ create: jest.fn().mockRejectedValue(Object.assign(new Error("invalid_auth"), { data: { error: "invalid_auth" } })) });
    const deps = provisionDeps(thrown);
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({ errorKind: "auth" });
    expect(deps.alert).toHaveBeenCalledWith(expect.objectContaining({ step: "create_channel", kind: "auth" }));
  });

  // ENG-3523: the real client throws name_taken, it never returns it.
  it("tries the next name when the client throws name_taken", async () => {
    const create = jest
      .fn()
      .mockRejectedValueOnce(slackApiError("name_taken"))
      .mockResolvedValueOnce({ ok: true, channel: { id: "C2" } });
    const deps = provisionDeps(fakeClient({ create }));
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({
      ok: true,
      result: { status: "created", channelId: "C2" },
    });
    expect(create.mock.calls.map((c: any[]) => c[0].name)).toEqual(["acme-agentweb", "acme-agentweb-2"]);
    expect(deps.alert).not.toHaveBeenCalled();
  });

  it("stops after maxNameAttempts thrown name_taken errors and reports name_taken", async () => {
    const create = jest.fn().mockRejectedValue(slackApiError("name_taken"));
    const deps = provisionDeps(fakeClient({ create }));
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({
      result: { status: "failed", reason: "create failed: name_taken" },
      errorKind: "name_taken",
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect(deps.alert).toHaveBeenCalledWith(expect.objectContaining({ step: "create_channel", kind: "name_taken" }));
  });

  it("stops at once on any other thrown error, including after a taken name", async () => {
    const create = jest
      .fn()
      .mockRejectedValueOnce(slackApiError("name_taken"))
      .mockRejectedValue(slackApiError("restricted_action"));
    const deps = provisionDeps(fakeClient({ create }));
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({ errorKind: "restricted" });
    expect(create).toHaveBeenCalledTimes(2);

    const first = jest.fn().mockRejectedValue(slackApiError("restricted_action"));
    await provisionAgentSuiteSlackConnect(input, provisionDeps(fakeClient({ create: first })));
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("a failing alert sink never breaks provisioning", async () => {
    const client = fakeClient({ inviteShared: jest.fn(async () => ({ ok: false, error: "invalid_email" })) });
    const deps = provisionDeps(client, jest.fn(async () => { throw new Error("smtp down"); }));
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({ errorKind: "invalid_email" });
  });
});

describe("invite resend sweep", () => {
  const H = 60 * 60 * 1000;
  const invitedAt = new Date("2026-12-01T00:00:00Z");
  const at = (hours: number) => new Date(invitedAt.getTime() + hours * H);
  const rec = (over: Partial<InviteResendRecord> = {}): InviteResendRecord => ({
    userId: "u1",
    slackConnectStatus: "created",
    slackConnectChannelId: "C1",
    slackConnectInviteEmail: "founder@acme.com",
    slackConnectInvitedAt: invitedAt.toISOString(),
    ...over,
  });

  it("schedules 24h then 72h, skipping accepted/unprovisioned/already-sent", () => {
    expect(dueInviteResendStage(rec(), at(23))).toBeNull();
    expect(dueInviteResendStage(rec(), at(25))).toBe("24h");
    expect(dueInviteResendStage(rec({ slackConnectInviteResent24hAt: at(25).toISOString() }), at(30))).toBeNull();
    expect(dueInviteResendStage(rec({ slackConnectInviteResent24hAt: at(25).toISOString() }), at(73))).toBe("72h");
    expect(dueInviteResendStage(rec({ slackConnectInviteResent72hAt: at(73).toISOString() }), at(200))).toBeNull();
    expect(dueInviteResendStage(rec(), at(80))).toBe("72h"); // found late: one resend, not two
    expect(dueInviteResendStage(rec({ slackConnectInviteAcceptedAt: at(2).toISOString() }), at(25))).toBeNull();
    expect(dueInviteResendStage(rec({ slackConnectStatus: "failed" }), at(25))).toBeNull();
    expect(dueInviteResendStage(rec({ slackConnectInvitedAt: undefined }), at(25))).toBeNull();
  });

  it("resends, stamps the stage marker, logs, and is idempotent on rerun", async () => {
    const store: Record<string, InviteResendRecord> = { u1: rec() };
    const client = fakeClient();
    const logs: string[] = [];
    const deps = {
      listPending: async () => Object.values(store),
      client: client as any,
      persist: async (userId: string, patch: Record<string, unknown>) => {
        store[userId] = { ...store[userId], ...(patch as any) };
      },
      now: () => at(25),
      log: (l: string) => logs.push(l),
    };
    expect(await runAgentSuiteInviteResendSweep(deps)).toEqual([{ userId: "u1", stage: "24h", result: "resent" }]);
    expect(client.conversations.inviteShared).toHaveBeenCalledWith({ channel: "C1", emails: ["founder@acme.com"] });
    expect(store.u1.slackConnectInviteResent24hAt).toBe(at(25).toISOString());
    expect(await runAgentSuiteInviteResendSweep(deps)).toEqual([]);
    expect(client.conversations.inviteShared).toHaveBeenCalledTimes(1);
    expect(logs[0]).toContain("stage=24h resent");
  });

  it("marks accepted invites instead of resending", async () => {
    const persist = jest.fn(async () => undefined);
    const client = fakeClient();
    const out = await runAgentSuiteInviteResendSweep({
      listPending: async () => [rec()],
      client: client as any,
      persist,
      isAccepted: async () => true,
      now: () => at(25),
      log: () => undefined,
    });
    expect(out).toEqual([{ userId: "u1", stage: "24h", result: "accepted" }]);
    expect(client.conversations.inviteShared).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledWith("u1", { slackConnectInviteAcceptedAt: at(25).toISOString() });
  });

  it("a failed resend is typed, alerted, not stamped (retried next run)", async () => {
    const persist = jest.fn(async () => undefined);
    const alert = jest.fn(async () => undefined);
    const client = fakeClient({ inviteShared: jest.fn(async () => ({ ok: false, error: "not_allowed_by_policy" })) });
    const out = await runAgentSuiteInviteResendSweep({
      listPending: async () => [rec()],
      client: client as any,
      persist,
      alert,
      now: () => at(25),
      log: () => undefined,
    });
    expect(out).toEqual([{ userId: "u1", stage: "24h", result: "failed", kind: "invite_blocked" }]);
    expect(persist).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ step: "invite_resend_24h", kind: "invite_blocked" }));
  });
});

describe("sendAgentSuiteProvisionFailureAlert", () => {
  it("does not send outside production and never throws", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      sendAgentSuiteProvisionFailureAlert({ userId: "u1", step: "create_channel", kind: "auth" }),
    ).resolves.toBe(false);
    spy.mockRestore();
  });
});
