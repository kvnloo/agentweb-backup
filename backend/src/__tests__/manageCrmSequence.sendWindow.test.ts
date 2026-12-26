/**
 * Send window on manage_crm_sequence (create / update / previews) and in the activation token: the tool validates the model's input, passes the
 * API shape to the route, and a window change invalidates an approved preview, while a sequence without a window keeps its old token.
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


import { computeSequencePreviewToken, buildActivationQuestion } from "../services/crmSequenceActivationGate";
import { computeExternalVersionHash } from "../services/externalActivationPreview";
import { summarizeSequence } from "../services/crmSequenceRead";

const NY = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: "America/New_York", timezoneMode: "recipient" };

describe("manage_crm_sequence send_window", () => {
  it("create without send_window: no window (nothing sent in the body; the route stores none)", async () => {
    const r = await run({ action: "create", name: "Seq", steps: step });
    expect(r.success).toBe(true);
    expect("sendWindow" in postCalls[0]).toBe(false);
  });

  it("create maps day names and snake_case to the API shape", async () => {
    await run({ action: "create", name: "Seq", steps: step, send_window: { days: ["mon", "wed"], start_hour: 8, end_hour: 12, timezone: "Europe/London", timezone_mode: "sequence" } });
    expect(postCalls[0].sendWindow).toEqual({ days: [1, 3], startHour: 8, endHour: 12, timezone: "Europe/London", timezoneMode: "sequence" });
  });

  it("create with null asks for no window", async () => {
    await run({ action: "create", name: "Seq", steps: step, send_window: null });
    expect(postCalls[0].sendWindow).toBeNull();
  });

  it("an invalid window is refused before any write, with the field named", async () => {
    const r = await run({ action: "create", name: "Seq", steps: step, send_window: { days: [1], start_hour: 18, end_hour: 9 } });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/send_window\.end_hour/);
    expect(postCalls).toHaveLength(0);
  });

  it("update sets or removes the window; the answer reports it", async () => {
    const set = await run({ action: "update", sequence_id: "seq-1", send_window: { days: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 17, timezone: "America/New_York" } });
    expect(putCalls[0].sendWindow).toEqual(NY);
    expect(set.send_window).toMatchObject({ start_hour: 9, end_hour: 17, day_names: ["Mon", "Tue", "Wed", "Thu", "Fri"] });
    const cleared = await run({ action: "update", sequence_id: "seq-1", send_window: null });
    expect(putCalls[1].sendWindow).toBeNull();
    expect(cleared.success).toBe(true);
  });

  it("update without a timezone keeps the stored zone and mode (the model changed only days or hours)", async () => {
    const london = { days: [1, 2, 3], startHour: 8, endHour: 12, timezone: "Europe/London", timezoneMode: "sequence" };
    storedSequence = baseSequence({ sendWindow: london });
    const r = await run({ action: "update", sequence_id: "seq-1", send_window: { days: ["mon", "fri"], start_hour: 10, end_hour: 16 } });
    expect(r.success).toBe(true);
    expect(putCalls[0].sendWindow).toEqual({ days: [1, 5], startHour: 10, endHour: 16, timezone: "Europe/London", timezoneMode: "sequence" });
  });

  it("update with only start_hour moves only the opening hour (the rest keeps the stored window)", async () => {
    storedSequence = baseSequence({ sendWindow: NY });
    const r = await run({ action: "update", sequence_id: "seq-1", send_window: { start_hour: 8 } });
    expect(r.success).toBe(true);
    expect(putCalls[0].sendWindow).toEqual({ ...NY, startHour: 8 });
  });

  it("a partial window on a sequence that has none says what is missing", async () => {
    storedSequence = baseSequence({});
    const r = await run({ action: "update", sequence_id: "seq-1", send_window: { start_hour: 8 } });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/send_window\.days/);
    expect(putCalls).toHaveLength(0);
  });

  it("the tool tells the agent to propose a window for cold outreach and to state it when set", () => {
    const tool = (mcpToolRegistry.getTool("manage_crm_sequence") as any).definition;
    expect(tool.description).toMatch(/cold outreach to prospects, PROPOSE a window/);
    expect(tool.description).toMatch(/tell the user the window/);
  });

  it("preview_activation shows the window", async () => {
    storedSequence = baseSequence({ sendWindow: NY });
    const { chatbotDb } = require("../services/chatbotService");
    chatbotDb.getChatSession.mockResolvedValue({ sessionId: SESSION_ID, userId: USER_ID });
    const r = await run({ action: "preview_activation", sequence_id: "seq-1" });
    expect(r.preview.send_window).toMatchObject({ timezone: "America/New_York", summary: expect.stringContaining("Mon–Fri") });
    expect(r.summary).toContain("Send window: Mon–Fri");
  });
});

describe("activation token and external digest", () => {
  const seq = baseSequence();
  it("a sequence without a window keeps the token and hash it had before this change", () => {
    expect(computeSequencePreviewToken({ ...seq, sendWindow: undefined } as any)).toBe(computeSequencePreviewToken(seq as any));
    expect(computeExternalVersionHash({ ...seq, sendWindow: undefined } as any)).toBe(computeExternalVersionHash(seq as any));
  });
  it("adding or changing the window changes both (an approved preview is stale)", () => {
    const a = computeSequencePreviewToken({ ...seq, sendWindow: NY } as any);
    const b = computeSequencePreviewToken({ ...seq, sendWindow: { ...NY, endHour: 18 } } as any);
    expect(new Set([computeSequencePreviewToken(seq as any), a, b]).size).toBe(3);
    expect(computeExternalVersionHash({ ...seq, sendWindow: NY } as any)).not.toBe(computeExternalVersionHash(seq as any));
  });
  it("the approval question says when emails go out", () => {
    expect(buildActivationQuestion({ ...seq, sendWindow: NY } as any, "t", "list").question).toContain("Send window: Mon–Fri, 09:00–17:00");
    expect(buildActivationQuestion(seq as any, "t", "list").question).toContain("No send window");
    expect(buildActivationQuestion(seq as any, "t", "list").question).not.toContain("Send window: No");
  });
  it("list_crm_sequences summaries carry the window (null when none)", () => {
    expect(summarizeSequence({ ...seq, sendWindow: NY } as any).send_window).toMatchObject({ timezone_mode: "recipient" });
    expect(summarizeSequence(seq as any).send_window).toBeNull();
  });
});
