/**
 * ENG-2840 (W2-11a): the CRM analysis shared by the portal route and `/api/emma/crm-analysis` (services/crmAnalysis.ts).
 *
 * Two modes:
 *  - with `limits` (the MCP route only): the lead cap (a bigger list is refused, at most one lead over the cap is read), the newest-events
 *    cap, the per-user single flight, and one deadline that the lead and event reads stop at and the model request gets the rest of
 *    (nothing is asked of the model with less than MIN_ANALYSIS_MS left);
 *  - without (the portal route Emma calls): every lead, every event, no single flight, and Emma's analysis called exactly as before.
 * Both: `time_range_days`, the 30-minute file cache (keyed by user, list and time range), the caller's own email domain.
 * All data sources are doubles; fixtures are synthetic.
 */
const mockGetLeads = jest.fn();
const mockGetUser = jest.fn();
jest.mock('../services/db', () => ({
  crmDb: { getLeadsByListId: (...a: unknown[]) => mockGetLeads(...a) },
  userDb: { getUserById: (...a: unknown[]) => mockGetUser(...a) },
}));
const mockQuery = jest.fn();
jest.mock('../config/aws', () => ({ dynamodb: { query: (...a: unknown[]) => ({ promise: () => mockQuery(...a) }) } }));
const mockUpload = jest.fn();
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: (...a: unknown[]) => mockUpload(...a) }));
const mockAnalyse = jest.fn();
jest.mock('../emma/impl/searchResearch', () => ({ performDataAnalysis: (...a: unknown[]) => mockAnalyse(...a) }));

import {
  ANALYSIS_RUNNING_MESSAGE,
  buildLeadsCsv,
  checkAnalysisInstruction,
  checkPortalTimeRangeDays,
  checkTimeRangeDays,
  CRM_CACHE_TTL_MS,
  MAX_ANALYSIS_EVENTS,
  MAX_ANALYSIS_LEADS,
  MIN_ANALYSIS_MS,
  ANALYSIS_TAIL_RESERVE_MS,
  resetCrmAnalysisState,
  runCrmAnalysis,
  TOO_MANY_LEADS_MESSAGE,
} from '../services/crmAnalysis';
import type { AnalysisLimits } from '../services/crmAnalysis';

const LIST = { listId: 'list-1', name: 'Q4 leads' };
const input = (over: Record<string, unknown> = {}) => ({ userId: 'user-a', list: LIST, instruction: 'open rate by week', ...over });
const OK = { success: true, analysis: 'done', codeExecuted: true };
/** The MCP route's deadline (routes/emmaCrmAnalysisRoutes.ts, CRM_ANALYSIS_DEADLINE_MS). */
const DEADLINE_MS = 8 * 60_000;
/** The MCP route's limits, with the deadline counted from `now`. */
const limitsFrom = (now: number, over: Partial<AnalysisLimits> = {}): AnalysisLimits => ({
  maxLeads: MAX_ANALYSIS_LEADS, maxEvents: MAX_ANALYSIS_EVENTS, deadlineAt: now + DEADLINE_MS, ...over,
});
/** A call as the MCP route makes it. */
const limited = (over: Record<string, unknown> = {}) => input({ limits: limitsFrom(Date.now()), ...over });

/** A list of `total` leads served in DynamoDB-like pages of at most `limit`. */
function serveLeads(total: number) {
  mockGetLeads.mockImplementation(async (_listId: string, limit: number, lastKey?: { at: number }) => {
    const start = lastKey?.at ?? 0;
    const end = Math.min(total, start + limit);
    const items = Array.from({ length: end - start }, (_, i) => ({ leadId: `lead-${start + i}`, listId: 'list-1', email: `l${start + i}@x.test` }));
    return { items, lastEvaluatedKey: end < total ? { at: end } : null };
  });
}

/** `total` email events in pages of 1,000, createdAt rising with the index (so the highest index is the newest). */
function serveEvents(total: number) {
  mockQuery.mockImplementation(async (params: any) => {
    const start = params.ExclusiveStartKey?.at ?? 0;
    const end = Math.min(total, start + 1000);
    const Items = Array.from({ length: end - start }, (_, i) => ({
      eventId: `ev-${start + i}`, leadEmail: 'l@x.test', eventType: 'email.opened', emailId: 'm', createdAt: new Date(Date.UTC(2026, 0, 1) + (start + i) * 1000).toISOString(),
    }));
    return { Items, LastEvaluatedKey: end < total ? { at: end } : undefined };
  });
}

/** Makes each call of `mock` move the fake clock on by `stepMs` before it does what it did. */
function taking(mock: jest.Mock, clock: { now: number }, stepMs: number) {
  const before = mock.getMockImplementation();
  mock.mockImplementation((...a: unknown[]) => {
    clock.now += stepMs;
    return before ? before(...a) : undefined;
  });
}

/** `Date.now()` returns `clock.now` until restored. */
function fakeClock(start = 1_000_000) {
  const clock = { now: start };
  const spy = jest.spyOn(Date, 'now').mockImplementation(() => clock.now);
  return { clock, restore: () => spy.mockRestore() };
}

const uploadedCsv = (prefix: string): string => {
  const call = mockUpload.mock.calls.find((c) => String(c[1]).startsWith(prefix));
  return call ? (call[0] as Buffer).toString('utf-8') : '';
};

beforeEach(() => {
  resetCrmAnalysisState();
  mockGetLeads.mockReset();
  mockGetUser.mockReset().mockResolvedValue({ userId: 'user-a', emailDomain: 'a.example' });
  mockQuery.mockReset();
  mockUpload.mockReset().mockImplementation(async (_buf: Buffer, name: string, userId: string) => ({ success: true, url: `https://bucket.example/users/${userId}/${name}` }));
  mockAnalyse.mockReset().mockResolvedValue(OK);
  serveLeads(3);
  serveEvents(5);
});

describe('checks (pure)', () => {
  it.each([undefined, null])('time_range_days %p means every event', (v) => {
    expect(checkTimeRangeDays(v)).toStrictEqual({ ok: true, days: undefined });
  });
  it.each([1, 30, 365])('accepts %p days', (v) => expect(checkTimeRangeDays(v)).toStrictEqual({ ok: true, days: v }));
  it.each([0, -1, 366, 1.5, '30', 'x', NaN, Infinity, true, {}])('refuses time_range_days %p', (v) => {
    expect(checkTimeRangeDays(v)).toStrictEqual({ ok: false, error: 'time_range_days must be a whole number of days from 1 to 365' });
  });
  it('requires an instruction of at most 2,000 characters', () => {
    expect(checkAnalysisInstruction(undefined)).toStrictEqual({ ok: false, error: 'instruction is required' });
    expect(checkAnalysisInstruction(7)).toStrictEqual({ ok: false, error: 'instruction is required' });
    expect(checkAnalysisInstruction('x'.repeat(2000)).ok).toBe(true);
    expect(checkAnalysisInstruction('x'.repeat(2001))).toStrictEqual({ ok: false, error: 'instruction must be at most 2000 characters' });
  });
  it('has the agreed caps and texts', () => {
    expect(MAX_ANALYSIS_LEADS).toBe(5000);
    expect(MAX_ANALYSIS_EVENTS).toBe(50_000);
    expect(MIN_ANALYSIS_MS).toBe(60_000);
    expect(TOO_MANY_LEADS_MESSAGE).toBe('This list has more than 5,000 leads, the most that can be analysed at once');
    expect(ANALYSIS_RUNNING_MESSAGE).toBe('An analysis of yours is still running. Try again when it finishes.');
  });
});

describe('the portal route\'s time range (checkPortalTimeRangeDays, pure)', () => {
  it.each([undefined, null, '', 0, false])('%p means every event', (v) => {
    expect(checkPortalTimeRangeDays(v)).toStrictEqual({ ok: true, days: undefined });
  });
  it.each([
    [30, 30], ['30', 30], [7.5, 7.5], ['7.5', 7.5], [730, 730], [1, 1], [0.5, 0.5],
  ])('accepts %p as %p days, with no whole-number rule', (v, days) => {
    expect(checkPortalTimeRangeDays(v)).toStrictEqual({ ok: true, days });
  });
  it.each([36_501, 1e9, '1e12'])('reads %p days (longer than any history) as every event, never an invalid date', (v) => {
    expect(checkPortalTimeRangeDays(v)).toStrictEqual({ ok: true, days: undefined });
  });
  it.each(['x', -1, '-1', '30 days', NaN, Infinity, true, {}, [30]])('refuses %p', (v) => {
    expect(checkPortalTimeRangeDays(v)).toStrictEqual({ ok: false, error: 'time_range_days must be a positive number of days' });
  });
});

describe('the file cache is never shared between the MCP route (limits) and the portal route (Emma)', () => {
  it('a capped MCP export does not answer Emma: her call reads every event again, with no cap note', async () => {
    serveLeads(3);
    serveEvents(MAX_ANALYSIS_EVENTS + 5);
    await runCrmAnalysis(limited());
    expect(mockAnalyse.mock.calls[0][1]).toMatch(/only the newest 50,000 events/);
    await runCrmAnalysis(input());
    expect(mockGetLeads).toHaveBeenCalledTimes(2);
    expect(mockAnalyse.mock.calls[1][1]).not.toMatch(/only the newest/);
  });

  it('Emma\'s uncapped export of a big list does not let an MCP call skip the lead cap', async () => {
    serveLeads(8000);
    serveEvents(5);
    await expect(runCrmAnalysis(input())).resolves.toMatchObject({ kind: 'analysed' });
    await expect(runCrmAnalysis(limited())).resolves.toStrictEqual({ kind: 'too_many_leads' });
    expect(mockAnalyse).toHaveBeenCalledTimes(1);
  });
});

describe('lead cap (with limits)', () => {
  it('refuses a list of 5,001 leads after reading at most one lead over the cap, and runs nothing', async () => {
    serveLeads(20_000);
    await expect(runCrmAnalysis(limited())).resolves.toStrictEqual({ kind: 'too_many_leads' });
    const requested = mockGetLeads.mock.calls.reduce((sum, c) => sum + c[1], 0);
    expect(requested).toBe(MAX_ANALYSIS_LEADS + 1);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockAnalyse).not.toHaveBeenCalled();
  });

  it('analyses a list of exactly 5,000 leads', async () => {
    serveLeads(5000);
    const out = await runCrmAnalysis(limited());
    expect(out.kind).toBe('analysed');
    expect(uploadedCsv('crm_leads_').split('\n')).toHaveLength(5001);
  });

  it('always carries the core columns and leaves nested objects out', () => {
    const csv = buildLeadsCsv([{ leadId: 'l1', phone: '+1 555', emailDraft: { html: '<p>x</p>' }, tags: ['a', 'b'] }]);
    const [header, row] = csv.split('\n');
    expect(header).toBe('leadId,email,phone,firstName,lastName,company,title,status,stage,tags');
    expect(row).toBe('l1,,+1 555,,,,,,,"[""a"",""b""]"');
  });
});

describe('events: the caller\'s own domain, newest first', () => {
  it('with limits, keeps only the newest 50,000 events, newest first, and says so in the prompt', async () => {
    serveEvents(120_005);
    await runCrmAnalysis(limited());
    const lines = uploadedCsv('crm_email_events_').split('\n');
    expect(lines[0]).toBe('eventId,leadEmail,eventType,emailId,createdAt');
    expect(lines).toHaveLength(MAX_ANALYSIS_EVENTS + 1);
    expect(lines[1].startsWith('ev-120004,')).toBe(true);
    expect(lines[lines.length - 1].startsWith(`ev-${120_005 - MAX_ANALYSIS_EVENTS},`)).toBe(true);
    expect(mockAnalyse.mock.calls[0][1]).toMatch(/only the newest 50,000 events, newest first/);
  });

  it('reads only the five CSV columns of the caller\'s own domain, from the time range on', async () => {
    const before = Date.now();
    await runCrmAnalysis(input({ timeRangeDays: 30 }));
    const params = mockQuery.mock.calls[0][0];
    expect(params.IndexName).toBe('EmailDomainIndex');
    expect(params.ExpressionAttributeValues[':d']).toBe('a.example');
    expect(params.ProjectionExpression.split(', ').map((a: string) => params.ExpressionAttributeNames[a])).toStrictEqual(['eventId', 'leadEmail', 'eventType', 'emailId', 'createdAt']);
    expect(params.ExpressionAttributeNames[params.FilterExpression.split(' ')[0]]).toBe('createdAt');
    const since = Date.parse(params.ExpressionAttributeValues[':since']);
    expect(Math.abs(since - (before - 30 * 24 * 60 * 60 * 1000))).toBeLessThan(5000);
    expect(mockAnalyse.mock.calls[0][1]).not.toMatch(/only the newest/);
    expect(mockGetUser).toHaveBeenCalledWith('user-a');
  });

  it('sends no time filter without a time range, and reads no events without an email domain', async () => {
    await runCrmAnalysis(input());
    expect(mockQuery.mock.calls[0][0].FilterExpression).toBeUndefined();
    resetCrmAnalysisState();
    mockQuery.mockClear();
    mockUpload.mockClear();
    mockGetUser.mockResolvedValue({ userId: 'user-a' });
    await runCrmAnalysis(input());
    expect(mockQuery).not.toHaveBeenCalled();
    expect(uploadedCsv('crm_email_events_')).toMatch(/no email domain configured/);
  });

  it('uploads both files to the caller\'s own folder', async () => {
    await runCrmAnalysis(input());
    expect(mockUpload.mock.calls.map((c) => [c[1], c[2], c[3]])).toStrictEqual([
      ['crm_leads_list-1.csv', 'user-a', 'text/csv'],
      ['crm_email_events_list-1.csv', 'user-a', 'text/csv'],
    ]);
  });
});

describe('without limits (the portal route Emma calls): every lead, every event, no single flight', () => {
  it('analyses a list of 8,000 leads, reading every lead in full pages', async () => {
    serveLeads(8000);
    await expect(runCrmAnalysis(input())).resolves.toStrictEqual({ kind: 'analysed', result: OK });
    expect(mockGetLeads).toHaveBeenCalledTimes(16);
    expect(mockGetLeads.mock.calls.every((c) => c[1] === 500)).toBe(true);
    const lines = uploadedCsv('crm_leads_').split('\n');
    expect(lines).toHaveLength(8001);
    expect(lines[8000].startsWith('lead-7999,')).toBe(true);
    expect(mockAnalyse.mock.calls[0]).toHaveLength(3);
  });

  it('keeps every event of the domain, newest first, and the prompt does not say it was capped', async () => {
    serveEvents(MAX_ANALYSIS_EVENTS + 5);
    await runCrmAnalysis(input());
    const lines = uploadedCsv('crm_email_events_').split('\n');
    expect(lines).toHaveLength(MAX_ANALYSIS_EVENTS + 6);
    expect(lines[1].startsWith(`ev-${MAX_ANALYSIS_EVENTS + 4},`)).toBe(true);
    expect(lines[lines.length - 1].startsWith('ev-0,')).toBe(true);
    expect(mockAnalyse.mock.calls[0][1]).not.toMatch(/only the newest/);
  });

  it('runs a second analysis of the same user while one is still running', async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockAnalyse.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = runCrmAnalysis(input());
    await new Promise((r) => setImmediate(r));
    await expect(runCrmAnalysis(input())).resolves.toStrictEqual({ kind: 'analysed', result: OK });
    finish(OK);
    await expect(first).resolves.toStrictEqual({ kind: 'analysed', result: OK });
    expect(mockAnalyse).toHaveBeenCalledTimes(2);
  });

  it('has no deadline: reads that take an hour still end in an analysis, called with no time limit', async () => {
    const { clock, restore } = fakeClock();
    try {
      serveLeads(1200);
      serveEvents(3000);
      taking(mockGetLeads, clock, 20 * 60_000);
      taking(mockQuery, clock, 20 * 60_000);
      await expect(runCrmAnalysis(input())).resolves.toStrictEqual({ kind: 'analysed', result: OK });
      expect(mockGetLeads).toHaveBeenCalledTimes(3);
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockAnalyse.mock.calls[0]).toHaveLength(3);
    } finally {
      restore();
    }
  });
});

describe('single flight per user (with limits)', () => {
  it('refuses a second analysis of the same user while one runs, lets another user run, and frees the slot after', async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockAnalyse.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = runCrmAnalysis(limited());
    await new Promise((r) => setImmediate(r));
    await expect(runCrmAnalysis(limited())).resolves.toStrictEqual({ kind: 'busy' });
    await expect(runCrmAnalysis(limited({ userId: 'user-b' }))).resolves.toMatchObject({ kind: 'analysed' });
    finish(OK);
    await expect(first).resolves.toStrictEqual({ kind: 'analysed', result: OK });
    await expect(runCrmAnalysis(limited())).resolves.toMatchObject({ kind: 'analysed' });
  });

  it('does not hold the slot against a portal call (no limits) of the same user', async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockAnalyse.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = runCrmAnalysis(limited());
    await new Promise((r) => setImmediate(r));
    await expect(runCrmAnalysis(input())).resolves.toMatchObject({ kind: 'analysed' });
    finish(OK);
    await first;
  });

  it('frees the slot when the analysis throws', async () => {
    mockAnalyse.mockRejectedValueOnce(new Error('boom'));
    await expect(runCrmAnalysis(limited())).rejects.toThrow('boom');
    await expect(runCrmAnalysis(limited())).resolves.toMatchObject({ kind: 'analysed' });
  });

  it('frees the slot when the list is refused', async () => {
    serveLeads(6000);
    await expect(runCrmAnalysis(limited())).resolves.toStrictEqual({ kind: 'too_many_leads' });
    serveLeads(3);
    await expect(runCrmAnalysis(limited())).resolves.toMatchObject({ kind: 'analysed' });
  });

  it('frees the slot when the reads run out of time', async () => {
    await expect(runCrmAnalysis(input({ limits: limitsFrom(Date.now(), { deadlineAt: Date.now() - 1 }) }))).resolves.toStrictEqual({ kind: 'out_of_time' });
    await expect(runCrmAnalysis(limited())).resolves.toMatchObject({ kind: 'analysed' });
  });
});

describe('the deadline (with limits)', () => {
  it('stops the lead read at the deadline: out_of_time, nothing uploaded, no model call', async () => {
    const { clock, restore } = fakeClock();
    try {
      serveLeads(3000);
      taking(mockGetLeads, clock, 60_000);
      const out = await runCrmAnalysis(input({ limits: limitsFrom(clock.now, { deadlineAt: clock.now + 150_000 }) }));
      expect(out).toStrictEqual({ kind: 'out_of_time' });
      // Pages start at +0, +60 s and +120 s; the fourth would start at +180 s, past the deadline.
      expect(mockGetLeads).toHaveBeenCalledTimes(3);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockUpload).not.toHaveBeenCalled();
      expect(mockAnalyse).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('reads nothing when the deadline has already passed', async () => {
    const { clock, restore } = fakeClock();
    try {
      await expect(runCrmAnalysis(input({ limits: limitsFrom(clock.now, { deadlineAt: clock.now }) }))).resolves.toStrictEqual({ kind: 'out_of_time' });
      expect(mockGetLeads).not.toHaveBeenCalled();
      expect(mockAnalyse).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('stops the event scan once Date.now() passes deadlineAt: out_of_time, no model call, nothing cached', async () => {
    const { clock, restore } = fakeClock();
    try {
      serveEvents(10_000);
      taking(mockQuery, clock, 100_000);
      const out = await runCrmAnalysis(input({ limits: limitsFrom(clock.now, { deadlineAt: clock.now + 250_000 }) }));
      expect(out).toStrictEqual({ kind: 'out_of_time' });
      // Pages start at +0, +100 s and +200 s; the fourth would start at +300 s, past the deadline. Ten pages were there.
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockUpload).not.toHaveBeenCalled();
      expect(mockAnalyse).not.toHaveBeenCalled();

      // Nothing was cached: the next call reads the list again.
      serveEvents(5);
      await expect(runCrmAnalysis(input({ limits: limitsFrom(clock.now) }))).resolves.toMatchObject({ kind: 'analysed' });
      expect(mockGetLeads).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it('gives the model request the time left once the files are ready, less the tail reserve', async () => {
    const { clock, restore } = fakeClock();
    try {
      const deadlineAt = clock.now + DEADLINE_MS;
      taking(mockGetLeads, clock, 10_000);
      taking(mockQuery, clock, 20_000);
      taking(mockUpload, clock, 15_000);
      await expect(runCrmAnalysis(input({ limits: limitsFrom(clock.now) }))).resolves.toStrictEqual({ kind: 'analysed', result: OK });
      // One lead page (10 s), one event page (20 s), two uploads (15 s each): 60 s of the 8 minutes spent.
      expect(clock.now).toBe(deadlineAt - 420_000);
      expect(mockAnalyse.mock.calls[0]).toHaveLength(4);
      expect(mockAnalyse.mock.calls[0][3]).toStrictEqual({ timeoutMs: 420_000 - ANALYSIS_TAIL_RESERVE_MS });
      const [urls, prompt, userId] = mockAnalyse.mock.calls[0];
      expect(urls).toStrictEqual(['https://bucket.example/users/user-a/crm_leads_list-1.csv', 'https://bucket.example/users/user-a/crm_email_events_list-1.csv']);
      expect(prompt).toMatch(/User instruction: open rate by week$/);
      expect(userId).toBe('user-a');
    } finally {
      restore();
    }
  });

  it('a repeat call that reuses the cached files gets the time left of its own deadline', async () => {
    const { clock, restore } = fakeClock();
    try {
      await runCrmAnalysis(input({ limits: limitsFrom(clock.now) }));
      clock.now += 60_000;
      const deadlineAt = clock.now + 300_000;
      clock.now += 1_000;
      await runCrmAnalysis(input({ limits: limitsFrom(clock.now, { deadlineAt }) }));
      expect(mockGetLeads).toHaveBeenCalledTimes(1);
      expect(mockAnalyse.mock.calls[1][3]).toStrictEqual({ timeoutMs: 299_000 - ANALYSIS_TAIL_RESERVE_MS });
    } finally {
      restore();
    }
  });

  it('does not call the model with less than 60 s left, and keeps the ready files for a retry', async () => {
    const { clock, restore } = fakeClock();
    try {
      const deadlineAt = clock.now + DEADLINE_MS;
      taking(mockUpload, clock, (DEADLINE_MS - MIN_ANALYSIS_MS - ANALYSIS_TAIL_RESERVE_MS + 1) / 2);
      await expect(runCrmAnalysis(input({ limits: limitsFrom(clock.now) }))).resolves.toStrictEqual({ kind: 'out_of_time' });
      expect(deadlineAt - clock.now).toBe(MIN_ANALYSIS_MS + ANALYSIS_TAIL_RESERVE_MS - 1);
      expect(mockUpload).toHaveBeenCalledTimes(2);
      expect(mockAnalyse).not.toHaveBeenCalled();

      // The files were ready, so they stay cached: a retry with a fresh deadline reads nothing again.
      await expect(runCrmAnalysis(input({ limits: limitsFrom(clock.now) }))).resolves.toMatchObject({ kind: 'analysed' });
      expect(mockGetLeads).toHaveBeenCalledTimes(1);
      expect(mockUpload).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it('calls the model with exactly 60 s left', async () => {
    const { clock, restore } = fakeClock();
    try {
      taking(mockUpload, clock, (DEADLINE_MS - MIN_ANALYSIS_MS - ANALYSIS_TAIL_RESERVE_MS) / 2);
      await expect(runCrmAnalysis(input({ limits: limitsFrom(clock.now) }))).resolves.toMatchObject({ kind: 'analysed' });
      expect(mockAnalyse.mock.calls[0][3]).toStrictEqual({ timeoutMs: MIN_ANALYSIS_MS });
    } finally {
      restore();
    }
  });
});

describe('the 30-minute file cache', () => {
  it('reuses the files of the same user, list and time range only, and rebuilds after 30 minutes', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      await runCrmAnalysis(input());
      await runCrmAnalysis(input());
      expect(mockGetLeads).toHaveBeenCalledTimes(1);
      expect(mockUpload).toHaveBeenCalledTimes(2);
      expect(mockAnalyse.mock.calls[1][0]).toStrictEqual(mockAnalyse.mock.calls[0][0]);

      // A different time range filters the events differently, so it never reuses another range's files.
      await runCrmAnalysis(input({ timeRangeDays: 7 }));
      expect(mockGetLeads).toHaveBeenCalledTimes(2);
      await runCrmAnalysis(input({ timeRangeDays: 7 }));
      expect(mockGetLeads).toHaveBeenCalledTimes(2);

      await runCrmAnalysis(input({ userId: 'user-b' }));
      expect(mockGetLeads).toHaveBeenCalledTimes(3);
      expect(mockAnalyse.mock.calls[4][0][0]).toMatch(/users\/user-b\//);

      now.mockReturnValue(1_000_000 + CRM_CACHE_TTL_MS + 1);
      await runCrmAnalysis(input());
      expect(mockGetLeads).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
    }
  });

  it('does not cache a failed upload', async () => {
    mockUpload.mockResolvedValueOnce({ success: false });
    await expect(runCrmAnalysis(input())).resolves.toStrictEqual({ kind: 'upload_failed' });
    expect(mockAnalyse).not.toHaveBeenCalled();
    await expect(runCrmAnalysis(input())).resolves.toMatchObject({ kind: 'analysed' });
    expect(mockGetLeads).toHaveBeenCalledTimes(2);
  });
});

describe('the model call without limits', () => {
  it('calls Emma\'s analysis exactly as before when no limits are given (her 20-minute default)', async () => {
    await runCrmAnalysis(input());
    expect(mockAnalyse.mock.calls[0]).toHaveLength(3);
    const [urls, prompt, userId] = mockAnalyse.mock.calls[0];
    expect(urls).toStrictEqual(['https://bucket.example/users/user-a/crm_leads_list-1.csv', 'https://bucket.example/users/user-a/crm_email_events_list-1.csv']);
    expect(prompt).toMatch(/^You are analyzing CRM data for the lead list "Q4 leads"\./);
    expect(prompt).toMatch(/User instruction: open rate by week$/);
    expect(userId).toBe('user-a');
  });
});
