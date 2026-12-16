import { createCsuiteSink, startOnceUnlessItFails, type CsuiteRuntime } from "../signupAttributionCsuite";

const runtime = (over: Partial<CsuiteRuntime> = {}): CsuiteRuntime => ({
  carriedCode: jest.fn(() => "code-1"),
  deliverSignups: jest.fn(async (items) => items.map((i) => i.accountId)),
  recordLiveKey: jest.fn(),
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
    expect(rt.deliverSignups).toHaveBeenCalledWith(items, expect.any(Function));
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


describe("signup receipts and key issuance", () => {
  const accountId = "account-123";
  const codeId = "c_0123456789abcdef";
  const keyId = "bee00000-26d0-4011-84e6-760a099e8840";
  const item = { accountId, createdAt: "2026-12-16T00:00:00.000Z", path: "mcp" as const };

  it.each([codeId, null, "not-a-code-id"])("stores only the returned code id or null (%s)", async (result) => {
    const rt = runtime({ deliverSignups: async ([entry], keep) => { await keep(entry, result); return [entry.accountId]; } });
    const db = { updateUser: jest.fn(), getUserByIdConsistent: jest.fn() };
    const sink = createCsuiteSink(async () => rt, db);
    expect(await sink.deliver([item])).toEqual([accountId]);
    expect(db.updateUser).toHaveBeenCalledTimes(1);
    expect(db.updateUser).toHaveBeenCalledWith(accountId, { zomaSignupReceipt: { path: "mcp", codeId: result === codeId ? codeId : null } }, expect.objectContaining({ condition: expect.anything() }));
  });

  it("allows replays without replacing the first receipt, but surfaces storage outages", async () => {
    const rt = runtime({ deliverSignups: async ([entry], keep) => { await keep(entry, null); return [entry.accountId]; } });
    const db = { updateUser: jest.fn().mockRejectedValueOnce({ code: "ConditionalCheckFailedException" }).mockRejectedValueOnce(new Error("offline")), getUserByIdConsistent: jest.fn() };
    const sink = createCsuiteSink(async () => rt, db);
    await expect(sink.deliver([item])).resolves.toEqual([accountId]);
    await expect(sink.deliver([item])).rejects.toThrow("offline");
  });

  it("reports one persisted key id for a signup account, not historical or other accounts or credential material", async () => {
    const rt = runtime();
    const db = { updateUser: jest.fn(), getUserByIdConsistent: jest.fn()
      .mockResolvedValueOnce({ userId: accountId })
      .mockResolvedValueOnce({ userId: "other", zomaSignupReceipt: { path: "mcp", codeId } })
      .mockResolvedValue({ userId: accountId, zomaSignupReceipt: { path: "web", codeId } }) };
    const sink = createCsuiteSink(async () => rt, db);
    for (const id of ["sk_x", "rk_x", "pk_x", "aw_x", "hasSecret", "hasToken", "hasBearer", "x".repeat(65), "key\n"]) {
      await sink.liveKey!({ accountId, keyId: id });
    }
    expect(db.getUserByIdConsistent).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) await sink.liveKey!({ accountId, keyId });
    expect(rt.recordLiveKey).toHaveBeenCalledTimes(1);
    expect(rt.recordLiveKey).toHaveBeenCalledWith({ accountId, keyId, path: "web", origin: "new", signupCodeId: codeId });
  });
});
