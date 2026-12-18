import { mergeSettled, readSettled, sameDecisions, settledState, SETTLED_KEY_MAX, SETTLED_MAX, SETTLED_TTL_MS, type SettledEntry } from "../lemlistSettledEvents";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const e = (k: string, o: "done" | "ignored" = "done", ageMs = 0): SettledEntry => ({ k, o, t: NOW - ageMs });
const HOUR = 60 * 60 * 1000;

describe("lemlistSettledEvents", () => {
  describe("readSettled (a stored value is never trusted)", () => {
    it("keeps well-formed entries and drops everything else: not a list, wrong shapes, bad states, bad times, empty or oversized keys", () => {
      expect(readSettled(undefined)).toEqual([]);
      expect(readSettled(null)).toEqual([]);
      expect(readSettled("act_1")).toEqual([]);
      expect(readSettled({ k: "act_1", o: "done", t: 1 })).toEqual([]);
      const good = e("act_good0001");
      expect(readSettled([
        good, null, 5, "x", [], { k: "a" }, { k: "", o: "done", t: 1 }, { k: "x".repeat(SETTLED_KEY_MAX + 1), o: "done", t: 1 }, { k: "act_1", o: "paused", t: 1 },
        { k: "act_2", o: "done", t: "1" }, { k: "act_3", o: "done", t: Number.NaN }, { k: "act_4", o: "done", t: Infinity }, { k: "act_5", o: "done", t: -1 }, { k: 7, o: "done", t: 1 },
      ])).toEqual([good]);
      expect(readSettled([{ k: "x".repeat(SETTLED_KEY_MAX), o: "ignored", t: 0 }])).toHaveLength(1);
    });

    it("returns plain copies of only the three fields (an extra field a bad write added does not travel on)", () => {
      expect(readSettled([{ k: "act_1", o: "done", t: 5, evil: "x" }])).toEqual([{ k: "act_1", o: "done", t: 5 }]);
    });
  });

  describe("mergeSettled", () => {
    it("is a union by key across the lists, oldest first", () => {
      const out = mergeSettled([[e("a", "done", 3 * HOUR)], [e("b", "ignored", HOUR)], [e("c", "done", 2 * HOUR)]], NOW);
      expect(out.map(x => x.k)).toEqual(["a", "c", "b"]);
    });

    it("prunes entries older than 72 hours and keeps one at exactly the limit", () => {
      const out = mergeSettled([[e("old", "done", SETTLED_TTL_MS + 1), e("edge", "done", SETTLED_TTL_MS), e("new", "done", HOUR)]], NOW);
      expect(out.map(x => x.k)).toEqual(["edge", "new"]);
    });

    it("the age limit is 72 hours: an entry 71 hours old is kept, one 73 hours old is not", () => {
      expect(SETTLED_TTL_MS).toBe(72 * 60 * 60 * 1000);
      expect(mergeSettled([[e("a", "done", 71 * HOUR), e("b", "done", 73 * HOUR)]], NOW).map(x => x.k)).toEqual(["a"]);
    });

    it("keeps at most 300 entries, the newest", () => {
      const many = Array.from({ length: SETTLED_MAX + 50 }, (_, i) => e(`act_${String(i).padStart(4, "0")}`, "done", (SETTLED_MAX + 50 - i) * 1000));
      const out = mergeSettled([many], NOW);
      expect(out).toHaveLength(SETTLED_MAX);
      expect(out[0].k).toBe("act_0050");
      expect(out[out.length - 1].k).toBe(`act_${String(SETTLED_MAX + 49).padStart(4, "0")}`);
      expect(SETTLED_MAX).toBe(300);
    });

    it("the bound applies to the union: two lists that are each within it can not together exceed it", () => {
      const a = Array.from({ length: 200 }, (_, i) => e(`a${i}`, "done", 10_000 + i));
      const b = Array.from({ length: 200 }, (_, i) => e(`b${i}`, "ignored", 5_000 + i));
      expect(mergeSettled([a, b], NOW)).toHaveLength(300);
    });

    it("one entry per key: the newest decision wins, and on a tie 'ignored' wins (an ignored reply must never be counted)", () => {
      expect(mergeSettled([[e("k", "done", 2 * HOUR)], [e("k", "ignored", HOUR)]], NOW)).toEqual([e("k", "ignored", HOUR)]);
      expect(mergeSettled([[e("k", "ignored", 2 * HOUR)], [e("k", "done", HOUR)]], NOW)).toEqual([e("k", "done", HOUR)]);
      expect(mergeSettled([[e("k", "done", HOUR)], [e("k", "ignored", HOUR)]], NOW)).toEqual([e("k", "ignored", HOUR)]);
      expect(mergeSettled([[e("k", "ignored", HOUR)], [e("k", "done", HOUR)]], NOW)).toEqual([e("k", "ignored", HOUR)]);
    });

    it("an entry dated far in the future is clamped to now, so it expires like any other", () => {
      const out = mergeSettled([[{ k: "future", o: "done", t: NOW + 400 * 24 * HOUR }]], NOW);
      expect(out).toEqual([{ k: "future", o: "done", t: NOW }]);
      expect(mergeSettled([[{ k: "slightly", o: "done", t: NOW + 60_000 }]], NOW)).toEqual([{ k: "slightly", o: "done", t: NOW + 60_000 }]);
    });

    it("is idempotent and drops malformed entries", () => {
      const once = mergeSettled([[e("a"), e("b", "ignored", HOUR), { k: "", o: "done", t: 1 } as SettledEntry]], NOW);
      expect(once).toHaveLength(2);
      expect(mergeSettled([once, once], NOW)).toEqual(once);
    });
  });

  it("sameDecisions compares what was decided, not when; and settledState finds the newest decision for a key", () => {
    expect(sameDecisions([e("a", "done", 1)], [e("a", "done", 999)])).toBe(true);
    expect(sameDecisions([e("a", "done")], [e("a", "ignored")])).toBe(false);
    expect(sameDecisions([e("a")], [e("a"), e("b")])).toBe(false);
    expect(sameDecisions([], [])).toBe(true);
    expect(settledState([e("a", "done", 2 * HOUR), e("a", "ignored", HOUR)], "a")).toBe("ignored");
    expect(settledState([e("a")], "b")).toBeUndefined();
    expect(settledState([], "a")).toBeUndefined();
  });
});
