/**
 * Per-mailbox pacing: which mailbox a send counts against, the gap between sends, and the slot claim (a compare-and-swap that holds across sequences
 * sharing a mailbox and across backend instances racing on one slot).
 */
import {
  claimSendSlot, dynamoPacingStore, MIN_GAP_MS, pacingGapMs, pacingTarget, peekSendSlot, WORKER_TICK_MS, type PacingStore,
} from '../dripSendPacing';
import type { CrmSender } from '../crmSenderTypes';

/** An in-memory store with DynamoDB's conditional-write semantics; `beforeSwap` lets a test interleave another instance between read and write. */
function memoryStore(beforeSwap?: () => Promise<void> | void) {
  const rows = new Map<string, number>();
  const store: PacingStore & { rows: Map<string, number> } = {
    rows,
    async read(u, k) { return rows.has(`${u}|${k}`) ? rows.get(`${u}|${k}`)! : null; },
    async swap(u, k, expected, next) {
      await beforeSwap?.();
      const cur = rows.has(`${u}|${k}`) ? rows.get(`${u}|${k}`)! : null;
      if (cur !== expected) return false;
      rows.set(`${u}|${k}`, next);
      return true;
    },
  };
  return store;
}

const gmail = (over: Partial<CrmSender>): CrmSender => ({ id: 'g1', email: 'a@acme.io', fromName: 'A', senderProvider: 'gmail', connectedAccountId: 'acc-1', ...over } as CrmSender);
const HOUR = 3600e3;

describe('pacingTarget', () => {
  it('every entry of one mailbox shares one key (smallest id) and the strictest limit', () => {
    const a = gmail({ id: 'z9', dailyLimit: 40 });
    const b = gmail({ id: 'b2', email: 'A@acme.io', connectedAccountId: 'acc-1', dailyLimit: 25 });
    const other = gmail({ id: 'a0', email: 'other@acme.io', connectedAccountId: 'acc-2', dailyLimit: 1 });
    expect(pacingTarget(a, [a, b, other])).toEqual({ key: 'mailbox:b2', dailyLimit: 25, mailbox: true });
  });
  it('a Resend sender is paced per entry', () => {
    const r = { id: 'r1', email: 'x@acme.io', fromName: 'X', senderProvider: 'resend', dailyLimit: 100 } as CrmSender;
    expect(pacingTarget(r, [r])).toEqual({ key: 'sender:r1', dailyLimit: 100, mailbox: false });
  });
  it('a sender missing from the list still has a key and its own limit', () => {
    const a = gmail({ id: 'g7', dailyLimit: 10 });
    expect(pacingTarget(a, [])).toEqual({ key: 'mailbox:g7', dailyLimit: 10, mailbox: true });
  });
});

describe('pacingGapMs', () => {
  const nineToFive = { startHour: 9, endHour: 17 };
  it('spreads the limit over the window', () => {
    expect(pacingGapMs(nineToFive, { dailyLimit: 32, mailbox: true })).toBe(15 * 60e3);
  });
  it('a mailbox with no limit is paced as 50 a day; a Resend sender with none is not paced', () => {
    expect(pacingGapMs(nineToFive, { dailyLimit: null, mailbox: true })).toBe(Math.floor((8 * HOUR) / 50));
    expect(pacingGapMs(nineToFive, { dailyLimit: null, mailbox: false })).toBeNull();
  });
  it('daily cap 0 → not paced (the send path refuses it; no slot is used)', () => {
    expect(pacingGapMs(nineToFive, { dailyLimit: 0, mailbox: true })).toBeNull();
  });
  it('clamped to at least a minute and at most the window', () => {
    expect(pacingGapMs(nineToFive, { dailyLimit: 100000, mailbox: true })).toBe(MIN_GAP_MS);
    expect(pacingGapMs({ startHour: 0, endHour: 24 }, { dailyLimit: 1, mailbox: true })).toBe(24 * HOUR);
  });
});

describe('claimSendSlot', () => {
  const T = Date.parse('2026-12-21T15:00:00Z');
  const mid = () => 0.5; // no jitter

  it('first claim takes the slot and sets the next one a gap later; a second claim is refused until then', async () => {
    const s = memoryStore();
    const gap = 15 * 60e3;
    expect(await claimSendSlot(s, 'u', 'k', gap, T, mid)).toEqual({ ok: true, nextSlotAt: T + gap });
    expect(await claimSendSlot(s, 'u', 'k', gap, T + 1000, mid)).toEqual({ ok: false, retryAt: T + gap });
    expect(await peekSendSlot(s, 'u', 'k', T + 1000)).toBe(T + gap);
    expect(await claimSendSlot(s, 'u', 'k', gap, T + gap, mid)).toEqual({ ok: true, nextSlotAt: T + 2 * gap });
    expect(await peekSendSlot(s, 'u', 'k', T + 3 * gap)).toBeNull();
  });

  it('jitter keeps each gap within ±20%', async () => {
    const s = memoryStore();
    const lo = await claimSendSlot(s, 'u', 'a', 1000 * 60, T, () => 0);
    const hi = await claimSendSlot(s, 'u', 'b', 1000 * 60, T, () => 0.999999);
    expect((lo as any).nextSlotAt - T).toBe(48_000);
    expect((hi as any).nextSlotAt - T).toBeGreaterThan(71_000);
    expect((hi as any).nextSlotAt - T).toBeLessThanOrEqual(72_000);
  });

  it('an idle mailbox does not save up slots: after a long pause at most one pass is credited (next slot = now − TICK + gap)', async () => {
    const s = memoryStore();
    s.rows.set('u|k', T - 24 * HOUR);
    expect(await claimSendSlot(s, 'u', 'k', 15 * 60e3, T, mid)).toEqual({ ok: true, nextSlotAt: T - WORKER_TICK_MS + 15 * 60e3 });
    expect((await claimSendSlot(s, 'u', 'k', 15 * 60e3, T, mid)).ok).toBe(false); // one send, not a burst
  });

  it('a slot that freed between two passes is measured from when it freed, not from the pass that found it', async () => {
    const s = memoryStore();
    s.rows.set('u|k', T - 3 * 60e3); // freed 3 minutes before this pass
    expect(await claimSendSlot(s, 'u', 'k', 10 * 60e3, T, mid)).toEqual({ ok: true, nextSlotAt: T - 3 * 60e3 + 10 * 60e3 });
  });

  it('a gap shorter than a worker pass sends about TICK/gap per pass, not one, and not more', async () => {
    const s = memoryStore();
    const gap = 60e3; // 1 minute
    s.rows.set('u|k', T - HOUR);
    let sent = 0;
    for (let i = 0; i < 20; i++) if ((await claimSendSlot(s, 'u', 'k', gap, T, mid)).ok) sent++;
    expect(sent).toBe(WORKER_TICK_MS / gap + 1); // the slots of the last pass's length, plus the one due now
  });

  it('a raised limit applies from the next slot: a slot further ahead than one current gap is brought forward to now + gap', async () => {
    const s = memoryStore();
    s.rows.set('u|k', T + 9 * HOUR); // set while the limit was 1 a day
    expect(await claimSendSlot(s, 'u', 'k', 10 * 60e3, T, mid)).toEqual({ ok: false, retryAt: T + 10 * 60e3 });
    expect(s.rows.get('u|k')).toBe(T + 10 * 60e3);
    expect(await peekSendSlot(s, 'u', 'k', T)).toBe(T + 10 * 60e3);
    s.rows.set('u|k', T + 9 * HOUR);
    expect(await peekSendSlot(s, 'u', 'k', T, 10 * 60e3)).toBe(T + 10 * 60e3); // the cheap look applies the same cap
    s.rows.set('u|k', T + 11 * 60e3); // within one jittered gap: kept
    expect(await claimSendSlot(s, 'u', 'k', 10 * 60e3, T, mid)).toEqual({ ok: false, retryAt: T + 11 * 60e3 });
  });

  it('two instances racing on one free slot: exactly one wins, the other is told when it frees', async () => {
    let interleaved = false;
    let s!: ReturnType<typeof memoryStore>;
    // Instance B reads the same free slot, then instance A's write lands between B's read and B's write.
    s = memoryStore(async () => {
      if (!interleaved) {
        interleaved = true;
        await claimSendSlot({ read: s.read, swap: (u, k, e, n) => { const cur = s.rows.get(`${u}|${k}`) ?? null; if (cur !== e) return Promise.resolve(false); s.rows.set(`${u}|${k}`, n); return Promise.resolve(true); } }, 'u', 'k', 600e3, T, mid);
      }
    });
    const b = await claimSendSlot(s, 'u', 'k', 600e3, T, mid);
    expect(b).toEqual({ ok: false, retryAt: T + 600e3 });
    expect(s.rows.get('u|k')).toBe(T + 600e3); // A's slot, not overwritten
  });

  it('many concurrent claims on one mailbox (two sequences, several servers): exactly one send per slot', async () => {
    const s = memoryStore(() => new Promise((r) => setImmediate(r)));
    const results = await Promise.all(Array.from({ length: 12 }, () => claimSendSlot(s, 'u', 'k', 600e3, T, mid)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r: any) => r.retryAt >= T)).toBe(true);
  });

  it('gives up after repeated lost races without sending', async () => {
    const s: PacingStore = { read: async () => null, swap: async () => false };
    expect(await claimSendSlot(s, 'u', 'k', 600e3, T, mid)).toEqual({ ok: false, retryAt: T + MIN_GAP_MS });
  });
});

describe('dynamoPacingStore', () => {
  function fakeClient() {
    const items = new Map<string, any>();
    const calls: any[] = [];
    return {
      items, calls,
      get: (p: any) => ({ promise: async () => { calls.push(['get', p]); return { Item: items.get(p.Key.configId) }; } }),
      update: (p: any) => ({
        promise: async () => {
          calls.push(['update', p]);
          const cur = items.get(p.Key.configId);
          const ok = p.ConditionExpression === 'attribute_not_exists(nextSlotAt) OR NOT attribute_type(nextSlotAt, :n)'
            ? (cur?.nextSlotAt === undefined || typeof cur.nextSlotAt !== 'number') && p.ExpressionAttributeValues[':n'] === 'N'
            : cur?.nextSlotAt === p.ExpressionAttributeValues[':expected'];
          if (!ok) { const e: any = new Error('cond'); e.code = 'ConditionalCheckFailedException'; throw e; }
          items.set(p.Key.configId, { ...cur, ...p.Key, nextSlotAt: p.ExpressionAttributeValues[':next'] });
          return {};
        },
      }),
    };
  }

  it('reads consistently and writes only on the value it read, in the owner\'s AW-Configs row', async () => {
    const c = fakeClient();
    const store = dynamoPacingStore(c as any);
    expect(await store.read('u1', 'mailbox:g1')).toBeNull();
    expect(await store.swap('u1', 'mailbox:g1', null, 100)).toBe(true);
    expect(await store.swap('u1', 'mailbox:g1', null, 200)).toBe(false);
    expect(await store.swap('u1', 'mailbox:g1', 100, 200)).toBe(true);
    expect(await store.read('u1', 'mailbox:g1')).toBe(200);
    expect(c.calls[0][1]).toMatchObject({ Key: { userId: 'u1', configId: 'senderPacing:mailbox:g1' }, ConsistentRead: true });
  });

  it('a value that is not a number is treated as free (and logged), and the next claim replaces it: the mailbox never stalls', async () => {
    const c = fakeClient();
    c.items.set('senderPacing:mailbox:g1', { nextSlotAt: 'garbage' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = dynamoPacingStore(c as any);
    expect(await store.read('u1', 'mailbox:g1')).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not a number'));
    const claim = await claimSendSlot(store, 'u1', 'mailbox:g1', 10 * 60e3, 1_000_000_000_000, () => 0.5);
    expect(claim).toEqual({ ok: true, nextSlotAt: 1_000_000_000_000 + 10 * 60e3 });
    expect(await store.read('u1', 'mailbox:g1')).toBe(1_000_000_000_000 + 10 * 60e3);
    warn.mockRestore();
  });

  it('other errors are thrown, not read as a lost race', async () => {
    const store = dynamoPacingStore({ get: jest.fn(), update: () => ({ promise: async () => { throw Object.assign(new Error('throttled'), { code: 'ProvisionedThroughputExceededException' }); } }) } as any);
    await expect(store.swap('u', 'k', null, 1)).rejects.toThrow('throttled');
  });
});

describe('throughput: a mailbox sends its daily limit over the window', () => {
  /** A seeded generator, so the run is the same every time. */
  function seeded(seed: number) {
    let x = seed >>> 0;
    return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  }
  const T = Date.parse('2026-12-21T14:00:00Z');
  const WINDOW = 8 * HOUR;

  it.each([16, 50, 80, 150])('limit %i a day, 8-hour window, 5-minute passes, backlog always due: at least 97%% sent, never faster than the pace', async (limit) => {
    const gap = pacingGapMs({ startHour: 9, endHour: 17 }, { dailyLimit: limit, mailbox: true })!;
    const s = memoryStore();
    const random = seeded(limit);
    const DAYS = 30;
    const sends: number[] = [];
    for (let day = 0; day < DAYS; day++) {
      const open = T + day * 24 * HOUR;
      for (let t = open; t < open + WINDOW; t += WORKER_TICK_MS) {
        let thisPass = 0;
        while ((await claimSendSlot(s, 'u', 'k', gap, t, random)).ok) {
          sends.push(t);
          if (++thisPass > 50) throw new Error('runaway');
        }
      }
    }
    const perDay = sends.length / DAYS;
    expect(perDay).toBeGreaterThanOrEqual(0.97 * limit);
    expect(perDay).toBeLessThanOrEqual(limit + 1); // at most the one credited at the opening; the daily limit itself is enforced in sendAsSender
    // Spacing: in any hour, no more sends than the fastest jittered pace allows (plus the one a pass may be credited).
    const maxPerHour = Math.ceil(HOUR / (gap * 0.8)) + 1;
    for (let i = 0; i < sends.length; i++) {
      let n = 0;
      for (let j = i; j < sends.length && sends[j] < sends[i] + HOUR; j++) n++;
      expect(n).toBeLessThanOrEqual(maxPerHour);
    }
  });
});
