import { createCsuiteSink, startOnceUnlessItFails, LIVE_KEY_REPORT_CAP, type CsuiteRuntime } from "../signupAttributionCsuite";

const runtime = (over: Partial<CsuiteRuntime> = {}): CsuiteRuntime => ({
  carriedCode: jest.fn(() => "code-1"),
  deliverSignups: jest.fn(async (items) => items.map((i) => i.accountId)),
  recordLiveKey: jest.fn(),
  liveKeyReady: jest.fn(() => true),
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

  it("allows replays without replacing the first receipt; a storage outage is said once and never fails or delays the report", async () => {
    const rt = runtime({ deliverSignups: async ([entry], keep) => { await keep(entry, null); return [entry.accountId]; } });
    const db = { updateUser: jest.fn().mockRejectedValueOnce({ code: "ConditionalCheckFailedException" }).mockRejectedValue(new Error("offline")), getUserByIdConsistent: jest.fn() };
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const sink = createCsuiteSink(async () => rt, db);
    await expect(sink.deliver([item])).resolves.toEqual([accountId]);
    await expect(sink.deliver([item])).resolves.toEqual([accountId]);
    await expect(sink.deliver([item])).resolves.toEqual([accountId]);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("receipt could not be kept")).length).toBe(1);
    warn.mockRestore();
  });

  it("tries again briefly when the new account is not readable yet (the user index lags behind a fresh sign-up)", async () => {
    const rt = runtime({ deliverSignups: async ([entry], keep) => { await keep(entry, codeId); return [entry.accountId]; } });
    const db = { updateUser: jest.fn().mockRejectedValueOnce(new Error("User with ID 'x' not found or has no email.")).mockRejectedValueOnce(new Error("User with ID 'x' not found or has no email.")).mockResolvedValue(undefined), getUserByIdConsistent: jest.fn() };
    const sink = createCsuiteSink(async () => rt, db);
    await expect(sink.deliver([item])).resolves.toEqual([accountId]);
    expect(db.updateUser).toHaveBeenCalledTimes(3);
  });

  const withReceipt = (over: Record<string, unknown> = {}) => ({ userId: accountId, zomaSignupReceipt: { path: "web", codeId }, ...over });

  it("reports a persisted key id for a Zoma sign-up account only: not other accounts, historical accounts, or credential material", async () => {
    const rt = runtime();
    const db = { updateUser: jest.fn(), getUserByIdConsistent: jest.fn()
      .mockResolvedValueOnce({ userId: accountId })
      .mockResolvedValueOnce({ userId: "other", zomaSignupReceipt: { path: "mcp", codeId } })
      .mockResolvedValue(withReceipt()) };
    const sink = createCsuiteSink(async () => rt, db);
    const outcomes: unknown[] = [];
    for (const id of ["sk_x", "rk_x", "pk_x", "aw_x", "hasSecret", "hasToken", "hasBearer", "x".repeat(65), "key\n"]) outcomes.push(await sink.liveKey!({ accountId, keyId: id }));
    expect(db.getUserByIdConsistent).not.toHaveBeenCalled();
    expect(outcomes.every((o) => o === false)).toBe(true);
    outcomes.length = 0;
    for (let i = 0; i < 3; i++) outcomes.push(await sink.liveKey!({ accountId, keyId }));
    expect(outcomes).toEqual([false, false, true]);
    expect(rt.recordLiveKey).toHaveBeenCalledTimes(1);
    expect(rt.recordLiveKey).toHaveBeenCalledWith({ accountId, keyId, path: "web", origin: "new", signupCodeId: codeId });
  });

  it("reports at most LIVE_KEY_REPORT_CAP keys per account: the slot is claimed first, on the count that was read, so a loop or a race cannot report more", async () => {
    const rt = runtime();
    const db = { updateUser: jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce({ code: "ConditionalCheckFailedException" }), getUserByIdConsistent: jest.fn().mockResolvedValue(withReceipt({ zomaLiveKeysReported: 2 })) };
    const sink = createCsuiteSink(async () => rt, db);
    expect(await sink.liveKey!({ accountId, keyId })).toBe(true);
    expect(db.updateUser).toHaveBeenCalledWith(accountId, { zomaLiveKeysReported: 3 }, expect.objectContaining({ condition: expect.objectContaining({ expression: expect.stringContaining("attribute_not_exists(#n) OR #n = :n"), values: { ":owner": accountId, ":n": 2 } }) }));
    expect(await sink.liveKey!({ accountId, keyId: "another-key" })).toBe(false); // someone else took the slot first
    expect(rt.recordLiveKey).toHaveBeenCalledTimes(1);
    db.getUserByIdConsistent.mockResolvedValue(withReceipt({ zomaLiveKeysReported: LIVE_KEY_REPORT_CAP }));
    expect(await sink.liveKey!({ accountId, keyId: "yet-another" })).toBe(false);
    expect(rt.recordLiveKey).toHaveBeenCalledTimes(1);
  });

  it("does nothing, with no database read, when the kit is off or its secrets are not set (production today has no key secret)", async () => {
    const rt = runtime({ liveKeyReady: jest.fn(() => false) });
    const db = { updateUser: jest.fn(), getUserByIdConsistent: jest.fn() };
    const sink = createCsuiteSink(async () => rt, db);
    expect(await sink.liveKey!({ accountId, keyId })).toBe(false);
    expect(db.getUserByIdConsistent).not.toHaveBeenCalled();
    expect(rt.recordLiveKey).not.toHaveBeenCalled();
  });

  it("reports a first connection as new with the sign-up's code, any later one as existing, and one of an older account as existing", async () => {
    const rt = runtime();
    const db = { updateUser: jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce({ code: "ConditionalCheckFailedException" }), getUserByIdConsistent: jest.fn().mockResolvedValue(withReceipt()) };
    const sink = createCsuiteSink(async () => rt, db);
    await sink.connection!({ accountId, keyId: "conn_1" });
    await sink.connection!({ accountId, keyId: "conn_2" });
    db.getUserByIdConsistent.mockResolvedValue({ userId: accountId });
    await sink.connection!({ accountId, keyId: "conn_3" });
    expect(db.updateUser).toHaveBeenCalledTimes(2);
    expect((rt.recordLiveKey as jest.Mock).mock.calls.map(([c]) => c)).toEqual([
      { accountId, keyId: "conn_1", path: "mcp", origin: "new", signupCodeId: codeId },
      { accountId, keyId: "conn_2", path: "mcp", origin: "existing", signupCodeId: codeId },
      { accountId, keyId: "conn_3", path: "mcp", origin: "existing", signupCodeId: null },
    ]);
  });

  it("a connection does nothing when the kit is off", async () => {
    const rt = runtime({ liveKeyReady: jest.fn(() => false) });
    const db = { updateUser: jest.fn(), getUserByIdConsistent: jest.fn() };
    expect(await createCsuiteSink(async () => rt, db).connection!({ accountId, keyId: "conn_1" })).toBe(false);
    expect(db.getUserByIdConsistent).not.toHaveBeenCalled();
  });

  it("gives the claims back when the report keeps failing, so the next connection is still the new one", async () => {
    const rt = runtime({ recordLiveKey: jest.fn().mockRejectedValue(new Error("disk")) });
    const db = { updateUser: jest.fn().mockResolvedValue(undefined), getUserByIdConsistent: jest.fn().mockResolvedValue(withReceipt()) };
    const sink = createCsuiteSink(async () => rt, db);
    await expect(sink.connection!({ accountId, keyId: "conn_1", firstDevice: true })).rejects.toThrow("disk");
    expect(rt.recordLiveKey).toHaveBeenCalledTimes(3);
    expect(db.updateUser).toHaveBeenLastCalledWith(accountId, { zomaDeviceConnectionReportedAt: null, zomaFirstConnectionReportedAt: null });
    (rt.recordLiveKey as jest.Mock).mockResolvedValue(undefined);
    await sink.connection!({ accountId, keyId: "conn_1", firstDevice: true });
    expect(rt.recordLiveKey).toHaveBeenLastCalledWith(expect.objectContaining({ keyId: "conn_1", origin: "new" }));
  });

  it("reports a device setup once per account", async () => {
    const rt = runtime();
    const db = { updateUser: jest.fn().mockRejectedValue({ code: "ConditionalCheckFailedException" }), getUserByIdConsistent: jest.fn().mockResolvedValue(withReceipt()) };
    expect(await createCsuiteSink(async () => rt, db).connection!({ accountId, keyId: "conn_1", firstDevice: true })).toBe(false);
    expect(rt.recordLiveKey).not.toHaveBeenCalled();
  });
});
