import { createCsuiteSink, startOnceUnlessItFails, type CsuiteRuntime } from "../signupAttributionCsuite";

const runtime = (over: Partial<CsuiteRuntime> = {}): CsuiteRuntime => ({
  carriedCode: jest.fn(() => "code-1"),
  deliverSignups: jest.fn(async (items) => items.map((i) => i.accountId)),
  deliveryReady: jest.fn(() => true),
  toolListRead: jest.fn(),
  signupSendsSettled: jest.fn(async () => undefined),
  ...over,
});

describe("the C-suite sink", () => {
  it("passes everything through to the kit wrapper and loads it only when first used", async () => {
    const rt = runtime();
    const load = jest.fn(async () => rt);
    const sink = createCsuiteSink(load);
    expect(sink.name).toBe("csuite");
    expect(load).not.toHaveBeenCalled();
    expect(await sink.ready()).toBe(true);
    expect(await sink.carriedCode({ code: "x", cookies: "y" })).toBe("code-1");
    expect(rt.carriedCode).toHaveBeenCalledWith({ code: "x", cookies: "y" });
    expect(await sink.deliver([{ accountId: "a1", createdAt: "t" }])).toEqual(["a1"]);
    await sink.settle();
    expect(rt.signupSendsSettled).toHaveBeenCalledTimes(1);
  });

  it("passes records with their path to the kit, and a tool list read with its headers", async () => {
    const rt = runtime();
    const sink = createCsuiteSink(async () => rt);
    const items = [{ accountId: "a1", createdAt: "t", path: "mcp" as const }];
    await sink.deliver(items);
    expect(rt.deliverSignups).toHaveBeenCalledWith(items);
    await sink.toolListRead!({ headers: { h: "1" } });
    expect(rt.toolListRead).toHaveBeenCalledWith({ h: "1" });
  });

  it("gives records up an hour before the kit would refuse them", () => {
    expect(createCsuiteSink(async () => runtime()).maxAgeMs).toBe(23 * 3600 * 1000);
  });

  it("shutdown does not load the kit just to wait for nothing", async () => {
    const load = jest.fn(async () => runtime());
    await createCsuiteSink(load).settle();
    expect(load).not.toHaveBeenCalled();
  });

  it("a kit that will not load is an error for the flow to catch, not something swallowed here", async () => {
    const sink = createCsuiteSink(async () => { throw new Error("cannot import"); });
    await expect(sink.ready()).rejects.toThrow("cannot import");
  });
});

describe("starting the kit wrapper", () => {
  it("is done once when it works, and tried again when it failed", async () => {
    const start = jest.fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValue("ready");
    const get = startOnceUnlessItFails(start);
    await expect(get()).rejects.toThrow("transient");
    await Promise.resolve(); // the failed start is forgotten
    expect(await get()).toBe("ready");
    expect(await get()).toBe("ready");
    expect(start).toHaveBeenCalledTimes(2);
  });
});
