const mockDoc = { query: jest.fn(), put: jest.fn() };
jest.mock("aws-sdk", () => ({
  DynamoDB: { DocumentClient: jest.fn(() => mockDoc) },
  S3: jest.fn(() => ({})),
  SecretsManager: jest.fn(() => ({})),
  config: { update: jest.fn() },
}));

import { claimUsageDay, finishUsageDay, reportZomaDailyUsage, CLAIM_LEASE_MS } from "../zomaDailyUsage";

const ok = () => ({ promise: async () => ({}) });
const failing = (code: string) => ({ promise: async () => { throw Object.assign(new Error("x"), { code }); } });
const now = new Date("2026-01-01T00:05:00Z");

beforeEach(() => { mockDoc.put.mockReset().mockReturnValue(ok()); mockDoc.query.mockReset().mockReturnValue({ promise: async () => ({ Items: [] }) }); });

describe("the day claim", () => {
  it("takes a day that nobody holds, or whose holder never finished and whose lease has run out, and nothing else", async () => {
    const at = Date.parse("2026-01-01T00:06:00Z");
    const owner = await claimUsageDay("2025-12-31", at);
    expect(typeof owner).toBe("string");
    const call = mockDoc.put.mock.calls[0][0];
    expect(call.ConditionExpression).toBe("attribute_not_exists(loopId) OR (attribute_not_exists(doneAt) AND leaseUntil < :now)");
    expect(call.ExpressionAttributeValues).toEqual({ ":now": at });
    expect(call.Item).toEqual(expect.objectContaining({ tsSession: `signup_usage_day_claim#${process.env.NODE_ENV}#2025-12-31`, eventType: "signup_usage_day_claim", owner, leaseUntil: at + CLAIM_LEASE_MS }));
    expect(call.Item).not.toHaveProperty("doneAt");
  });

  it("answers null when someone holds the day, and surfaces any other failure", async () => {
    mockDoc.put.mockReturnValueOnce(failing("ConditionalCheckFailedException"));
    expect(await claimUsageDay("2025-12-31")).toBeNull();
    mockDoc.put.mockReturnValueOnce(failing("ProvisionedThroughputExceededException"));
    await expect(claimUsageDay("2025-12-31")).rejects.toThrow("x");
  });

  it("marks the day delivered only for the holder of the token", async () => {
    await finishUsageDay("2025-12-31", "token-1", 1000);
    const call = mockDoc.put.mock.calls[0][0];
    expect(call.ConditionExpression).toBe("attribute_exists(loopId) AND #owner = :owner");
    expect(call.ExpressionAttributeValues).toEqual({ ":owner": "token-1" });
    expect(call.Item).toEqual(expect.objectContaining({ owner: "token-1", doneAt: 1000 }));
  });
});

describe("the table read", () => {
  it("carries the tool name in its projection (the tool filter depends on it) and is not a consistent read", async () => {
    await reportZomaDailyUsage(now, { usage: jest.fn() });
    const params = mockDoc.query.mock.calls[0][0];
    expect(params.ProjectionExpression).toContain("dimensions.toolName");
    expect(params).not.toHaveProperty("ConsistentRead");
  });
});
