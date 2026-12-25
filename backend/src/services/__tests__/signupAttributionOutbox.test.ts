import { SignupAttributionOutbox, SIGNUP_ATTRIBUTION_OUTBOX_TABLE, SIGNUP_ATTRIBUTION_OUTBOX_TABLE_SPEC } from "../signupAttributionOutbox";

const NOW = Date.parse("2026-12-15T10:00:00.000Z");
const failure = (code: string) => Object.assign(new Error(code), { code });

/** A DocumentClient whose calls answer from a queue; every call's params are kept. */
function fakeDb(answers: Array<unknown | Error> = []) {
  const calls: Array<{ op: string; params: any }> = [];
  const call = (op: string) => (params: any) => ({
    promise: async () => {
      calls.push({ op, params });
      const next = answers.length ? answers.shift() : {};
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { db: { put: call("put"), update: call("update"), query: call("query") } as any, calls };
}

describe("SignupAttributionOutbox", () => {
  it("is keyed by one partition and the account, billed per request, and named like its siblings", () => {
    expect(SIGNUP_ATTRIBUTION_OUTBOX_TABLE_SPEC).toMatchObject({
      TableName: SIGNUP_ATTRIBUTION_OUTBOX_TABLE,
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "accountId", KeyType: "RANGE" }],
      BillingMode: "PAY_PER_REQUEST",
    });
    expect(SIGNUP_ATTRIBUTION_OUTBOX_TABLE).toMatch(/AW-SignupAttributionOutbox$/);
  });

  it("queues a sign-up as pending, once, with a three-day expiry and only the code it carried", async () => {
    const { db, calls } = fakeDb();
    const box = new SignupAttributionOutbox(db, "T", () => NOW);
    expect(await box.enqueue({ accountId: "a1", createdAt: "2026-12-15T09:59:00.000Z", code: "aim1.llms.x" })).toBe(true);
    expect(await box.enqueue({ accountId: "a2", createdAt: "2026-12-15T09:59:30.000Z" })).toBe(true);
    expect(calls[0].params).toMatchObject({
      TableName: "T",
      ConditionExpression: "attribute_not_exists(accountId)",
      Item: { pk: "signups", accountId: "a1", status: "pending", code: "aim1.llms.x", tries: 0, ttl: NOW / 1000 + 3 * 24 * 3600 },
    });
    expect(calls[1].params.Item).not.toHaveProperty("code");
  });

  it("stores how the person signed up only for an MCP sign-up, under a name DynamoDB does not reserve", async () => {
    const { db, calls } = fakeDb();
    const box = new SignupAttributionOutbox(db, "T", () => NOW);
    await box.enqueue({ accountId: "m1", createdAt: "2026-12-15T09:59:00.000Z", path: "mcp" });
    await box.enqueue({ accountId: "w1", createdAt: "2026-12-15T09:59:00.000Z", path: "web" });
    expect(calls[0].params.Item).toMatchObject({ signupPath: "mcp" });
    expect(calls[0].params.Item).not.toHaveProperty("path");
    expect(calls[1].params.Item).not.toHaveProperty("signupPath");
  });

  it("keeps who picked the product, and gives it back; absent when nobody said", async () => {
    const { db, calls } = fakeDb([{}, {}, { Items: [{ accountId: "a1", createdAt: "2026-12-15T09:59:00.000Z", choice: "searched" }, { accountId: "a2", createdAt: "2026-12-15T09:59:30.000Z" }] }]);
    const box = new SignupAttributionOutbox(db, "T", () => NOW);
    await box.enqueue({ accountId: "a1", createdAt: "2026-12-15T09:59:00.000Z", choice: "searched" });
    await box.enqueue({ accountId: "a2", createdAt: "2026-12-15T09:59:30.000Z" });
    expect(calls[0].params.Item.choice).toBe("searched");
    expect(calls[1].params.Item).not.toHaveProperty("choice");
    expect((await box.due()).map((i) => i.choice)).toEqual(["searched", undefined]);
  });

  it("says false for a sign-up already queued, and lets every other failure through", async () => {
    const { db } = fakeDb([failure("ConditionalCheckFailedException"), failure("ResourceNotFoundException")]);
    const box = new SignupAttributionOutbox(db, "T", () => NOW);
    expect(await box.enqueue({ accountId: "a1", createdAt: "x" })).toBe(false);
    await expect(box.enqueue({ accountId: "a1", createdAt: "x" })).rejects.toMatchObject({ code: "ResourceNotFoundException" });
  });

  it("lists pending items nobody holds a lease on, oldest first, with a Query (never a Scan), across pages, and skips malformed rows", async () => {
    const { db, calls } = fakeDb([
      { Items: [{ accountId: "b", createdAt: "2026-12-15T09:00:00.000Z", code: "c1" }, { accountId: 5, createdAt: "x" }], LastEvaluatedKey: { accountId: "b" } },
      { Items: [{ accountId: "a", createdAt: "2026-12-15T08:00:00.000Z", signupPath: "mcp" }] },
    ]);
    const due = await new SignupAttributionOutbox(db, "T", () => NOW).due();
    expect(due).toEqual([{ accountId: "a", createdAt: "2026-12-15T08:00:00.000Z", path: "mcp" }, { accountId: "b", createdAt: "2026-12-15T09:00:00.000Z", code: "c1" }]);
    expect(calls[0]).toMatchObject({ op: "query" });
    expect(calls[0].params).toMatchObject({
      KeyConditionExpression: "pk = :pk",
      FilterExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
      ExpressionAttributeValues: { ":pk": "signups", ":pending": "pending", ":now": NOW },
    });
    expect(calls[1].params.ExclusiveStartKey).toEqual({ accountId: "b" });
  });

  it("says so when there are more pages than one pass reads", async () => {
    const warn = jest.fn();
    const pages = Array.from({ length: 20 }, () => ({ Items: [], LastEvaluatedKey: { accountId: "z" } }));
    const { db } = fakeDb(pages);
    await new SignupAttributionOutbox(db, "T", () => NOW, warn).due();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("more records than one pass reads"));
  });

  it("takes a lease only while the item is pending and nobody else holds one", async () => {
    const { db, calls } = fakeDb([{}, failure("ConditionalCheckFailedException")]);
    const box = new SignupAttributionOutbox(db, "T", () => NOW);
    expect(await box.claim("a1", 300_000)).toBe(true);
    expect(await box.claim("a1", 300_000)).toBe(false);
    expect(calls[0].params).toMatchObject({
      Key: { pk: "signups", accountId: "a1" },
      ConditionExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
      ExpressionAttributeValues: { ":until": NOW + 300_000, ":now": NOW },
    });
  });

  it("marks sent and expired only from pending, drops the lease, and ignores an item another server already finished", async () => {
    const { db, calls } = fakeDb([{}, failure("ConditionalCheckFailedException"), {}, failure("InternalServerError")]);
    const box = new SignupAttributionOutbox(db, "T", () => NOW);
    await box.markSent(["a1", "a2"]);
    await box.markExpired("a3");
    expect(calls.map((c) => [c.params.Key.accountId, c.params.ExpressionAttributeValues[":status"]])).toEqual([["a1", "sent"], ["a2", "sent"], ["a3", "expired"]]);
    expect(calls[0].params).toMatchObject({
      Key: { pk: "signups", accountId: "a1" },
      UpdateExpression: "SET #s = :status, sentAt = :at, #t = :ttl REMOVE claimedUntil",
      ConditionExpression: "#s = :pending",
      ExpressionAttributeNames: { "#s": "status", "#t": "ttl" },
      ExpressionAttributeValues: { ":ttl": NOW / 1000 + 3600 }, // a sent item is kept an hour more
    });
    expect(calls[2].params.UpdateExpression).toBe("SET #s = :status, expiredAt = :at REMOVE claimedUntil"); // a given-up one keeps its three days
    await expect(box.markSent(["a4"])).rejects.toMatchObject({ code: "InternalServerError" });
  });
});
