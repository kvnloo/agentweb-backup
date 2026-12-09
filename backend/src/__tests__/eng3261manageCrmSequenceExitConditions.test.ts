/**
 * ENG-3261 — `manage_crm_sequence` accepts exit_conditions; create defaults to exit on email reply.
 *
 * Each `AC<n>` block maps to the human-written acceptance criteria on the
 * Linear issue. The tool is exercised through the real registry; the HTTP
 * self-call (mcpFetch) and the session store are the only mocked boundaries.
 */
jest.mock("../mcp/server/httpClient", () => ({
  mcpFetch: jest.fn(),
  generateSelfCallToken: jest.fn(() => "mock-token"),
  clearUserCache: jest.fn(),
}));

jest.mock("../services/chatbotService", () => ({
  chatbotDb: {
    getChatSession: jest.fn(),
    getMessagesFromMessagesTable: jest.fn(),
  },
}));

jest.mock("../services/skillService", () => ({
  skillService: { getPublishedSkills: jest.fn(async () => []) },
}));

jest.mock("../services/subscriptionService", () => ({
  getAllowedSkills: jest.fn(async () => ["*"]),
}));

jest.mock("../services/agentModeService", () => ({
  agentModeService: { getUnassociatedToolNames: jest.fn(() => []) },
}));

import { mcpToolRegistry } from "../mcp/server/registry";
import { mcpFetch } from "../mcp/server/httpClient";
import "../mcp/server/apiTools";

const mockFetch = mcpFetch as jest.MockedFunction<typeof mcpFetch>;

const USER_ID = "tenant-1";
const SESSION_ID = "sess-attended";
const attendedCtx = { userId: USER_ID, agentUserId: USER_ID, sessionId: SESSION_ID };

function parse(result: any) {
  return result && Array.isArray(result.content) ? JSON.parse(result.content[0].text) : result;
}

function baseSequence(overrides: Record<string, any> = {}) {
  return {
    sequenceId: "seq-1",
    userId: USER_ID,
    name: "Trial nurture",
    status: "draft",
    campaignType: "nurture",
    enrollmentTrigger: { type: "manual" },
    autoEnrollListIds: ["list-1"],
    exitConditions: { onUnsubscribe: true },
    steps: [
      { stepId: "s_a", stepNumber: 1, name: "Welcome", delayDays: 0, channel: "email", subject: "Hi", bodyHtml: "<p>Hello</p>" },
      { stepId: "s_b", stepNumber: 2, name: "Follow up", delayDays: 3, channel: "email", subject: "Still there?", bodyHtml: "<p>Ping</p>" },
    ],
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    ...overrides,
  };
}

let storedSequence: any;
let putCalls: any[];
let postCalls: any[];

function installFetch() {
  mockFetch.mockImplementation(async (opts: any) => {
    if (opts.method === "GET" && opts.path === "/api/crm/sequences/seq-1") return { sequence: storedSequence };
    if (opts.method === "PUT" && opts.path === "/api/crm/sequences/seq-1") {
      putCalls.push(opts.body);
      // Mirror the route's atomic guards (dripSequenceDb.updateSequence ConditionExpression).
      const { expectedUpdatedAt, requireStatusNot, ...fields } = opts.body;
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== storedSequence.updatedAt) {
        throw new Error("API error (409): Sequence seq-1 changed since it was read");
      }
      if (requireStatusNot !== undefined && storedSequence.status === requireStatusNot) {
        throw new Error("API error (409): Sequence seq-1 changed since it was read");
      }
      storedSequence = { ...storedSequence, ...fields };
      return { sequence: storedSequence };
    }
    if (opts.method === "POST" && opts.path === "/api/crm/sequences") {
      postCalls.push(opts.body);
      storedSequence = baseSequence({ ...opts.body, autoEnrollListIds: undefined, status: "draft" });
      return { sequence: storedSequence };
    }
    throw new Error(`unexpected ${opts.method} ${opts.path}`);
  });
}


const run = async (args: any) => parse(await mcpToolRegistry.execute("manage_crm_sequence", args, attendedCtx));
const step = [{ name: "Welcome", delay_days: 0, subject: "Hi", body_html: "<p>Hello</p>" }];

beforeEach(() => {
  jest.clearAllMocks();
  storedSequence = baseSequence();
  putCalls = [];
  postCalls = [];
  installFetch();
});

describe("ENG-3261 exit_conditions", () => {
  it("create without exit_conditions exits on email reply by default", async () => {
    const r = await run({ action: "create", name: "Seq", steps: step });
    expect(r.success).toBe(true);
    expect(postCalls[0].exitConditions).toEqual({ onEmailEngagement: ["replied"] });
  });

  it("create passes email + LinkedIn reply exits through", async () => {
    const r = await run({ action: "create", name: "Seq", steps: step, exit_conditions: { on_email_engagement: ["replied", "clicked"], on_linkedin_reply: true } });
    expect(r.success).toBe(true);
    expect(postCalls[0].exitConditions).toEqual({ onEmailEngagement: ["replied", "clicked"], onLinkedInReply: true });
  });

  it("create with only on_linkedin_reply still defaults the email reply exit", async () => {
    await run({ action: "create", name: "Seq", steps: step, exit_conditions: { on_linkedin_reply: true } });
    expect(postCalls[0].exitConditions).toEqual({ onEmailEngagement: ["replied"], onLinkedInReply: true });
  });

  it("create honours an explicit empty engagement list (opt-out)", async () => {
    await run({ action: "create", name: "Seq", steps: step, exit_conditions: { on_email_engagement: [] } });
    expect(postCalls[0].exitConditions).toEqual({ onEmailEngagement: [] });
  });

  it("rejects unknown engagement events and non-boolean linkedin flag without writing", async () => {
    const a = await run({ action: "create", name: "Seq", steps: step, exit_conditions: { on_email_engagement: ["bounced"] } });
    const b = await run({ action: "update", sequence_id: "seq-1", exit_conditions: { on_linkedin_reply: "yes" } });
    const c = await run({ action: "create", name: "Seq", steps: step, exit_conditions: ["replied"] });
    expect([a.success, b.success, c.success]).toEqual([false, false, false]);
    expect(postCalls).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
  });

  it("update writes only the exit conditions the caller sent", async () => {
    const r = await run({ action: "update", sequence_id: "seq-1", exit_conditions: { on_linkedin_reply: true } });
    expect(r.success).toBe(true);
    expect(putCalls.at(-1)).toEqual({ exitConditions: { onLinkedInReply: true }, requireStatusNot: "active" });
  });

  it("update without exit_conditions does not touch them", async () => {
    await run({ action: "update", sequence_id: "seq-1", name: "Renamed" });
    expect(putCalls.at(-1)).toEqual({ name: "Renamed", requireStatusNot: "active" });
  });

  it("update of an active sequence is still refused", async () => {
    storedSequence = baseSequence({ status: "active" });
    const r = await run({ action: "update", sequence_id: "seq-1", exit_conditions: { on_email_engagement: ["replied"] } });
    expect(r.success).toBe(false);
    expect(putCalls).toHaveLength(0);
  });

  it("null/empty option values are treated as unset (Opslane P1)", async () => {
    await run({ action: "update", sequence_id: "seq-1", name: "R1", exit_conditions: { on_linkedin_reply: null } });
    expect(putCalls.at(-1)).toEqual({ name: "R1", requireStatusNot: "active" });
    await run({ action: "update", sequence_id: "seq-1", name: "R2", exit_conditions: { on_email_engagement: "" } });
    expect(putCalls.at(-1)).toEqual({ name: "R2", requireStatusNot: "active" });
  });

  it("exit_conditions sent as JSON text is parsed (Opslane P2)", async () => {
    await run({ action: "update", sequence_id: "seq-1", exit_conditions: '{"on_email_engagement":["opened"]}' });
    expect(putCalls.at(-1)).toEqual({ exitConditions: { onEmailEngagement: ["opened"] }, requireStatusNot: "active" });
    const bad = await run({ action: "update", sequence_id: "seq-1", exit_conditions: "not json" });
    expect(bad.success).toBe(false);
  });
});
