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
