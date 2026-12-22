/**
 * ENG-3293: AgentSuite Slack Connect provisioning is decoupled from the Emma brand build:
 * own flag (SLACK_START_PROVISION_ENABLED, default off) + allowlist + own token
 * (AGENTSUITE_SLACK_BOT_TOKEN). Mocked Slack client only — no real Slack calls.
 */
jest.mock("../services/db", () => ({ userDb: { updateUser: jest.fn(async () => undefined) } }));
jest.mock("@slack/web-api", () => ({ WebClient: jest.fn() }));
jest.mock("../services/slackStartFunnelEvents", () => ({ emitSlackStartFunnel: jest.fn(async () => null) }));

import { provisionAgentSuiteSlackConnect, isAgentSuiteProvisionAllowed } from "../services/agentSuiteSlackProvision";
import { provisionOnboardingSlackConnect } from "../services/slackConnectService";

function fakeClient() {
  return {
    conversations: {
      create: jest.fn(async () => ({ ok: true, channel: { id: "C123" } })),
      invite: jest.fn(async () => ({ ok: true })),
      inviteShared: jest.fn(async () => ({ ok: true, invite_id: "I9" })),
    },
    chat: { postMessage: jest.fn(async () => ({ ok: true })) },
  };
}

const input = { userId: "u1", orgId: "org-1", companyName: "Acme", companyEmail: "founder@acme.com", submittedAt: new Date("2026-12-09T10:00:00Z") };
const ENV_KEYS = ["SLACK_START_PROVISION_ENABLED", "SLACK_START_PROVISION_ALLOWLIST", "AGENTSUITE_SLACK_BOT_TOKEN", "SLACK_BOT_TOKEN", "SLACK_CONNECT_ENABLED"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe("provisionAgentSuiteSlackConnect", () => {
  it("is off by default and touches nothing", async () => {
    const factory = jest.fn();
    const persist = jest.fn();
    process.env.AGENTSUITE_SLACK_BOT_TOKEN = "xoxb-as";
    process.env.SLACK_START_PROVISION_ALLOWLIST = "org-1";
    expect(await provisionAgentSuiteSlackConnect(input, { clientFactory: factory, persist })).toEqual({ ok: false, error: "disabled" });
    expect(factory).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("refuses accounts outside the allowlist", async () => {
    const factory = jest.fn();
    process.env.SLACK_START_PROVISION_ENABLED = "true";
    process.env.AGENTSUITE_SLACK_BOT_TOKEN = "xoxb-as";
    process.env.SLACK_START_PROVISION_ALLOWLIST = "org-2,someone@else.com";
    expect(await provisionAgentSuiteSlackConnect(input, { clientFactory: factory })).toEqual({ ok: false, error: "not_allowlisted" });
    expect(factory).not.toHaveBeenCalled();
  });

  it("does nothing and returns token_missing without the AgentSuite token, never falling back to Emma's", async () => {
    const factory = jest.fn();
    const persist = jest.fn();
    process.env.SLACK_BOT_TOKEN = "xoxb-emma";
    expect(await provisionAgentSuiteSlackConnect(input, { enabled: true, allowlist: ["org-1"], clientFactory: factory, persist }))
      .toEqual({ ok: false, error: "token_missing" });
    expect(await provisionAgentSuiteSlackConnect(input, { enabled: true, allowlist: ["org-1"], clientFactory: factory, persist, getToken: async () => { throw new Error("secrets down"); } }))
      .toEqual({ ok: false, error: "token_missing" });
    expect(factory).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("provisions with the AgentSuite token when enabled and allowlisted, independent of SLACK_CONNECT_ENABLED", async () => {
    const client = fakeClient();
    const factory = jest.fn(() => client);
    const persist = jest.fn(async () => undefined);
    process.env.SLACK_START_PROVISION_ENABLED = "true";
    process.env.SLACK_START_PROVISION_ALLOWLIST = "@acme.com";
    process.env.AGENTSUITE_SLACK_BOT_TOKEN = "xoxb-as";
    process.env.SLACK_BOT_TOKEN = "xoxb-emma";
    const out = await provisionAgentSuiteSlackConnect(input, { clientFactory: factory, persist, teamUserIds: [] });
    expect(factory).toHaveBeenCalledWith("xoxb-as");
    expect(out).toMatchObject({ ok: true, result: { status: "created", channelId: "C123" } });
    expect(client.conversations.inviteShared).toHaveBeenCalledWith({ channel: "C123", emails: ["founder@acme.com"] });
  });
});

describe("isAgentSuiteProvisionAllowed", () => {
  it("matches org id, exact email or @domain, case-insensitively; empty list allows nobody", () => {
    expect(isAgentSuiteProvisionAllowed(input, ["ORG-1"])).toBe(true);
    expect(isAgentSuiteProvisionAllowed(input, ["Founder@Acme.com"])).toBe(true);
    expect(isAgentSuiteProvisionAllowed(input, ["@acme.com"])).toBe(true);
    expect(isAgentSuiteProvisionAllowed(input, ["acme.com", "@evil.acme.com"])).toBe(false);
    expect(isAgentSuiteProvisionAllowed(input, [])).toBe(false);
    expect(isAgentSuiteProvisionAllowed({ orgId: "", companyEmail: "" }, ["", " "])).toBe(false);
  });
});

describe("Emma path regression", () => {
  it("stays governed by SLACK_CONNECT_ENABLED only — the AgentSuite flag does not turn it on", async () => {
    process.env.SLACK_START_PROVISION_ENABLED = "true";
    process.env.AGENTSUITE_SLACK_BOT_TOKEN = "xoxb-as";
    const client = fakeClient();
    const persist = jest.fn(async () => undefined);
    expect(await provisionOnboardingSlackConnect(input, { client, persist })).toEqual({ status: "disabled" });
    expect(client.conversations.create).not.toHaveBeenCalled();
  });

  it("does not pick up the AgentSuite token as its client", async () => {
    process.env.SLACK_CONNECT_ENABLED = "true";
    process.env.AGENTSUITE_SLACK_BOT_TOKEN = "xoxb-as";
    const persist = jest.fn(async () => undefined);
    expect(await provisionOnboardingSlackConnect(input, { persist })).toMatchObject({ status: "skipped", reason: "no slack client (token missing)" });
  });
});
