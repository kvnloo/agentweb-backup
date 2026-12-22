/**
 * ENG-3296: AgentSuite Slack Connect provisioning sends the channel and invite funnel events.
 * Mocked Slack client and event sink only.
 */
jest.mock("../services/db", () => ({ userDb: { updateUser: jest.fn(async () => undefined) } }));
jest.mock("@slack/web-api", () => ({ WebClient: jest.fn() }));

import { provisionAgentSuiteSlackConnect } from "../services/agentSuiteSlackProvision";
import { emitSlackStartFunnel } from "../services/slackStartFunnelEvents";

const submittedAt = new Date("2026-12-09T10:00:00Z");
const now = new Date("2026-12-09T10:02:00Z");
const input = { userId: "u1", orgId: "org-1", companyName: "Acme", companyEmail: "founder@acme.com", submittedAt };

/** The shape @slack/web-api throws for an API error. */
const slackThrow = (code: string) =>
  Object.assign(new Error(`An API error occurred: ${code}`), { code: "slack_webapi_platform_error", data: { ok: false, error: code } });

function setup(over: { create?: jest.Mock; inviteShared?: jest.Mock; enabled?: boolean } = {}) {
  const put = jest.fn(async (_item: Record<string, unknown>) => undefined);
  const alert = jest.fn(async () => true);
  const client = {
    conversations: {
      create: over.create ?? jest.fn(async () => ({ ok: true, channel: { id: "C1" } })),
      invite: jest.fn(async () => ({ ok: true })),
      inviteShared: over.inviteShared ?? jest.fn(async () => ({ ok: true, invite_id: "I1" })),
    },
    chat: { postMessage: jest.fn(async () => ({ ok: true })) },
  };
  const sent: Array<{ step: string; org: string; ms?: number }> = [];
  const deps = {
    enabled: over.enabled ?? true,
    allowlist: ["org-1"],
    getToken: () => "xoxb-as",
    clientFactory: () => client,
    persist: jest.fn(async () => undefined),
    teamUserIds: [],
    now: () => now,
    hardening: { sleep: async () => undefined, maxAttempts: 2, maxNameAttempts: 2 },
    alert,
    emit: async (e: Parameters<typeof emitSlackStartFunnel>[0]) => {
      const event = await emitSlackStartFunnel(e, { put });
      if (event) sent.push({ step: event.eventType, org: event.orgId, ms: event.msSinceSubmitted });
      return event;
    },
  };
  return { client, deps, sent, alert, put };
}

const channel = { step: "slack_start_channel_created", org: "org-1", ms: 120000 };
const invited = { step: "slack_start_invite_sent", org: "org-1", ms: 120000 };
const blocked = { step: "slack_start_invite_blocked", org: "org-1", ms: 120000 };

describe("ENG-3296 provisioning funnel events", () => {
  it("sends channel_created then invite_sent, each with the org and its time since submitted", async () => {
    const { deps, sent, put } = setup();
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({ ok: true, result: { status: "created" } });
    expect(sent).toEqual([channel, invited]);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["returned", jest.fn(async () => ({ ok: false, error: "not_allowed_by_policy" }))],
    ["thrown, as the real Slack client does", jest.fn().mockRejectedValue(slackThrow("not_allowed_by_policy"))],
  ])("a blocked invite sends channel_created and invite_blocked, and the alert names the invite step (%s)", async (_n, inviteShared) => {
    const { deps, sent, alert } = setup({ inviteShared });
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({ errorKind: "invite_blocked" });
    expect(sent).toEqual([channel, blocked]);
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ step: "invite_shared", kind: "invite_blocked" }));
  });

  it("an invite that failed for another reason is not counted as blocked or sent", async () => {
    const { deps, sent } = setup({ inviteShared: jest.fn().mockRejectedValue(slackThrow("invalid_email")) });
    await provisionAgentSuiteSlackConnect(input, deps);
    expect(sent).toEqual([channel]);
  });

  it("retries inside one step send one event", async () => {
    const inviteShared = jest.fn().mockRejectedValueOnce(slackThrow("ratelimited")).mockResolvedValueOnce({ ok: true });
    const { deps, sent } = setup({ inviteShared });
    await provisionAgentSuiteSlackConnect(input, deps);
    expect(inviteShared).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([channel, invited]);
  });

  it("sends nothing when no channel was made, when switched off, or when a channel is already linked", async () => {
    const failed = setup({ create: jest.fn().mockRejectedValue(slackThrow("invalid_auth")) });
    await provisionAgentSuiteSlackConnect(input, failed.deps);
    expect(failed.sent).toEqual([]);
    expect(failed.alert).toHaveBeenCalledWith(expect.objectContaining({ step: "create_channel" }));

    const off = setup({ enabled: false });
    await provisionAgentSuiteSlackConnect(input, off.deps);
    expect(off.sent).toEqual([]);

    const linked = setup();
    await provisionAgentSuiteSlackConnect({ ...input, existingChannelId: "C0" }, linked.deps);
    expect(linked.sent).toEqual([]);
  });

  it("a failed event write does not stop provisioning", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const { deps, put } = setup();
    put.mockRejectedValue(new Error("ddb down"));
    expect(await provisionAgentSuiteSlackConnect(input, deps)).toMatchObject({ ok: true, result: { status: "created" } });
    expect(put).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
