import { pollLemlistAccount } from "../lemlistEventPoll";
import { LEMLIST_EVENT_TYPES } from "../lemlistEvents";

const row = (id: string, type = "emailsReplied") => ({ _id: id, type, leadEmail: "a@x.com", campaignId: "cam_abcd1234", text: "yes please" });

describe("pollLemlistAccount", () => {
  it("reads every subscribed type since the given time and hands parsed events to the handler as polled", async () => {
    const listActivities = jest.fn(async (type: string, _minDate: string, _offset: number, _limit: number) => (type === "emailsReplied" ? [row("act_r0000001"), { _id: "act_ooo00001", type: "outOfOffice", leadEmail: "a@x.com" }] as Record<string, unknown>[] : []));
    const handle = jest.fn(async () => ({ matched: 1, changed: 1, duplicates: 0 }));
    const since = new Date("2026-12-09T08:00:00.000Z");
    const r = await pollLemlistAccount({ listActivities, handle, log: () => undefined }, { since });
    expect(listActivities.mock.calls.map(c => c[0])).toEqual([...LEMLIST_EVENT_TYPES]);
    expect(listActivities.mock.calls[0][1]).toBe("2026-12-09T08:00:00.000Z");
    expect(handle).toHaveBeenCalledTimes(1);
    expect((handle.mock.calls[0] as any[])[0]).toMatchObject({ eventKey: "act_r0000001", polled: true });
    expect(r).toEqual({ read: 2, handled: 1, changed: 1, failed: 0 });
  });

  it("pages until a short page, and never hands the same activity twice", async () => {
    const full = Array.from({ length: 100 }, (_, i) => row(`act_${String(i).padStart(8, "0")}`));
    const listActivities = jest.fn(async (type: string, _d: string, offset: number) => (type !== "emailsReplied" ? [] : offset === 0 ? full : [row("act_00000000")]));
    const handle = jest.fn(async () => ({ matched: 0, changed: 0, duplicates: 0 }));
    await pollLemlistAccount({ listActivities, handle, log: () => undefined }, { since: new Date() });
    expect(listActivities.mock.calls.filter(c => c[0] === "emailsReplied").map(c => c[2])).toEqual([0, 100]);
    expect(handle).toHaveBeenCalledTimes(100);
  });

  it("says so when a type fills every page it may read (a backlog the run could not finish), and stays quiet otherwise", async () => {
    let n = 0;
    const full = () => Array.from({ length: 100 }, () => row(`act_${String(n++).padStart(8, "0")}`));
    const listActivities = jest.fn(async (type: string) => (type === "emailsReplied" ? full() : type === "emailsBounced" ? [row("act_b0000001", "emailsBounced")] : []));
    const handle = jest.fn(async () => ({ matched: 0, changed: 0, duplicates: 0 }));
    const logs: string[] = [];
    await pollLemlistAccount({ listActivities, handle, log: l => logs.push(l) }, { since: new Date() });
    expect(listActivities.mock.calls.filter(c => c[0] === "emailsReplied")).toHaveLength(10);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/emailsReplied: read the maximum 1000 activities \(10 pages\)/);
  });

  it("does not claim truncation when the last page it was allowed to read is the short one", async () => {
    let n = 0;
    const listActivities = jest.fn(async (type: string, _d: string, offset: number) => {
      if (type !== "emailsReplied") return [];
      return Array.from({ length: offset < 900 ? 100 : 7 }, () => row(`act_${String(n++).padStart(8, "0")}`));
    });
    const logs: string[] = [];
    await pollLemlistAccount({ listActivities, handle: jest.fn(async () => ({ matched: 0, changed: 0, duplicates: 0 })), log: l => logs.push(l) }, { since: new Date() });
    expect(listActivities.mock.calls.filter(c => c[0] === "emailsReplied")).toHaveLength(10);
    expect(logs).toEqual([]);
  });

  it("a reply recorded but not stopped in every campaign is counted as failed and reported at error level, and the pass carries on", async () => {
    const listActivities = jest.fn(async (type: string) => (type === "emailsReplied" ? [row("act_r0000001"), row("act_r0000002"), row("act_r0000003")] : []));
    const handle = jest.fn()
      .mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 0, stopFailures: 1 })
      .mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, keyUnavailable: true })
      .mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 1, stopFailures: 0 });
    const infos: string[] = [];
    const errors: string[] = [];
    const r = await pollLemlistAccount({ listActivities, handle, log: l => infos.push(l), error: l => errors.push(l) }, { since: new Date() });
    expect(r).toEqual({ read: 3, handled: 3, changed: 3, failed: 2 });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("act_r0000001");
    expect(errors[0]).toContain("failed=1");
    expect(errors[1]).toContain("key unavailable");
    expect(errors.join("\n")).not.toContain("act_r0000003");
    expect(infos).toEqual([]);
  });

  it("read failures and handler exceptions also go to the error logger", async () => {
    const listActivities = jest.fn(async (type: string) => { if (type === "emailsBounced") throw new Error("400 bad type"); return type === "emailsReplied" ? [row("act_r0000001")] : []; });
    const handle = jest.fn().mockRejectedValue(new Error("db down"));
    const infos: string[] = [];
    const errors: string[] = [];
    await pollLemlistAccount({ listActivities, handle, log: l => infos.push(l), error: l => errors.push(l) }, { since: new Date() });
    expect(errors.some(l => l.includes("reading emailsBounced failed"))).toBe(true);
    expect(errors.some(l => l.includes("act_r0000001 failed: db down"))).toBe(true);
    expect(infos).toEqual([]);
  });

  it("an activity id or an error text with line breaks cannot forge a poll log line", async () => {
    const listActivities = jest.fn(async (type: string) => (type === "emailsReplied" ? [row("act_evil\n[LemlistPoll] FORGED"), row("act_ok00001")] : type === "emailsBounced" ? (() => { throw new Error("bad\n[LemlistPoll] FORGED2"); })() : []));
    const handle = jest.fn()
      .mockRejectedValueOnce(new Error("db\n[LemlistPoll] FORGED3"))
      .mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0, stopFailures: 1 });
    const errors: string[] = [];
    await pollLemlistAccount({ listActivities: listActivities as any, handle, log: () => undefined, error: l => errors.push(l) }, { since: new Date() });
    expect(errors.length).toBeGreaterThanOrEqual(3);
    for (const line of errors) { expect(line).not.toMatch(/[\r\n]/); expect(line.startsWith("[LemlistPoll]")).toBe(true); }
  });

  it("one failing event does not stop the others", async () => {
    const listActivities = jest.fn(async (type: string) => (type === "emailsReplied" ? [row("act_r0000001"), row("act_r0000002")] : []));
    const handle = jest.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce({ matched: 1, changed: 1, duplicates: 0 });
    const logs: string[] = [];
    const r = await pollLemlistAccount({ listActivities, handle, log: l => logs.push(l) }, { since: new Date() });
    expect(r).toMatchObject({ handled: 1, failed: 1 });
    expect(logs[0]).toContain("act_r0000001");
  });

  it("a type Lemlist refuses does not stop the other types", async () => {
    const listActivities = jest.fn(async (type: string) => { if (type === "emailsReplied") throw new Error("400 bad type"); return type === "emailsBounced" ? [row("act_b0000001", "emailsBounced")] : []; });
    const handle = jest.fn(async () => ({ matched: 1, changed: 1, duplicates: 0 }));
    const r = await pollLemlistAccount({ listActivities, handle, log: () => undefined }, { since: new Date() });
    expect(r).toMatchObject({ handled: 1, failed: 1 });
  });

  it("a rejected key aborts the connection's pass so the caller can flag it", async () => {
    const listActivities = jest.fn(async () => { throw Object.assign(new Error("401"), { status: 401 }); });
    await expect(pollLemlistAccount({ listActivities, handle: jest.fn(), log: () => undefined }, { since: new Date() })).rejects.toMatchObject({ status: 401 });
    expect(listActivities).toHaveBeenCalledTimes(1);
  });
});
