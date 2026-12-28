/**
 * Unit tests for AgentModeService.searchLeads cursor pagination.
 *
 * The original implementation advanced the cursor to the END of the underlying
 * DynamoDB page even when the inner loop broke early after hitting the caller's
 * limit. The next cursor call therefore skipped leads that were never scanned.
 *
 * The fix uses a lead-level cursor: when we break early, we emit the leadId of
 * the last lead actually scanned, and the next call resumes after that leadId.
 */

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadListById: jest.fn(),
    getLeadsByListId: jest.fn(),
    canOrgMemberAccessList: jest.fn(),
  }
}));

import { AgentModeService } from '../services/agentModeService';
import { crmDb } from '../services/db';

const mockCrmDb = crmDb as jest.Mocked<typeof crmDb>;

describe('AgentModeService.searchLeads — cursor pagination', () => {
  let service: AgentModeService;
  const userId = 'user-1';
  const listId = 'list-1';

  const mockList = { listId, userId, name: 'Test List' };

  // Build N leads that all match a simple "is_not_empty" filter on email.
  const buildLeads = (count: number, prefix = 'lead') =>
    Array.from({ length: count }, (_, i) => ({
      leadId: `${prefix}-${String(count - i).padStart(4, '0')}`, // descending IDs (matches ScanIndexForward:false)
      listId,
      email: `user${i}@example.com`,
      firstName: `First${i}`,
      lastName: `Last${i}`,
      company: `Co${i}`,
      title: 'Engineer',
      customFields: {},
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AgentModeService();
    (mockCrmDb.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
    mockCrmDb.getLeadListById.mockResolvedValue(mockList as any);
  });

  it('returns next_cursor anchored to last scanned leadId when limit is hit mid-page', async () => {
    // 50 matching leads in a single underlying page; caller asks for limit 10.
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.searchLeads(
      listId,
      [{ field: 'email', operator: 'is_not_empty' }],
      userId,
      10,
    );

    expect(result.success).toBe(true);
    expect(result.leads).toHaveLength(10);
    expect(result.has_more).toBe(true);
    expect(result.next_cursor).toBeTruthy();

    // Decode and verify the cursor anchors at the LAST SCANNED lead (#10 in the
    // descending order), not the end of the 50-lead page.
    const decoded = JSON.parse(Buffer.from(result.next_cursor, 'base64').toString('utf8'));
    // Cursor must reference lead #10 (the 10th scanned), not the 50th.
    expect(decoded.leadId).toBe(leads[9].leadId);
  });

  it('paging through sparse matches yields each match exactly once (no duplicates, no drops)', async () => {
    // 60 leads total, first 30 match, rest don't. Caller pages with limit=5.
    // First call should return the first 5 matches and a cursor to scan more.
    const allLeads = Array.from({ length: 60 }, (_, i) => ({
      leadId: `lead-${String(60 - i).padStart(4, '0')}`,
      listId,
      email: i < 30 ? `match${i}@example.com` : '',
      firstName: 'X',
      lastName: 'Y',
      company: 'Z',
      title: 'T',
      customFields: {},
    }));

    // Simulate DynamoDB: queries return slices based on ExclusiveStartKey.
    mockCrmDb.getLeadsByListId.mockImplementation(async (_lid: string, _limit?: number, exclusiveStartKey?: any) => {
      let startIdx = 0;
      if (exclusiveStartKey?.leadId) {
        startIdx = allLeads.findIndex((l: any) => l.leadId === exclusiveStartKey.leadId) + 1;
      }
      const slice = allLeads.slice(startIdx, startIdx + 200);
      const last = slice[slice.length - 1];
      const hasMore = startIdx + slice.length < allLeads.length;
      return {
        items: slice,
        lastEvaluatedKey: hasMore && last ? { listId, leadId: last.leadId } : null,
      } as any;
    });

    const allMatched: string[] = [];
    let cursor: string | undefined;
    let safety = 20;
    do {
      const r: any = await service.searchLeads(
        listId,
        [{ field: 'email', operator: 'is_not_empty' }],
        userId,
        5,
        cursor ? { cursor } : undefined,
      );
      expect(r.success).toBe(true);
      for (const lead of r.leads) {
        allMatched.push(lead.leadId);
      }
      cursor = r.has_more ? r.next_cursor : undefined;
      safety -= 1;
    } while (cursor && safety > 0);

    expect(safety).toBeGreaterThan(0);
    // 30 matches expected, each exactly once.
    expect(allMatched).toHaveLength(30);
    expect(new Set(allMatched).size).toBe(30);
  });

  it('returns has_more=false and no next_cursor when total matches < limit', async () => {
    const leads = buildLeads(3);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: null,
    } as any);

    const result = await service.searchLeads(
      listId,
      [{ field: 'email', operator: 'is_not_empty' }],
      userId,
      20,
    );

    expect(result.success).toBe(true);
    expect(result.leads).toHaveLength(3);
    expect(result.has_more).toBe(false);
    expect(result.next_cursor).toBeUndefined();
  });

  it('treats invalid cursor string as start of list', async () => {
    const leads = buildLeads(2);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: null,
    } as any);

    const result = await service.searchLeads(
      listId,
      [{ field: 'email', operator: 'is_not_empty' }],
      userId,
      10,
      { cursor: 'not-valid-base64-json!!!' },
    );

    expect(result.success).toBe(true);
    expect(result.leads).toHaveLength(2);
    // First underlying call must have been made with no ExclusiveStartKey.
    expect(mockCrmDb.getLeadsByListId).toHaveBeenCalledWith(listId, expect.any(Number), undefined);
  });

  it('accepts legacy page-end cursor format ({listId, leadId}) for back-compat', async () => {
    // Old code emitted pageResult.lastEvaluatedKey directly as the cursor.
    // After upgrade, in-flight cursors of that shape must still work.
    const leads = buildLeads(2);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: null,
    } as any);

    const legacyCursor = Buffer.from(JSON.stringify({ listId, leadId: 'lead-9999' })).toString('base64');

    const result = await service.searchLeads(
      listId,
      [{ field: 'email', operator: 'is_not_empty' }],
      userId,
      10,
      { cursor: legacyCursor },
    );

    expect(result.success).toBe(true);
    // Underlying call must have used the legacy cursor's {listId, leadId} key.
    expect(mockCrmDb.getLeadsByListId).toHaveBeenCalledWith(
      listId,
      expect.any(Number),
      expect.objectContaining({ listId, leadId: 'lead-9999' }),
    );
  });
});

/**
 * ENG-1207 — a truncated page must not be phrased as a complete count.
 *
 * `searchLeads` defaults to `limit || 20` and reported `Found 20 matching lead(s)`
 * whether or not more existed. `has_more`/`next_cursor` were present in the
 * payload, but the human-readable `message` is what a model anchors on, and it
 * asserted a total. In prod session d5898ffd a filter matching 98 of 107 leads
 * reported "Found 20", the model re-issued the same unpaged query six times,
 * concluded there were 20, wrote 17, and told the user the job was complete.
 *
 * NOTE: the scan stops at the limit, so the true total is NOT known here and
 * must not be invented — the message may only say the page is partial.
 */
describe('AgentModeService.searchLeads — truncated-page messaging (ENG-1207)', () => {
  let service: AgentModeService;
  const userId = 'user-1';
  const listId = 'list-1';
  const mockList = { listId, userId, name: 'Test List' };

  const buildLeads = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      leadId: `lead-${String(count - i).padStart(4, '0')}`,
      listId,
      email: `user${i}@example.com`,
      firstName: `First${i}`,
      lastName: `Last${i}`,
      company: `Co${i}`,
      title: 'Engineer',
      customFields: {},
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AgentModeService();
    (mockCrmDb.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
    mockCrmDb.getLeadListById.mockResolvedValue(mockList as any);
  });

  it('does not phrase a truncated page as a total', async () => {
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.searchLeads(listId, [{ field: 'email', operator: 'is_not_empty' }], userId, 20);

    expect(result.has_more).toBe(true);
    expect(result.message).not.toMatch(/^Found 20 matching lead\(s\)$/);
  });

  it('says the page is partial and names the way to continue', async () => {
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.searchLeads(listId, [{ field: 'email', operator: 'is_not_empty' }], userId, 20);

    expect(result.message).toMatch(/first 20/i);
    expect(result.message).toMatch(/more/i);
    expect(result.message).toMatch(/next_cursor/);
  });

  it('does NOT invent a total it never scanned', async () => {
    // Only 20 of 50 were ever examined; any "of N" claim would be fabricated.
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.searchLeads(listId, [{ field: 'email', operator: 'is_not_empty' }], userId, 20);

    expect(result.message).not.toMatch(/of \d+/i);
  });

  it('still reports an exhaustive result as a plain total', async () => {
    // 5 matches, no lastEvaluatedKey -> the scan completed, so 5 IS the total.
    const leads = buildLeads(5);
    mockCrmDb.getLeadsByListId.mockResolvedValue({ items: leads, lastEvaluatedKey: undefined } as any);

    const result = await service.searchLeads(listId, [{ field: 'email', operator: 'is_not_empty' }], userId, 20);

    expect(result.has_more).toBe(false);
    expect(result.message).toBe('Found 5 matching lead(s)');
  });

  it('keeps matchCount as the page length regardless of wording', async () => {
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.searchLeads(listId, [{ field: 'email', operator: 'is_not_empty' }], userId, 20);

    expect(result.matchCount).toBe(20);
    expect(result.leads).toHaveLength(20);
  });
});

/**
 * ENG-1207 AC2 — "same treatment for `get_leads` and any other cursor-paged agent
 * tool with a count in its message."
 *
 * `getLeads` received the identical fix as `searchLeads` but shipped with no test
 * of its own, so the AC was met by inspection rather than by evidence. That is the
 * weaker half of the same defect: the production incident was a MODEL reading
 * "Found 20 lead(s)" as a complete count and stopping, and `get_leads` is the tool
 * it reaches for first. A regression in this wording is invisible to types, to
 * the compiler, and to every other test in the suite.
 */
describe('AgentModeService.getLeads — truncated-page messaging (ENG-1207 AC2)', () => {
  let service: AgentModeService;
  const userId = 'user-1';
  const listId = 'list-1';
  const mockList = { listId, userId, name: 'Test List' };

  const buildLeads = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      leadId: `lead-${String(count - i).padStart(4, '0')}`,
      listId,
      email: `user${i}@example.com`,
      firstName: `First${i}`,
      lastName: `Last${i}`,
      company: `Co${i}`,
      title: 'Engineer',
      customFields: {},
    }));

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AgentModeService();
    (mockCrmDb.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
    mockCrmDb.getLeadListById.mockResolvedValue(mockList as any);
  });

  it('does not phrase a truncated page as a total', async () => {
    // The exact production failure, in the tool the model reaches for first.
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.getLeads(listId, userId, { limit: 20 });

    expect(result.has_more).toBe(true);
    expect(result.message).not.toMatch(/^Found 20 lead\(s\)$/);
  });

  it('says the page is partial and names the way to continue', async () => {
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.getLeads(listId, userId, { limit: 20 });

    expect(result.message).toMatch(/first 20/i);
    expect(result.message).toMatch(/more/i);
    expect(result.message).toMatch(/next_cursor/);
  });

  it('does NOT invent a total it never scanned', async () => {
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.getLeads(listId, userId, { limit: 20 });

    expect(result.message).not.toMatch(/of \d+/i);
  });

  it('still reports an exhaustive result as a plain total', async () => {
    // No cursor back means the listing completed, so the count IS the total and
    // must keep reading as one — over-hedging a complete answer is its own defect.
    const leads = buildLeads(5);
    mockCrmDb.getLeadsByListId.mockResolvedValue({ items: leads, lastEvaluatedKey: undefined } as any);

    const result = await service.getLeads(listId, userId, { limit: 20 });

    expect(result.has_more).toBe(false);
    expect(result.message).toBe('Found 5 lead(s)');
  });

  it('hands back a usable cursor with the truncated page', async () => {
    // The wording tells the model to pass next_cursor; that only helps if one is
    // actually returned.
    const leads = buildLeads(50);
    mockCrmDb.getLeadsByListId.mockResolvedValue({
      items: leads,
      lastEvaluatedKey: { listId, leadId: leads[leads.length - 1].leadId },
    } as any);

    const result = await service.getLeads(listId, userId, { limit: 20 });

    expect(typeof result.next_cursor).toBe('string');
    expect(result.next_cursor.length).toBeGreaterThan(0);
    expect(result.leads).toHaveLength(20);
  });
});

/** ENG-3883: the page with the last matching lead said "more remain", and the next page was empty. */
describe('AgentModeService.searchLeads: the page with the last matching lead (ENG-3883)', () => {
  const lead = (leadId: string, email = 'a@example.com') => ({ leadId, email, customFields: {} });
  const filters = [{ field: 'email', operator: 'is_not_empty' }];
  let lists: Record<string, any[]>;
  let pageEnd: any;

  beforeEach(() => {
    jest.clearAllMocks();
    pageEnd = null;
    lists = { A: [lead('a3'), lead('a2'), lead('a1')], B: [lead('b1')], empty: [] };
    (mockCrmDb.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
    mockCrmDb.getLeadListById.mockImplementation(async (id: string) => (lists[id] ? { listId: id, userId: 'user-1', name: id } : null) as any);
    mockCrmDb.getLeadsByListId.mockImplementation(async (id: string, _limit?: number, key?: any) => {
      const from = key?.leadId ? lists[id].findIndex((l: any) => l.leadId === key.leadId) + 1 : 0;
      return { items: lists[id].slice(from), lastEvaluatedKey: pageEnd } as any;
    });
  });

  const search = (limit: number, options?: any, listId: string | undefined = 'A') =>
    new AgentModeService().searchLeads(listId, filters, 'user-1', limit, options);
  const isLast = (result: any, count: number) => {
    expect(result).toMatchObject({ success: true, has_more: false, message: `Found ${count} matching lead(s)` });
    expect(result.next_cursor).toBeUndefined();
  };

  it('is the last page when the list has as many leads as the limit', async () => {
    isLast(await search(3), 3);
    expect(mockCrmDb.getLeadsByListId).toHaveBeenCalledTimes(1);
  });

  it('is the last page when no later lead matches', async () => {
    lists.A = [lead('a3'), lead('a2'), lead('a1', '')];
    isLast(await search(2), 2);
  });

  it('has more when a later lead matches, also behind one that does not', async () => {
    lists.A = [lead('a3'), lead('a2', ''), lead('a1')];
    const first: any = await search(1);
    expect(first).toMatchObject({ has_more: true, message: expect.stringContaining('more remain') });
    const second: any = await search(1, { cursor: first.next_cursor });
    expect(second.leads.map((l: any) => l.leadId)).toEqual(['a1']);
    isLast(second, 1);
  });

  it('has more when the list has a further page, without reading it', async () => {
    pageEnd = { listId: 'A', leadId: 'a1' };
    expect(await search(3)).toMatchObject({ has_more: true, next_cursor: expect.any(String) });
    expect(mockCrmDb.getLeadsByListId).toHaveBeenCalledTimes(1);
  });

  it('goes on to the next list, and the last lead of the last list ends it', async () => {
    const first: any = await search(3, { listIds: ['A', 'B'] }, undefined);
    expect(first).toMatchObject({ has_more: true, matchCount: 3 });
    const second: any = await search(3, { listIds: ['A', 'B'], cursor: first.next_cursor }, undefined);
    expect(second.leads.map((l: any) => l.leadId)).toEqual(['b1']);
    isLast(second, 1);
    isLast(await search(1, { listIds: ['A', 'B'], cursor: first.next_cursor }, undefined), 1);
  });

  it('is the last page when the only list after it cannot be read', async () => {
    isLast(await search(3, { listIds: ['A', 'gone'] }, undefined), 3);
  });
});
