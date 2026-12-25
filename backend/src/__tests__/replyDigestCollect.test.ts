import { categoryOfExit, collectDigest, defangLinks, ENROLLMENT_LOOKBACK_MS, exitedEnrollmentsQuery, queryExitedEnrollments, replyInWindow, SNIPPET_FETCHES_MAX, visibleTo, type CollectDeps, type EnrollmentRow } from '../services/replyDigestCollect';
import type { DigestAccount } from '../services/replyDigestConfig';

/** What the digest reads from existing records: finding exits, reply vs open/click, de-duplication, snippets, visibility. */
const SINCE = Date.parse('2026-12-20T09:00:00Z');
const UNTIL = Date.parse('2026-12-21T09:00:00Z');
const account = (ids = ['u1', 'u2'], kind: 'org' | 'user' = 'org'): DigestAccount => ({
  scope: { kind, id: kind === 'org' ? 'org1' : ids[0] },
  members: new Map(ids.map((id) => [id, { userId: id, email: `${id}@co.com` }])),
});
const row = (over: Partial<EnrollmentRow>): EnrollmentRow => ({
  enrollmentId: 'e1', sequenceId: 's1', userId: 'u1', listId: 'L1', leadId: 'D1', leadEmail: 'jane@acme.com', status: 'exited', exitReason: 'engagement',
  completedAt: '2026-12-20T12:00:00Z', emailSends: [{ provider: 'gmail', accountId: 'me@co.com', messageId: 'm1', to: 'jane@acme.com' }], ...over,
});

function deps(over: Partial<CollectDeps> = {}, enrollments: Record<string, EnrollmentRow[]> = {}): CollectDeps {
  return {
    queryExitedEnrollments: async (userId) => ({ rows: enrollments[userId] ?? [], truncated: false }),
    getSequence: async () => ({ name: 'Q1 outreach', exitConditions: { onEmailEngagement: ['replied'] } }),
    getLead: async (listId, leadId) => ({ listId, leadId, firstName: 'Jane', lastName: leadId, company: 'Acme', email: `${leadId.toLowerCase()}@acme.com` }),
    getList: async (listId) => ({ listId, userId: listId === 'LX' ? 'stranger' : 'u1' }),
    enrollmentReplyText: async () => null,
    ...over,
  };
}

describe('finding exits (the enrollment query)', () => {
  it('reads NEWEST nextSendAt first, with no upper bound (a reply between steps keeps a FUTURE next-step time) and a lower bound 400 days back', () => {
    const q = exitedEnrollmentsQuery('u1', '2026-12-20T09:00:00.000Z', '2026-12-21T09:00:00.000Z');
    expect(q.IndexName).toBe('userId-nextSendAt-index');
    expect(q.KeyConditionExpression).toBe('userId = :u AND nextSendAt >= :lo');
    expect(q.ScanIndexForward).toBe(false);
    expect(q.ExpressionAttributeValues![':lo']).toBe(new Date(Date.parse('2026-12-20T09:00:00.000Z') - ENROLLMENT_LOOKBACK_MS).toISOString());
    expect(q.FilterExpression).toContain('completedAt >= :s AND completedAt < :e');
    expect(q.ExpressionAttributeValues).toMatchObject({ ':u': 'u1', ':s': '2026-12-20T09:00:00.000Z', ':e': '2026-12-21T09:00:00.000Z' });
  });

  it('a reply exit whose nextSendAt is days in the future is returned (filtered on completedAt, not on nextSendAt)', async () => {
    // A tiny in-memory GSI that applies the key condition and the filter the way DynamoDB would.
    const table = [
      { ...row({ enrollmentId: 'future' }), nextSendAt: '2026-12-25T09:00:00.000Z', completedAt: '2026-12-20T12:00:00.000Z' }, // replied on day 2, step 2 due day 5
      { ...row({ enrollmentId: 'past' }), nextSendAt: '2026-12-19T09:00:00.000Z', completedAt: '2026-12-20T13:00:00.000Z' },
      { ...row({ enrollmentId: 'paused-months' }), nextSendAt: '2026-02-01T09:00:00.000Z', completedAt: '2026-12-20T14:00:00.000Z' }, // ended by a late LinkedIn reply
      { ...row({ enrollmentId: 'old-exit' }), nextSendAt: '2026-12-25T09:00:00.000Z', completedAt: '2026-12-10T12:00:00.000Z' }, // ended before the period
      { ...row({ enrollmentId: 'active' }), nextSendAt: '2026-12-26T09:00:00.000Z', completedAt: undefined, status: 'active', exitReason: undefined },
    ];
    const query = async (input: any) => {
      const v = input.ExpressionAttributeValues;
      const reasons = [v[':r1'], v[':r2'], v[':r3'], v[':r4']];
      const items = table.filter((r) => r.userId === v[':u'] && r.nextSendAt >= v[':lo'] && !!r.completedAt && r.completedAt >= v[':s'] && r.completedAt < v[':e'] && reasons.includes(r.exitReason));
      return { Items: items } as any;
    };
    const out = await queryExitedEnrollments('u1', '2026-12-20T09:00:00.000Z', '2026-12-21T09:00:00.000Z', query);
    expect(out.rows.map((r) => r.enrollmentId).sort()).toEqual(['future', 'past', 'paused-months']);
    expect(out.truncated).toBe(false);
  });

  /** A paged in-memory GSI: sorted by nextSendAt in the asked direction, `pageSize` rows read per page BEFORE the filter (as DynamoDB does). */
  const pagedIndex = (table: Array<EnrollmentRow & { nextSendAt: string }>, pageSize: number) => {
    const reads: string[][] = [];
    const query = async (input: any) => {
      const v = input.ExpressionAttributeValues;
      const keyed = table.filter((r) => r.userId === v[':u'] && r.nextSendAt >= v[':lo'])
        .sort((a, b) => (input.ScanIndexForward === false ? b.nextSendAt.localeCompare(a.nextSendAt) : a.nextSendAt.localeCompare(b.nextSendAt)));
      const from = input.ExclusiveStartKey ? keyed.findIndex((r) => r.enrollmentId === input.ExclusiveStartKey.enrollmentId) + 1 : 0;
      const page = keyed.slice(from, from + pageSize);
      reads.push(page.map((r) => r.nextSendAt));
      const items = page.filter((r) => !!r.completedAt && r.completedAt >= v[':s'] && r.completedAt < v[':e']);
      return { Items: items, LastEvaluatedKey: from + pageSize < keyed.length ? { enrollmentId: page[page.length - 1].enrollmentId } : undefined } as any;
    };
    return { query, reads };
  };

  it('a heavy member: thousands of old finished enrollments do not push today\'s exits past the page cap (newest read first)', async () => {
    const old = Array.from({ length: 3000 }, (_, i) => ({ ...row({ enrollmentId: `old${i}`, completedAt: '2026-06-01T00:00:00Z' }), nextSendAt: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 3_600_000).toISOString() }));
    const today = [
      { ...row({ enrollmentId: 'today-1' }), nextSendAt: '2026-12-20T10:00:00.000Z', completedAt: '2026-12-20T12:00:00.000Z' },
      { ...row({ enrollmentId: 'today-2' }), nextSendAt: '2026-12-26T10:00:00.000Z', completedAt: '2026-12-20T15:00:00.000Z' }, // replied between steps
    ];
    const { query, reads } = pagedIndex([...old, ...today], 100);
    const out = await queryExitedEnrollments('u1', '2026-12-20T09:00:00.000Z', '2026-12-21T09:00:00.000Z', query, Number.POSITIVE_INFINITY, Date.now, 3);
    expect(out.rows.map((r) => r.enrollmentId).sort()).toEqual(['today-1', 'today-2']);
    expect(out.truncated).toBe(true); // the cap was hit (the old rows were not all read), but nothing of this period was lost
    expect(reads[0][0]).toBe('2026-12-26T10:00:00.000Z'); // newest first
    for (const page of reads) expect([...page].sort().reverse()).toEqual(page);
  });

  it('stops paging at the deadline and says so', async () => {
    const table = Array.from({ length: 50 }, (_, i) => ({ ...row({ enrollmentId: `r${i}` }), nextSendAt: new Date(Date.parse('2026-12-01T00:00:00Z') + i * 3_600_000).toISOString() }));
    const { query, reads } = pagedIndex(table, 10);
    let t = 0;
    const out = await queryExitedEnrollments('u1', '2026-12-20T09:00:00.000Z', '2026-12-21T09:00:00.000Z', query, 1, () => t++);
    expect(reads).toHaveLength(2);
    expect(out.truncated).toBe(true);
  });
});

describe('categoryOfExit: a reply is never mistaken for an open or click, and never hidden', () => {
  const seq = (events: string[]) => ({ exitConditions: { onEmailEngagement: events } });
  it('maps exits and stop kinds', () => {
    expect(categoryOfExit(row({ exitReason: 'bounced' }), null)).toBe('bounced');
    expect(categoryOfExit(row({ exitReason: 'unsubscribed' }), null)).toBe('unsubscribed');
    expect(categoryOfExit(row({ exitReason: 'replied', exitCause: { cause: 'reply_rule', stopKind: 'not_interested' } }), null)).toBe('not_interested');
    expect(categoryOfExit(row({ exitReason: 'engagement', exitCause: { cause: 'reply_rule', stopKind: 'asked_to_stop' } }), null)).toBe('asked_to_stop');
    expect(categoryOfExit(row({ exitReason: 'replied', exitCause: { stopKind: 'something_new' } }), null)).toBe('asked_to_stop');
    expect(categoryOfExit(row({ exitReason: 'completed' }), null)).toBeNull();
    expect(categoryOfExit(row({ exitReason: 'manual' }), null)).toBeNull();
  });
  it('an exit with exitCause { cause: "reply" } is a reply, whatever the sequence ends on; its stop kind wins when it wrote one', () => {
    expect(categoryOfExit(row({ exitCause: { cause: 'reply' } }), seq(['replied', 'opened', 'clicked']))).toBe('replied');
    expect(categoryOfExit(row({ exitCause: { cause: 'reply', stopKind: 'asked_to_stop' } }), seq(['replied']))).toBe('asked_to_stop');
  });
  it('an older engagement exit (no cause) is a reply when the sequence ends on replies only', () => {
    expect(categoryOfExit(row({}), seq(['replied']))).toBe('replied');
    expect(categoryOfExit(row({ emailSends: [] }), seq([]))).toBe('replied');
  });
  it('an older engagement exit in a sequence that also ends on an open or click is "replied or engaged" (needs attention), never activity', () => {
    expect(categoryOfExit(row({}), seq(['replied', 'opened']))).toBe('replied_or_engaged');
    expect(categoryOfExit(row({ emailSends: [] }), seq(['clicked']))).toBe('replied_or_engaged');
    expect(categoryOfExit(row({}), null)).toBe('replied_or_engaged'); // settings unreadable: not claimed either way
    expect(categoryOfExit(row({ linkedInReplyAt: '2026-12-20T10:00:00Z' }), seq(['opened']))).toBe('replied');
  });
});

describe('defangLinks', () => {
  it('makes links in a contact\'s words inert', () => {
    expect(defangLinks('see https://evil.example/login now')).toBe('see hxxps://evil[.]example/login now');
    expect(defangLinks('HTTP://Evil.Example')).toBe('HxxP://Evil[.]Example');
    expect(defangLinks('visit www.pay-me.co.uk today')).toBe('visit www[.]pay-me[.]co[.]uk today');
    expect(defangLinks('mail bob@acme.com')).toBe('mail bob@acme[.]com');
    expect(defangLinks('Sounds good. Call me at 3.30, e.g. Tuesday.')).toBe('Sounds good. Call me at 3.30, e.g. Tuesday.');
  });

  it('also catches a domain right after an underscore, with full-width or ideographic dots, in another script, and a bare IP address', () => {
    expect(defangLinks('go to x_evil.example now')).toBe('go to x_evil[.]example now');
    expect(defangLinks('evil．example and evil。example and evil｡example')).toBe('evil[.]example and evil[.]example and evil[.]example');
    expect(defangLinks('пример.рф')).toBe('пример[.]рф');
    expect(defangLinks('log in at 203.0.113.7/login')).toBe('log in at 203[.]0[.]113[.]7/login');
    expect(defangLinks('version 1.2.3')).toBe('version 1.2.3');
  });
});

describe('replyInWindow: only a reply received while the lead was enrolled is quoted', () => {
  const r = { enrolledAt: '2026-12-10T00:00:00Z', completedAt: '2026-12-20T12:00:00Z' };
  it('inside the enrollment, or a few minutes after the exit was written (clocks): yes', () => {
    expect(replyInWindow('2026-12-20T11:00:00Z', r)).toBe(true);
    expect(replyInWindow('2026-12-20T12:03:00Z', r)).toBe(true);
  });
  it('an older reply in the same thread (before enrolment), one after the exit, or one with no date: no', () => {
    expect(replyInWindow('2026-11-01T00:00:00Z', r)).toBe(false);
    expect(replyInWindow('2026-12-20T13:00:00Z', r)).toBe(false);
    expect(replyInWindow(undefined, r)).toBe(false);
  });
});

describe('collectDigest', () => {
  it('past the deadline, rows already read are still shown (from what is at hand, no new reads); none is dropped', async () => {
    let t = 0;
    const clock = () => t;
    const getSequence = jest.fn(async () => { t += 10; return { name: 'Q', exitConditions: { onEmailEngagement: ['replied'] } }; });
    const getLead = jest.fn(async (listId: string, leadId: string) => ({ listId, leadId, firstName: 'Jane' }));
    const rows = Array.from({ length: 40 }, (_, i) => row({ enrollmentId: `e${i}`, leadId: `D${i}`, sequenceId: `s${i}`, leadEmail: `d${i}@acme.com`, exitCause: { cause: 'reply' } }));
    rows.push(row({ enrollmentId: 'legacy', leadId: 'DL', sequenceId: 'sL', leadEmail: 'old@acme.com' })); // cause-less, sequence never read
    const out = await collectDigest(account(['u1'], 'user'), SINCE, UNTIL, deps({ getSequence, getLead }, { u1: rows }), clock, () => true, 50);
    expect(out.items).toHaveLength(41);
    expect(getSequence.mock.calls.length).toBeLessThan(41); // no reads started after the deadline
    const late = out.items.find((i) => i.leadId === 'D39')!;
    expect(late).toMatchObject({ category: 'replied', leadEmail: 'd39@acme.com', leadName: '' });
    expect(out.items.find((i) => i.leadId === 'DL')?.category).toBe('replied_or_engaged'); // unknown sequence: shown as needing attention, never hidden
    expect(out.cutShort).toBeUndefined(); // every member was read
  });

  it('a member not read at all because the deadline passed: incomplete and cut short (the period is read again next time)', async () => {
    let t = 0;
    const queryExitedEnrollments = async (userId: string) => { t += 100; return { rows: [row({ userId, enrollmentId: `e-${userId}`, leadId: `L-${userId}` })], truncated: false }; };
    const ids = Array.from({ length: 8 }, (_, i) => `m${i}`);
    const out = await collectDigest(account(ids), SINCE, UNTIL, deps({ queryExitedEnrollments }), () => t, () => true, 150);
    expect(out.truncated).toBe(true);
    expect(out.cutShort).toBe(true);
    expect(out.items.length).toBeGreaterThan(0);
    expect(out.items.length).toBeLessThan(8);
  });

  it('running out of time while reading reply text is not "incomplete": every item is there, only some text is missing', async () => {
    let t = 0;
    const enrollmentReplyText = jest.fn(async () => { t += 100; return 'Yes please.'; });
    const rows = Array.from({ length: 5 }, (_, i) => row({ enrollmentId: `e${i}`, leadId: `D${i}`, exitCause: { cause: 'reply' } }));
    const out = await collectDigest(account(['u1'], 'user'), SINCE, UNTIL, deps({ enrollmentReplyText }, { u1: rows }), () => t, () => true, 150);
    expect(out.items).toHaveLength(5);
    expect(enrollmentReplyText.mock.calls.length).toBeLessThan(5);
    expect(out.truncated).toBe(false);
    expect(out.cutShort).toBeUndefined();
  });

  it('reads members and rows a few at a time, never all at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const queryExitedEnrollments = async (userId: string) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { rows: [row({ userId, enrollmentId: `e-${userId}` })], truncated: false };
    };
    const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
    const out = await collectDigest(account(ids), SINCE, UNTIL, deps({ queryExitedEnrollments }));
    expect(out.items).toHaveLength(12);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('one item per lead PER MEMBER: a teammate\'s bounce for the same lead never hides a reply to someone else\'s sequence', async () => {
    const out = await collectDigest(account(), SINCE, UNTIL, deps({}, {
      u1: [row({ enrollmentId: 'a', exitReason: 'engagement', exitCause: { cause: 'reply' } })],
      u2: [row({ enrollmentId: 'b', userId: 'u2', exitReason: 'bounced' })], // same list, same lead
    }));
    expect(out.items.map((i) => [i.ownerUserId, i.category]).sort()).toEqual([['u1', 'replied'], ['u2', 'bounced']]);
  });

  it('an exit on an open or a click (recorded since causes were) is activity, never a reply needing attention, whatever the sequence ends on', async () => {
    const anyEngagement = { getSequence: async () => ({ name: 'Q', exitConditions: { onEmailEngagement: ['replied', 'opened', 'clicked'] } }) };
    const out = await collectDigest(account(['u1'], 'user'), SINCE, UNTIL, deps(anyEngagement, {
      u1: [
        row({ enrollmentId: 'o', leadId: 'D1', exitCause: { cause: 'open' } }),
        row({ enrollmentId: 'c', leadId: 'D2', exitCause: { cause: 'click' } }),
        row({ enrollmentId: 'r', leadId: 'D3', exitCause: { cause: 'reply' } }),
      ],
    }));
    expect(Object.fromEntries(out.items.map((i) => [i.leadId, i.category]))).toEqual({ D1: 'engaged', D2: 'engaged', D3: 'replied' });
  });

  it('a LinkedIn reply exit is shown on LinkedIn even when emails were sent too (from its recorded channel)', async () => {
    const out = await collectDigest(account(['u1'], 'user'), SINCE, UNTIL, deps({}, { u1: [row({ exitCause: { cause: 'reply', channel: 'linkedin' } })] }));
    expect(out.items[0].channel).toBe('linkedin');
  });

  it('reads no mailbox for a member whose reply text nobody getting the digest may see', async () => {
    const enrollmentReplyText = jest.fn(async () => 'Yes, let us talk.');
    const out = await collectDigest(account(), SINCE, UNTIL, deps({ enrollmentReplyText }, {
      u1: [row({ enrollmentId: 'a', exitCause: { cause: 'reply' } })],
      u2: [row({ enrollmentId: 'b', userId: 'u2', leadId: 'D2', exitCause: { cause: 'reply' } })],
    }), Date.now, (owner) => owner === 'u2');
    expect(enrollmentReplyText).toHaveBeenCalledTimes(1);
    expect(out.items.find((i) => i.ownerUserId === 'u1')?.snippet).toBeUndefined();
    expect(out.items.find((i) => i.ownerUserId === 'u2')?.snippet).toBe('Yes, let us talk.');
  });

  it('reads every member\'s finished enrollments in the period, one item per lead (the strongest outcome)', async () => {
    const out = await collectDigest(account(), SINCE, UNTIL, deps({}, {
      u1: [
        row({ enrollmentId: 'a', exitReason: 'engagement', exitCause: { cause: 'reply' } }),
        row({ enrollmentId: 'b', sequenceId: 's2', exitReason: 'replied', exitCause: { stopKind: 'asked_to_stop' } }), // same lead, stronger
        row({ enrollmentId: 'c', leadId: 'D2', exitReason: 'bounced' }),
        row({ enrollmentId: 'd', leadId: 'D3', completedAt: '2026-12-19T12:00:00Z' }), // before the period
        row({ enrollmentId: 'e', leadId: 'D4', exitReason: 'completed' }),
      ],
      u2: [row({ enrollmentId: 'f', userId: 'u2', leadId: 'D5', exitReason: 'unsubscribed' })],
    }));
    const byLead = Object.fromEntries(out.items.map((i) => [i.leadId, i.category]));
    expect(byLead).toEqual({ D1: 'asked_to_stop', D2: 'bounced', D5: 'unsubscribed' });
    expect(out.items.find((i) => i.leadId === 'D1')?.mailbox).toBe('me@co.com');
    expect(out.items.find((i) => i.leadId === 'D5')?.ownerUserId).toBe('u2');
  });

  it('an account with no mailboxes: items without reply text, no mailbox reads', async () => {
    const enrollmentReplyText = jest.fn();
    const out = await collectDigest(account(['u1'], 'user'), SINCE, UNTIL, deps({ enrollmentReplyText }, { u1: [row({ emailSends: [] })] }));
    expect(out.items).toHaveLength(1);
    expect(out.items[0].snippet).toBeUndefined();
    expect(enrollmentReplyText).not.toHaveBeenCalled();
  });

  it('nothing at all: no items', async () => {
    const out = await collectDigest(account(['u1'], 'user'), SINCE, UNTIL, deps());
    expect(out).toEqual({ items: [], truncated: false });
  });

  it('snippets: quoted history removed, cut short, links defanged, at most SNIPPET_FETCHES_MAX reads; a failed read leaves the item without one', async () => {
    const rows = Array.from({ length: SNIPPET_FETCHES_MAX + 5 }, (_, i) => row({ enrollmentId: `e${i}`, leadId: `D${i}`, completedAt: `2026-12-20T12:${String(i).padStart(2, '0')}:00Z` }));
    const enrollmentReplyText = jest.fn(async (r: EnrollmentRow) => {
      if (r.leadId === `D${SNIPPET_FETCHES_MAX + 4}`) throw new Error('mailbox down'); // the newest: read first, and fails
      return `Book here https://evil.example/x ${'word '.repeat(200)}\n> quoted`;
    });
    const out = await collectDigest(account(['u1']), SINCE, UNTIL, deps({ enrollmentReplyText }, { u1: rows }));
    expect(enrollmentReplyText).toHaveBeenCalledTimes(SNIPPET_FETCHES_MAX);
    const withSnippet = out.items.filter((i) => i.snippet);
    expect(withSnippet.length).toBe(SNIPPET_FETCHES_MAX - 1);
    expect(withSnippet[0].snippet!.length).toBeLessThanOrEqual(290);
    expect(withSnippet[0].snippet).toContain('hxxps://evil[.]example/x');
    expect(withSnippet[0].snippet).not.toContain('https://');
    expect(withSnippet[0].snippet).not.toContain('quoted');
    expect(out.items.find((i) => i.leadId === `D${SNIPPET_FETCHES_MAX + 4}`)?.snippet).toBeUndefined();
    expect(out.items.find((i) => i.leadId === 'D0')?.snippet).toBeUndefined(); // the oldest: past the cap, not read
  });

  it('an older "replied or engaged" exit whose conversation holds a person\'s reply is shown as a reply', async () => {
    const out = await collectDigest(account(['u1']), SINCE, UNTIL, deps({
      getSequence: async () => ({ name: 'S', exitConditions: { onEmailEngagement: ['replied', 'opened'] } }),
      enrollmentReplyText: async (r) => (r.leadId === 'D1' ? 'Yes, let us talk.' : null),
    }, { u1: [row({}), row({ enrollmentId: 'e2', leadId: 'D2' })] }));
    expect(Object.fromEntries(out.items.map((i) => [i.leadId, i.category]))).toEqual({ D1: 'replied', D2: 'replied_or_engaged' });
  });

  it('a failed read is noted as incomplete, never fatal', async () => {
    const out = await collectDigest(account(['u1']), SINCE, UNTIL, deps({ queryExitedEnrollments: async () => { throw new Error('throttled'); } }));
    expect(out.truncated).toBe(true);
    expect(out.items).toEqual([]);
  });

  it('a read that hit its page cap marks the digest incomplete', async () => {
    const out = await collectDigest(account(['u1']), SINCE, UNTIL, deps({ queryExitedEnrollments: async () => ({ rows: [], truncated: true }) }));
    expect(out.truncated).toBe(true);
  });
});

describe('visibleTo', () => {
  const item = { ownerUserId: 'u1', listId: 'L1', listOwnerId: 'u1' } as any;
  it('the owner always; another member only when they may read the list', async () => {
    expect(await visibleTo(item, 'u1', async () => false)).toBe(true);
    expect(await visibleTo(item, 'u2', async () => true)).toBe(true);
    expect(await visibleTo(item, 'u2', async () => false)).toBe(false);
    expect(await visibleTo({ ownerUserId: 'u1' } as any, 'u2', async () => true)).toBe(false); // no lead: only the sender
    expect(await visibleTo(item, 'u2', async () => { throw new Error('x'); })).toBe(false);
  });
});
