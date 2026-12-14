import { readFileSync } from "fs";
import { join } from "path";
import { lemlistEnv, lemlistSettingsReady, loadLemlistSettings } from "../lemlistSettings";
import { lemlistEnabled, lemlistPushEnabled } from "../lemlistFlags";

describe("the Lemlist settings secret", () => {
  const saved = { ...process.env };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    delete process.env.LEMLIST_PUSH_ENABLED;
    delete process.env.LEMLIST_MARKER_SECRET;
    process.env.LEMLIST_SECRET_NAME = "test/Lemlist";
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    await loadLemlistSettings(async () => "{}", async () => true); // clear what a test loaded
    process.env = { ...saved };
    warn.mockRestore();
  });
  const exists = async () => true;

  it("switches on from the secret, a boolean or a string", async () => {
    await loadLemlistSettings(async () => JSON.stringify({ LEMLIST_INTEGRATION_ENABLED: true, LEMLIST_PUSH_ENABLED: "true", LEMLIST_MARKER_SECRET: " s3cret ", OTHER: "x" }), exists);
    expect(lemlistEnabled()).toBe(true);
    expect(lemlistPushEnabled()).toBe(true);
    expect(lemlistEnv().LEMLIST_MARKER_SECRET).toBe("s3cret");
  });

  it("the secret wins over the environment, so it can switch off without a deploy", async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = "true";
    process.env.LEMLIST_PUSH_ENABLED = "true";
    await loadLemlistSettings(async () => JSON.stringify({ LEMLIST_PUSH_ENABLED: "false" }), exists);
    expect(lemlistEnabled()).toBe(true);
    expect(lemlistPushEnabled()).toBe(false);
  });

  it("stays off when the secret is missing, unreadable or not JSON, and never logs its content", async () => {
    await loadLemlistSettings(async () => { throw new Error("denied"); }, exists);
    await loadLemlistSettings(async () => "LEMLIST_INTEGRATION_ENABLED=true topsecret", exists);
    await loadLemlistSettings(async () => { throw new Error("must not be read"); }, async () => false);
    expect(lemlistEnabled()).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("topsecret");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("keeps the last values when a later read fails", async () => {
    await loadLemlistSettings(async () => JSON.stringify({ LEMLIST_INTEGRATION_ENABLED: "true" }), exists);
    await loadLemlistSettings(async () => { throw new Error("throttled"); }, exists);
    expect(lemlistEnabled()).toBe(true);
  });

  it("reads nothing outside production unless a secret is named", async () => {
    delete process.env.LEMLIST_SECRET_NAME;
    const read = jest.fn();
    await loadLemlistSettings(read, exists);
    expect(read).not.toHaveBeenCalled();
  });

  it("is ready at once when nothing started a refresh", async () => {
    await expect(lemlistSettingsReady()).resolves.toBeUndefined();
  });

  it.each(["server.ts", "workers/generateMarketingResponseWorker.ts"])("%s starts the refresh: each process has its own copy of the values", file => {
    expect(readFileSync(join(__dirname, "../..", file), "utf8")).toContain("startLemlistSettingsRefresh()");
  });

  it("gives up on a stalled read after three seconds, so startup is not held", async () => {
    jest.useFakeTimers();
    const done = loadLemlistSettings(() => new Promise<string>(() => {}), exists);
    await jest.advanceTimersByTimeAsync(3_000);
    await expect(done).resolves.toBe(false);
    jest.useRealTimers();
  });

  it("retries soon until the first successful read, then only on the normal refresh", async () => {
    jest.useFakeTimers();
    await jest.isolateModulesAsync(async () => {
      const { startLemlistSettingsRefresh } = await import("../lemlistSettings");
      const load = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
      await startLemlistSettingsRefresh(load);
      await jest.advanceTimersByTimeAsync(5_000);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(load).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(load).toHaveBeenCalledTimes(3);
    });
    jest.useRealTimers();
  });
});
