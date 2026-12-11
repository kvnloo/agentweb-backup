/**
 * The durable memory of replies that were already settled, kept on the connection's own connected-account record (`config.recentEvents`), so that it
 * survives a restart and is shared by every instance. Pure: reading, merging, pruning and bounding. The storage calls are in lemlistConnection.ts.
 *
 * Why it exists: a reply is settled when its stop completed with no failure ("done") or when it was dropped as an auto-reply or an out-of-office
 * ("ignored"). Remembering that only in one process means that, after a deploy or on another instance, the hourly poll reads the same activity back and
 *   - counts a reply that was an auto-reply (the poll's rows carry no subject or text, so the wording filter cannot see it again), and
 *   - pauses a lead AGAIN that the customer had resumed by hand in Lemlist.
 * Both are wrong in the direction that matters (an auto-reply must not count; a person's decision to resume must stand).
 *
 * Bounded so the record stays small: at most SETTLED_MAX entries, none older than SETTLED_TTL_MS (the poll looks back two hours, so three days is a
 * wide margin). Entries are merged as a UNION by event key, never replaced, so two instances writing at once do not lose each other's entries.
 */

export type SettledState = "done" | "ignored";

/** One settled reply: `k` its Lemlist activity id, `o` what was decided, `t` when (epoch ms). Short names: the record is stored on the user's item. */
export interface SettledEntry {
  k: string;
  o: SettledState;
  t: number;
}

export const SETTLED_MAX = 300;
export const SETTLED_TTL_MS = 72 * 60 * 60 * 1000;
export const SETTLED_KEY_MAX = 120;
/** An entry dated further ahead than this is clamped to now: a wrong clock must not make a record that never expires. */
const FUTURE_SLACK_MS = 5 * 60 * 1000;

const isState = (v: unknown): v is SettledState => v === "done" || v === "ignored";

/** The entries of a stored value, keeping only well-formed ones. Whatever is stored there (an old record has none, a bad write could be anything) is never trusted. */
export function readSettled(stored: unknown): SettledEntry[] {
  if (!Array.isArray(stored)) return [];
  const out: SettledEntry[] = [];
  for (const e of stored) {
    if (!e || typeof e !== "object") continue;
    const { k, o, t } = e as { k?: unknown; o?: unknown; t?: unknown };
    if (typeof k !== "string" || k.length === 0 || k.length > SETTLED_KEY_MAX || !isState(o) || typeof t !== "number" || !Number.isFinite(t) || t < 0) continue;
    out.push({ k, o, t });
  }
  return out;
}

/**
 * The union of several lists: well-formed entries only, none older than the TTL, one entry per key (the newest decision wins; on a tie "ignored" wins,
 * because an ignored reply must never be counted), the newest SETTLED_MAX kept, oldest first. Pure and idempotent: merging a result with itself changes nothing.
 */
export function mergeSettled(lists: ReadonlyArray<ReadonlyArray<SettledEntry>>, nowMs: number): SettledEntry[] {
  const byKey = new Map<string, SettledEntry>();
  for (const list of lists) {
    for (const raw of readSettled(list)) {
      const e = raw.t > nowMs + FUTURE_SLACK_MS ? { ...raw, t: nowMs } : raw;
      if (e.t < nowMs - SETTLED_TTL_MS) continue;
      const have = byKey.get(e.k);
      if (!have || e.t > have.t || (e.t === have.t && e.o === "ignored")) byKey.set(e.k, e);
    }
  }
  return [...byKey.values()].sort((a, b) => a.t - b.t || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0)).slice(-SETTLED_MAX);
}

/** True when two lists hold the same decisions (the time of an entry is not part of it), so a write that would change nothing can be skipped. */
export function sameDecisions(a: ReadonlyArray<SettledEntry>, b: ReadonlyArray<SettledEntry>): boolean {
  if (a.length !== b.length) return false;
  const byKey = new Map(a.map(e => [e.k, e.o]));
  return b.every(e => byKey.get(e.k) === e.o);
}

/** The decision recorded for an event key, or undefined. */
export function settledState(entries: ReadonlyArray<SettledEntry>, eventKey: string): SettledState | undefined {
  let found: SettledEntry | undefined;
  for (const e of entries) if (e.k === eventKey && (!found || e.t >= found.t)) found = e;
  return found?.o;
}
