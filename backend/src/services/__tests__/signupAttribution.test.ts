import { createSignupAttributionFlow, type SignupAttributionSink } from "../signupAttribution";
import type { OutboxItem, SignupOutbox } from "../signupAttributionOutbox";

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
      return [...items.values()].filter((i) => i.status === "pending" && !(i.claimedUntil && i.claimedUntil >= now())).map(({ accountId, createdAt, code, path }) => ({ accountId, createdAt, ...(path ? { path } : {}), ...(code ? { code } : {}) }));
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

function setup(over: { accept?: (items: OutboxItem[]) => string[]; ready?: boolean; maxAgeMs?: number; enabled?: () => boolean } = {}) {
  let clock = T0;
  const now = () => clock;
  const outbox = memoryOutbox(now);
  const delivered: OutboxItem[][] = [];
  const sink: SignupAttributionSink = {
    name: "test",
    maxAgeMs: over.maxAgeMs ?? 23 * 3600 * 1000,
    ready: jest.fn(async () => over.ready ?? true),
    carriedCode: jest.fn(async ({ code }) => (typeof code === "string" && code.startsWith("code.") ? code : undefined)),
    deliver: jest.fn(async (items: OutboxItem[]) => { delivered.push(items); return over.accept ? over.accept(items) : items.map((i) => i.accountId); }),
    settle: jest.fn(async () => undefined),
    toolListRead: jest.fn(async () => undefined),
  };
  const warn = jest.fn();
  const flow = createSignupAttributionFlow({ sink, outbox, now, warn, ...(over.enabled ? { enabled: over.enabled } : { enabled: () => true }) });
  return { flow, outbox, sink, delivered, warn, advance: (ms: number) => { clock += ms; } };
}
const settle = () => new Promise((r) => setImmediate(r));
const NEW = { accountId: "acc1", zoma: true, isNew: true, code: "code.llms.abc" };

// A test that fails while fake timers are on must not leave them on for the next one.
afterEach(() => { jest.useRealTimers(); });

describe("sign-up attribution queue", () => {
  it("queues a new Zoma sign-up first, sends it, and marks it sent only once C-suite took it", async () => {
    const { flow, outbox, sink, delivered } = setup();
    // What the outbox held at the moment the sink was handed the record: it is queued first, still pending, and carries the code.
    let heldWhenSent: unknown;
    (sink.deliver as jest.Mock).mockImplementationOnce(async (items: OutboxItem[]) => {
      heldWhenSent = { ...outbox.items.get("acc1") };
      delivered.push(items);
      return items.map((i) => i.accountId);
    });
    await flow.recordSignupAttribution(NEW);
    await settle();
    expect(heldWhenSent).toMatchObject({ status: "pending", code: "code.llms.abc", createdAt: iso(T0) });
    expect(delivered).toEqual([[{ accountId: "acc1", createdAt: iso(T0), code: "code.llms.abc" }]]);
    expect(outbox.items.get("acc1")?.status).toBe("sent");
  });

  it("keeps the record pending when C-suite did not take it, and never throws into registration", async () => {
    const { flow, outbox } = setup({ accept: () => [] });
    await expect(flow.recordSignupAttribution(NEW)).resolves.toBeUndefined();
    await settle();
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("ignores everything that is not a genuinely new Zoma account", async () => {
    const { flow, outbox, delivered } = setup();
    await flow.recordSignupAttribution({ ...NEW, zoma: false });
    await flow.recordSignupAttribution({ ...NEW, isNew: false });
    await settle();
    expect(outbox.items.size).toBe(0);
    expect(delivered).toEqual([]);
  });

  it("still sends, as before, when the outbox is unavailable, and says so once", async () => {
    const { flow, outbox, delivered, warn } = setup();
    outbox.failEnqueue = true;
    await flow.recordSignupAttribution(NEW);
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc2" });
    await settle();
    expect(delivered).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not hold registration up when the outbox is slow", async () => {
    jest.useFakeTimers();
    try {
      const { flow, outbox, delivered } = setup();
      outbox.enqueue = () => new Promise<boolean>(() => undefined);
      const pending = flow.recordSignupAttribution(NEW);
      await jest.advanceTimersByTimeAsync(1600);
      await pending;
      expect(delivered).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("shutdown waits for a record still being queued and sent, and for nothing longer than a few seconds", async () => {
    jest.useFakeTimers();
    try {
      const { flow, outbox, sink } = setup();
      let release!: () => void;
      const store = outbox.enqueue.bind(outbox);
      outbox.enqueue = (item) => new Promise<boolean>((resolve) => { release = () => { void store(item).then(resolve); }; });
      const recording = flow.recordSignupAttribution(NEW); // not awaited: its queue write is what shutdown must wait for
      await jest.advanceTimersByTimeAsync(10);
      let settled = false;
      const waiting = flow.settleSignupAttribution().then(() => { settled = true; });
      await jest.advanceTimersByTimeAsync(500);
      expect(settled).toBe(false); // the record is still being queued
      release();
      await jest.advanceTimersByTimeAsync(10);
      await Promise.all([recording, waiting]);
      expect(settled).toBe(true);
      expect(outbox.items.get("acc1")?.status).toBe("sent"); // queued, sent and marked before shutdown went on
      expect(sink.settle).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("names the failure by its code, and speaks again when the same kind returns after a success", async () => {
    const { flow, outbox, warn } = setup();
    outbox.enqueue = async () => { throw Object.assign(new Error("x"), { code: "AccessDeniedException" }); };
    await flow.recordSignupAttribution(NEW);
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc9" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("AccessDeniedException");
    outbox.enqueue = async () => true;
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc10" });
    outbox.enqueue = async () => { throw new Error("again"); };
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc11" });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("a record delivered but not marked sent is said once and left to be sent again", async () => {
    const { flow, outbox, warn } = setup();
    outbox.markSent = async () => { throw new Error("denied"); };
    await flow.recordSignupAttribution(NEW);
    await settle();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not be marked sent"));
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("stores no code when the visitor brought none, or one the sink rejects", async () => {
    const { flow, outbox } = setup();
    await flow.recordSignupAttribution({ accountId: "acc3", zoma: true, isNew: true, code: "private@example.test" });
    expect(outbox.items.get("acc3")).not.toHaveProperty("code");
  });
});

describe("sign-up attribution switches and limits", () => {
  it("does nothing at all while switched off, and nothing is queued", async () => {
    const { flow, outbox, sink, advance } = setup({ enabled: () => false });
    await flow.recordSignupAttribution(NEW);
    advance(10 * 60 * 1000);
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 0 });
    expect(outbox.items.size).toBe(0);
    expect(sink.deliver).not.toHaveBeenCalled();
  });

  it("gives up at the age its sink allows, not at a figure of ours", async () => {
    const { flow, outbox, advance, delivered } = setup({ accept: () => [], maxAgeMs: 60 * 60 * 1000 });
    await flow.recordSignupAttribution(NEW);
    await settle();
    delivered.length = 0;
    advance(61 * 60 * 1000);
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 1 });
    expect(outbox.items.get("acc1")?.status).toBe("expired");
    expect(delivered).toEqual([]);
  });

  it("names the sink in what it logs, and logs no account id", async () => {
    const { flow, outbox, warn } = setup();
    outbox.enqueue = async () => { throw new Error("denied"); };
    await flow.recordSignupAttribution(NEW);
    expect(warn.mock.calls[0][0]).toContain("[signup-attribution:test]");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("acc1");
  });
});

describe("sign-up attribution when the sink or the services around it misbehave", () => {
  it("queues a sign-up even when the sink cannot start, says so once, and queues the next one the same way", async () => {
    const { flow, outbox, sink, warn } = setup({ accept: () => [] }); // a sink that cannot start accepts nothing
    (sink.carriedCode as jest.Mock).mockRejectedValue(Object.assign(new Error("cannot import"), { code: "ERR_MODULE_NOT_FOUND" }));
    await flow.recordSignupAttribution(NEW);
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc2" });
    expect(outbox.items.get("acc1")).toMatchObject({ status: "pending", createdAt: iso(T0) });
    expect(outbox.items.get("acc1")).toMatchObject({ code: "code.llms.abc" }); // the code from the request body is kept
    expect(outbox.items.has("acc2")).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("ERR_MODULE_NOT_FOUND");
    // the sink works again: the next sign-up carries its code, and a later failure is said again
    (sink.carriedCode as jest.Mock).mockImplementation(async ({ code }) => code);
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc3" });
    expect(outbox.items.get("acc3")).toMatchObject({ code: "code.llms.abc" });
    (sink.carriedCode as jest.Mock).mockRejectedValue(new Error("again"));
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc4" });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("keeps the code a sign-up brought in its request when the sink cannot start, and drops one that is not a safe token", async () => {
    const { flow, outbox, sink } = setup({ accept: () => [] });
    (sink.carriedCode as jest.Mock).mockRejectedValue(new Error("cannot import"));
    await flow.recordSignupAttribution({ ...NEW, accountId: "a1", code: "code.llms.abc" });
    await flow.recordSignupAttribution({ ...NEW, accountId: "a2", code: "private@example.test" });
    expect(outbox.items.get("a1")).toMatchObject({ code: "code.llms.abc" });
    expect(outbox.items.get("a2")).not.toHaveProperty("code");
  });

  it("gives up and logs a record that is too old even while the sink is not ready, and leaves a young one waiting", async () => {
    const { flow, outbox, sink, warn, advance } = setup({ ready: false, accept: () => [], maxAgeMs: 60 * 60 * 1000 });
    await flow.recordSignupAttribution(NEW);
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc2" });
    await flow.recordSignupAttribution({ ...NEW, accountId: "acc3" });
    advance(61 * 60 * 1000);
    outbox.items.get("acc2")!.createdAt = iso(T0 + 61 * 60 * 1000 - 30 * 1000); // only 30 seconds old
    outbox.items.get("acc3")!.createdAt = iso(T0 + 61 * 60 * 1000 - 5 * 60 * 1000); // 5 minutes old: would be claimed and sent if the sink were ready
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 1 });
    expect(outbox.items.get("acc1")?.status).toBe("expired");
    expect(outbox.items.get("acc2")?.status).toBe("pending");
    expect(outbox.items.get("acc3")?.status).toBe("pending");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("given up"));
    expect(sink.deliver).toHaveBeenCalledTimes(3); // only the three first tries, made at sign-up; the recovery pass sent nothing
  });

  it("says once why a sink is not ready when it fails to answer, and still gives up old records", async () => {
    const { flow, outbox, sink, warn, advance } = setup({ accept: () => [], maxAgeMs: 60 * 60 * 1000 });
    (sink.ready as jest.Mock).mockRejectedValue(Object.assign(new Error("cannot import"), { code: "ERR_MODULE_NOT_FOUND" }));
    await flow.recordSignupAttribution(NEW);
    advance(61 * 60 * 1000);
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 1 });
    await flow.recoverSignupAttribution();
    const said = () => warn.mock.calls.map((c) => c[0] as string).filter((l) => l.includes("not ready"));
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain("ERR_MODULE_NOT_FOUND");
    expect(outbox.items.get("acc1")?.status).toBe("expired");
    // it works for a while, then fails again: said again
    (sink.ready as jest.Mock).mockResolvedValueOnce(true);
    await flow.recoverSignupAttribution();
    expect(said()).toHaveLength(1);
    await flow.recoverSignupAttribution();
    expect(said()).toHaveLength(2);
  });

  it("shutdown waits for a record that is still waiting for its code to be read", async () => {
    jest.useFakeTimers();
    const { flow, outbox, sink } = setup();
    let release!: () => void;
    (sink.carriedCode as jest.Mock).mockImplementation(() => new Promise((resolve) => { release = () => resolve("code.llms.abc"); }));
    const recording = flow.recordSignupAttribution(NEW);
    await jest.advanceTimersByTimeAsync(10);
    let settled = false;
    const waiting = flow.settleSignupAttribution().then(() => { settled = true; });
    await jest.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);
    release();
    await jest.advanceTimersByTimeAsync(10);
    await Promise.all([recording, waiting]);
    expect(outbox.items.get("acc1")?.status).toBe("sent");
  });

  it("marks only the records it offered, whatever else a sink says it accepted", async () => {
    const { flow, outbox } = setup({ accept: (items) => [...items.map((i) => i.accountId), "never-offered"] });
    outbox.items.set("never-offered", { accountId: "never-offered", createdAt: iso(T0), status: "pending" });
    await flow.recordSignupAttribution(NEW);
    await settle();
    expect(outbox.items.get("acc1")?.status).toBe("sent");
    expect(outbox.items.get("never-offered")?.status).toBe("pending");
  });

  it("tells a timeout from a denial in the log", async () => {
    jest.useFakeTimers();
    const { flow, outbox, warn } = setup();
    outbox.enqueue = () => new Promise(() => undefined);
    const recording = flow.recordSignupAttribution(NEW);
    await jest.advanceTimersByTimeAsync(1600);
    await recording;
    expect(warn.mock.calls[0][0]).toContain("TimeoutError");
  });

  it("a record delivered in a recovery pass but not marked sent is reported as that, not as an unreadable outbox", async () => {
    const { flow, outbox, warn, advance } = setup({ accept: (items) => (warnOnce ? [] : items.map((i) => i.accountId)) });
    let warnOnce = true;
    await flow.recordSignupAttribution(NEW);
    await settle();
    warnOnce = false;
    outbox.markSent = async () => { throw new Error("denied"); };
    advance(10 * 60 * 1000);
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 1, expired: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not be marked sent"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("could not be read or sent"));
  });
});

describe("sign-up attribution recovery", () => {
  it("sends what a deploy or an outage left behind, with its code, and marks it sent", async () => {
    const { flow, outbox, delivered, advance } = setup({ accept: () => [] });
    await flow.recordSignupAttribution(NEW);
    await settle();
    outbox.items.get("acc1")!.claimedUntil = undefined;
    advance(10 * 60 * 1000);
    delivered.length = 0;
    const next = setup(); // a new server: same table contents, working platform
    next.outbox.items.set("acc1", { ...outbox.items.get("acc1")! });
    next.advance(10 * 60 * 1000);
    expect(await next.flow.recoverSignupAttribution()).toEqual({ delivered: 1, expired: 0 });
    expect(next.delivered[0]).toEqual([{ accountId: "acc1", createdAt: iso(T0), code: "code.llms.abc" }]);
    expect(next.outbox.items.get("acc1")?.status).toBe("sent");
  });

  it("leaves a record alone while the request that made it is still sending it", async () => {
    const { flow, outbox, delivered, advance } = setup({ accept: () => [] });
    await flow.recordSignupAttribution(NEW);
    await settle();
    delivered.length = 0;
    advance(60_000);
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 0 });
    expect(delivered).toEqual([]);
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("gives up on a record too old for the kit, and says so", async () => {
    const { flow, outbox, advance, warn, delivered } = setup({ accept: () => [] });
    await flow.recordSignupAttribution(NEW);
    await settle();
    advance(23 * 3600 * 1000 + 60_000);
    delivered.length = 0;
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 1 });
    expect(outbox.items.get("acc1")?.status).toBe("expired");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("given up"));
    expect(delivered).toEqual([]);
  });

  it("does nothing until the sink is set up, so the records wait", async () => {
    const { flow, outbox, sink, advance } = setup({ accept: () => [], ready: false });
    await flow.recordSignupAttribution(NEW);
    await settle();
    advance(10 * 60 * 1000);
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 0 });
    expect(sink.deliver).toHaveBeenCalledTimes(1); // only the first try, at sign-up
    expect(outbox.items.get("acc1")?.status).toBe("pending");
  });

  it("two servers cannot both take the same record, and one pass at a time runs on each", async () => {
    const a = setup({ accept: () => [] });
    await a.flow.recordSignupAttribution(NEW);
    await settle();
    a.advance(10 * 60 * 1000);
    const b = createSignupAttributionFlow({ sink: a.sink, outbox: a.outbox, now: () => T0 + 10 * 60 * 1000, warn: jest.fn(), enabled: () => true });
    a.delivered.length = 0;
    (a.sink.deliver as jest.Mock).mockImplementation(async (items: OutboxItem[]) => { a.delivered.push(items); return items.map((i) => i.accountId); });
    const [first, second] = await Promise.all([a.flow.recoverSignupAttribution(), b.recoverSignupAttribution()]);
    expect(first.delivered + second.delivered).toBe(1);
    expect(a.delivered).toHaveLength(1);
  });

  it("a pass that hangs is let go, so the next one can run", async () => {
    jest.useFakeTimers();
    try {
      const { flow, outbox, sink, advance } = setup({ accept: () => [] });
      await flow.recordSignupAttribution(NEW);
      await jest.advanceTimersByTimeAsync(10);
      advance(10 * 60 * 1000);
      let hang = true;
      const realDue = outbox.due.bind(outbox);
      outbox.due = () => (hang ? new Promise(() => undefined) : realDue());
      const stuck = flow.recoverSignupAttribution();
      await jest.advanceTimersByTimeAsync(4 * 60 * 1000 + 100);
      expect(await stuck).toEqual({ delivered: 0, expired: 0 });
      hang = false;
      (sink.deliver as jest.Mock).mockImplementation(async (items: OutboxItem[]) => items.map((i) => i.accountId));
      expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 1, expired: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it("a failure reading the outbox is said once and costs the next pass nothing", async () => {
    const { flow, outbox, warn } = setup();
    outbox.due = async () => { throw new Error("denied"); };
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 0 });
    expect(await flow.recoverSignupAttribution()).toEqual({ delivered: 0, expired: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("the on/off switch", () => {
  it("is on when SIGNUP_ATTRIBUTION_ENABLED is not set, and off for false, 0 or off", async () => {
    const before = process.env.SIGNUP_ATTRIBUTION_ENABLED;
    try {
      for (const [value, calls] of [[undefined, 1], ["false", 0], ["0", 0], ["off", 0], ["true", 1]] as const) {
        if (value === undefined) delete process.env.SIGNUP_ATTRIBUTION_ENABLED; else process.env.SIGNUP_ATTRIBUTION_ENABLED = value;
        const sink = { name: "t", maxAgeMs: 1, ready: async () => true, carriedCode: async () => undefined, deliver: async () => [], settle: async () => undefined, toolListRead: jest.fn(async () => undefined) } as SignupAttributionSink;
        await createSignupAttributionFlow({ sink, outbox: memoryOutbox(() => 0) }).recordToolListRead();
        expect((sink.toolListRead as jest.Mock).mock.calls.length).toBe(calls);
      }
    } finally {
      if (before === undefined) delete process.env.SIGNUP_ATTRIBUTION_ENABLED; else process.env.SIGNUP_ATTRIBUTION_ENABLED = before;
    }
  });
});

describe("sign-up path and tool list reads", () => {
  it("carries how the person signed up from the sign-up, through the outbox, to the sink", async () => {
    const { flow, outbox, delivered } = setup();
    await flow.recordSignupAttribution({ ...NEW, accountId: "m1", path: "mcp" });
    await flow.recordSignupAttribution({ ...NEW, accountId: "w1", path: "web" });
    await flow.recordSignupAttribution({ ...NEW, accountId: "n1" });
    await settle();
    expect(outbox.items.get("m1")).toMatchObject({ path: "mcp", status: "sent" });
    expect(outbox.items.get("w1")).not.toHaveProperty("path");
    expect(outbox.items.get("n1")).not.toHaveProperty("path");
    expect(delivered.flat().find((i) => i.accountId === "m1")).toMatchObject({ path: "mcp" });
  });

  it("keeps the path when a record is sent again by the recovery pass", async () => {
    const { flow, outbox, delivered, advance } = setup({ accept: () => [] });
    await flow.recordSignupAttribution({ ...NEW, accountId: "m2", path: "mcp" });
    await settle();
    expect(outbox.items.get("m2")?.status).toBe("pending");
    advance(3 * 60 * 1000);
    await flow.recoverSignupAttribution();
    expect(delivered[delivered.length - 1]).toEqual([expect.objectContaining({ accountId: "m2", path: "mcp" })]);
  });

  it("passes a tool list read to the sink, with the request headers", async () => {
    const { flow, sink } = setup();
    await flow.recordToolListRead({ "user-agent": "x" });
    expect(sink.toolListRead).toHaveBeenCalledWith({ headers: { "user-agent": "x" } });
  });

  it("does nothing for a read when switched off, or when the service does not count reads", async () => {
    const off = setup({ enabled: () => false });
    await off.flow.recordToolListRead();
    expect(off.sink.toolListRead).not.toHaveBeenCalled();
    const none = setup();
    delete (none.sink as { toolListRead?: unknown }).toolListRead;
    await expect(none.flow.recordToolListRead()).resolves.toBeUndefined();
  });

  it("never throws into the tool list, and says so once while it keeps failing", async () => {
    const { flow, sink, warn } = setup();
    (sink.toolListRead as jest.Mock).mockRejectedValue(new Error("cannot import"));
    await expect(flow.recordToolListRead()).resolves.toBeUndefined();
    await expect(flow.recordToolListRead()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("tool list");
  });
});


it("forwards one key issuance and fails open without logging error details", async () => {
  const { sink, flow, warn } = setup();
  const liveKey = jest.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new TypeError("private detail"));
  sink.liveKey = liveKey;
  const event = { accountId: "acc1", keyId: "key-id" };
  await flow.recordSignupLiveKey(event);
  expect(liveKey).toHaveBeenCalledTimes(1);
  expect(liveKey).toHaveBeenCalledWith(event);
  await expect(flow.recordSignupLiveKey(event)).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledWith("[signup-attribution:test] a key issuance could not be reported (key issuance itself is unaffected) (TypeError)");
});

it("says a key-report failure once: a skipped key (not Zoma, no secrets) does not re-arm the warning, a reported one does", async () => {
  const { sink, flow, warn } = setup();
  const liveKey = jest.fn()
    .mockRejectedValueOnce(new TypeError("a")).mockResolvedValueOnce(false).mockRejectedValueOnce(new TypeError("b")) // fail, skip, fail
    .mockResolvedValueOnce(true).mockRejectedValueOnce(new TypeError("c")); // reported, fail
  sink.liveKey = liveKey;
  const event = { accountId: "acc1", keyId: "key-id" };
  for (let i = 0; i < 5; i++) await flow.recordSignupLiveKey(event);
  expect(warn.mock.calls.filter(([line]) => String(line).includes("key issuance could not be reported")).length).toBe(2);
});

