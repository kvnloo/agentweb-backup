import { createZomaSignupFlow, type AimRuntime } from "../csuiteSignup";
import type { OutboxItem, SignupOutbox } from "../aimSignupOutbox";

const T0 = Date.parse("2026-12-15T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** An in-memory outbox with the same rules as the table: one item per account, a lease, pending -> sent / expired. */
function memoryOutbox(now: () => number) {
  const items = new Map<string, OutboxItem & { status: string; claimedUntil?: number }>();
  const box: SignupOutbox & { items: typeof items; failEnqueue?: boolean } = {
    items,
    async enqueue(item) {
      if (box.failEnqueue) throw new Error("table missing");
      if (items.has(item.accountId)) return false;
      items.set(item.accountId, { ...item, status: "pending" });
      return true;
    },
    async due() {
      return [...items.values()].filter((i) => i.status === "pending" && !(i.claimedUntil && i.claimedUntil >= now())).map(({ accountId, createdAt, code }) => ({ accountId, createdAt, ...(code ? { code } : {}) }));
    },
    async claim(accountId, leaseMs) {
      const i = items.get(accountId);
      if (!i || i.status !== "pending" || (i.claimedUntil && i.claimedUntil >= now())) return false;
      i.claimedUntil = now() + leaseMs;
      return true;
    },
    async markSent(ids) { for (const id of ids) { const i = items.get(id); if (i?.status === "pending") i.status = "sent"; } },
    async markExpired(id) { const i = items.get(id); if (i?.status === "pending") i.status = "expired"; },
  };
  return box;
}

function setup(over: { accept?: (items: OutboxItem[]) => string[]; ready?: boolean } = {}) {
  let clock = T0;
  const now = () => clock;
  const outbox = memoryOutbox(now);
  const delivered: OutboxItem[][] = [];
  const runtime: AimRuntime = {
    carriedCode: jest.fn(({ code }) => (typeof code === "string" && code.startsWith("aim1.") ? code : undefined)),
    deliverSignups: jest.fn(async (items: OutboxItem[]) => { delivered.push(items); return over.accept ? over.accept(items) : items.map((i) => i.accountId); }),
    deliveryReady: jest.fn(() => over.ready ?? true),
    signupSendsSettled: jest.fn(async () => undefined),
  };
  const warn = jest.fn();
  const flow = createZomaSignupFlow({ loadRuntime: async () => runtime, outbox, now, warn });
  return { flow, outbox, runtime, delivered, warn, advance: (ms: number) => { clock += ms; } };
}
const settle = () => new Promise((r) => setImmediate(r));
const NEW = { accountId: "acc1", zoma: true, isNew: true, code: "aim1.llms.abc" };

describe("Zoma sign-up queue", () => {
  it("queues a new Zoma sign-up first, sends it, and marks it sent only once C-suite took it", async () => {
    const { flow, outbox, delivered } = setup();
    await flow.recordZomaSignup(NEW);
    expect(outbox.items.get("acc1")).toMatchObject({ status: "pending", code: "aim1.llms.abc", createdAt: iso(T0) });
    await settle();
    expect(delivered).toEqual([[{ accountId: "acc1", createdAt: iso(T0), code: "aim1.llms.abc" }]]);
    expect(outbox.items.get("acc1")?.status).toBe("sent");
  });

  it("keeps the record pending when C-suite did not take it, and never throws into registration", async () => {
    const { flow, outbox } = setup({ accept: () => [] });
    await expect(flow.recordZomaSignup(NEW)).resolves.toBeUndefined();
    await settle();
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("ignores everything that is not a genuinely new Zoma account", async () => {
    const { flow, outbox, delivered } = setup();
    await flow.recordZomaSignup({ ...NEW, zoma: false });
    await flow.recordZomaSignup({ ...NEW, isNew: false });
    await settle();
    expect(outbox.items.size).toBe(0);
    expect(delivered).toEqual([]);
  });

  it("still sends, as before, when the outbox is unavailable, and says so once", async () => {
    const { flow, outbox, delivered, warn } = setup();
    outbox.failEnqueue = true;
    await flow.recordZomaSignup(NEW);
    await flow.recordZomaSignup({ ...NEW, accountId: "acc2" });
    await settle();
    expect(delivered).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not hold registration up when the outbox is slow", async () => {
    jest.useFakeTimers();
    try {
      const { flow, outbox, delivered } = setup();
      outbox.enqueue = () => new Promise<boolean>(() => undefined);
      const pending = flow.recordZomaSignup(NEW);
      await jest.advanceTimersByTimeAsync(1600);
      await pending;
      expect(delivered).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("stores no code when the visitor brought none, or one the kit rejects", async () => {
    const { flow, outbox } = setup();
    await flow.recordZomaSignup({ accountId: "acc3", zoma: true, isNew: true, code: "private@example.test" });
    expect(outbox.items.get("acc3")).not.toHaveProperty("code");
  });
});

describe("Zoma sign-up recovery", () => {
  it("sends what a deploy or an outage left behind, with its code, and marks it sent", async () => {
    const { flow, outbox, delivered, advance } = setup({ accept: () => [] });
    await flow.recordZomaSignup(NEW);
    await settle();
    outbox.items.get("acc1")!.claimedUntil = undefined;
    advance(10 * 60 * 1000);
    delivered.length = 0;
    const next = setup(); // a new server: same table contents, working platform
    next.outbox.items.set("acc1", { ...outbox.items.get("acc1")! });
    next.advance(10 * 60 * 1000);
    expect(await next.flow.recoverZomaSignups()).toEqual({ delivered: 1, expired: 0 });
    expect(next.delivered[0]).toEqual([{ accountId: "acc1", createdAt: iso(T0), code: "aim1.llms.abc" }]);
    expect(next.outbox.items.get("acc1")?.status).toBe("sent");
  });

  it("leaves a record alone while the request that made it is still sending it", async () => {
    const { flow, outbox, delivered, advance } = setup({ accept: () => [] });
    await flow.recordZomaSignup(NEW);
    await settle();
    delivered.length = 0;
    advance(60_000);
    expect(await flow.recoverZomaSignups()).toEqual({ delivered: 0, expired: 0 });
    expect(delivered).toEqual([]);
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("gives up on a record too old for the kit, and says so", async () => {
    const { flow, outbox, advance, warn, delivered } = setup({ accept: () => [] });
    await flow.recordZomaSignup(NEW);
    await settle();
    advance(23 * 3600 * 1000 + 60_000);
    delivered.length = 0;
    expect(await flow.recoverZomaSignups()).toEqual({ delivered: 0, expired: 1 });
    expect(outbox.items.get("acc1")?.status).toBe("expired");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("given up"));
    expect(delivered).toEqual([]);
  });

  it("does nothing until a connection key is set, so the records wait", async () => {
    const { flow, outbox, runtime, advance } = setup({ accept: () => [], ready: false });
    await flow.recordZomaSignup(NEW);
    await settle();
    advance(10 * 60 * 1000);
    expect(await flow.recoverZomaSignups()).toEqual({ delivered: 0, expired: 0 });
    expect(runtime.deliverSignups).toHaveBeenCalledTimes(1); // only the first try, at sign-up
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("two servers cannot both take the same record, and one pass at a time runs on each", async () => {
    const a = setup({ accept: () => [] });
    await a.flow.recordZomaSignup(NEW);
    await settle();
    a.advance(10 * 60 * 1000);
    const b = createZomaSignupFlow({ loadRuntime: async () => a.runtime, outbox: a.outbox, now: () => T0 + 10 * 60 * 1000, warn: jest.fn() });
    a.delivered.length = 0;
    (a.runtime.deliverSignups as jest.Mock).mockImplementation(async (items: OutboxItem[]) => { a.delivered.push(items); return items.map((i) => i.accountId); });
    const [first, second] = await Promise.all([a.flow.recoverZomaSignups(), b.recoverZomaSignups()]);
    expect(first.delivered + second.delivered).toBe(1);
    expect(a.delivered).toHaveLength(1);
  });

  it("a failure reading the outbox is said once and costs the next pass nothing", async () => {
    const { flow, outbox, warn } = setup();
    outbox.due = async () => { throw new Error("denied"); };
    expect(await flow.recoverZomaSignups()).toEqual({ delivered: 0, expired: 0 });
    expect(await flow.recoverZomaSignups()).toEqual({ delivered: 0, expired: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
