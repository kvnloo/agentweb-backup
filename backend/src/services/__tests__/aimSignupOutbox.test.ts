import { AimSignupOutbox, AIM_SIGNUP_OUTBOX_TABLE, AIM_SIGNUP_OUTBOX_TABLE_SPEC } from "../aimSignupOutbox";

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
  return { db: { put: call("put"), update: call("update"), scan: call("scan") } as any, calls };
}

describe("AimSignupOutbox", () => {
  it("is keyed by account, billed per request, and named like its siblings", () => {
    expect(AIM_SIGNUP_OUTBOX_TABLE_SPEC).toMatchObject({
      TableName: AIM_SIGNUP_OUTBOX_TABLE,
      KeySchema: [{ AttributeName: "accountId", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
    });
    expect(AIM_SIGNUP_OUTBOX_TABLE).toMatch(/AW-AimSignupOutbox$/);
  });

  it("queues a sign-up as pending, once, with a three-day expiry and only the code it carried", async () => {
    const { db, calls } = fakeDb();
    const box = new AimSignupOutbox(db, "T", () => NOW);
    expect(await box.enqueue({ accountId: "a1", createdAt: "2026-12-15T09:59:00.000Z", code: "aim1.llms.x" })).toBe(true);
    expect(await box.enqueue({ accountId: "a2", createdAt: "2026-12-15T09:59:30.000Z" })).toBe(true);
    expect(calls[0].params).toMatchObject({
      TableName: "T",
      ConditionExpression: "attribute_not_exists(accountId)",
      Item: { accountId: "a1", status: "pending", code: "aim1.llms.x", tries: 0, ttl: NOW / 1000 + 3 * 24 * 3600 },
    });
    expect(calls[1].params.Item).not.toHaveProperty("code");
  });

  it("says false for a sign-up already queued, and lets every other failure through", async () => {
    const { db } = fakeDb([failure("ConditionalCheckFailedException"), failure("ResourceNotFoundException")]);
    const box = new AimSignupOutbox(db, "T", () => NOW);
    expect(await box.enqueue({ accountId: "a1", createdAt: "x" })).toBe(false);
    await expect(box.enqueue({ accountId: "a1", createdAt: "x" })).rejects.toMatchObject({ code: "ResourceNotFoundException" });
  });

  it("lists pending items nobody holds a lease on, oldest first, across pages, and skips malformed rows", async () => {
    const { db, calls } = fakeDb([
      { Items: [{ accountId: "b", createdAt: "2026-12-15T09:00:00.000Z", code: "c1" }, { accountId: 5, createdAt: "x" }], LastEvaluatedKey: { accountId: "b" } },
      { Items: [{ accountId: "a", createdAt: "2026-12-15T08:00:00.000Z" }] },
    ]);
    const due = await new AimSignupOutbox(db, "T", () => NOW).due();
    expect(due).toEqual([{ accountId: "a", createdAt: "2026-12-15T08:00:00.000Z" }, { accountId: "b", createdAt: "2026-12-15T09:00:00.000Z", code: "c1" }]);
    expect(calls[0].params).toMatchObject({
      FilterExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
      ExpressionAttributeValues: { ":pending": "pending", ":now": NOW },
    });
    expect(calls[1].params.ExclusiveStartKey).toEqual({ accountId: "b" });
  });

  it("takes a lease only while the item is pending and nobody else holds one", async () => {
    const { db, calls } = fakeDb([{}, failure("ConditionalCheckFailedException")]);
    const box = new AimSignupOutbox(db, "T", () => NOW);
    expect(await box.claim("a1", 300_000)).toBe(true);
    expect(await box.claim("a1", 300_000)).toBe(false);
    expect(calls[0].params).toMatchObject({
      ConditionExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
      ExpressionAttributeValues: { ":until": NOW + 300_000, ":now": NOW },
    });
  });

  it("marks sent and expired only from pending, drops the lease, and ignores an item another server already finished", async () => {
    const { db, calls } = fakeDb([{}, failure("ConditionalCheckFailedException"), {}, failure("InternalServerError")]);
    const box = new AimSignupOutbox(db, "T", () => NOW);
    await box.markSent(["a1", "a2"]);
    await box.markExpired("a3");
    expect(calls.map((c) => [c.params.Key.accountId, c.params.ExpressionAttributeValues[":status"]])).toEqual([["a1", "sent"], ["a2", "sent"], ["a3", "expired"]]);
    expect(calls[0].params).toMatchObject({ UpdateExpression: "SET #s = :status, sentAt = :at REMOVE claimedUntil", ConditionExpression: "#s = :pending" });
    await expect(box.markSent(["a4"])).rejects.toMatchObject({ code: "InternalServerError" });
  });
});
