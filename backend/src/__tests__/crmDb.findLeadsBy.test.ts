// Tests for the three cross-tenant lookup methods used by CRM-history Tier 0:
//   - findLeadsByEmail (EmailLookupIndex GSI)
//   - findLeadsByLinkedin (LinkedinLookupIndex GSI)
//   - findLeadsByNameCompany (NameCompanyLookupIndex GSI)
//
// All three: Query against the relevant GSI with ScanIndexForward false
// (freshest by updatedAt), Limit 10, return LeadRecord[].

const queryPromiseMock = jest.fn();
const querySpy: jest.Mock = jest.fn(() => ({ promise: queryPromiseMock }));
const batchGetPromiseMock = jest.fn();
const batchGetSpy: jest.Mock = jest.fn(() => ({ promise: batchGetPromiseMock }));

jest.mock('aws-sdk', () => ({
  config: { update: jest.fn() },
  DynamoDB: {
    DocumentClient: jest.fn(() => ({
      query: querySpy,
      get: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
      put: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
      update: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
      delete: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
      scan: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({ Items: [] }) })),
      batchGet: batchGetSpy,
      batchWrite: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
    })),
  },
  S3: jest.fn(() => ({
    upload: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ Location: '', Key: '' }) }),
    getObject: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
    getSignedUrl: jest.fn(),
  })),
  SecretsManager: jest.fn(() => ({
    getSecretValue: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ SecretString: '{}' }) }),
  })),
}));

import { crmDb } from '../services/db';

function lastQueryParams(): any {
  const call = querySpy.mock.calls[querySpy.mock.calls.length - 1];
  if (!call) throw new Error('query was not called');
  return call[0];
}

describe('crmDb.findLeadsByEmail', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns [] without calling DDB when email is empty/whitespace', async () => {
    expect(await crmDb.findLeadsByEmail('')).toEqual([]);
    expect(await crmDb.findLeadsByEmail('   ')).toEqual([]);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('returns [] when no leads match', async () => {
    queryPromiseMock.mockResolvedValue({ Items: [] });
    expect(await crmDb.findLeadsByEmail('nope@nope.com')).toEqual([]);
    expect(querySpy).toHaveBeenCalledTimes(1);
  });

  it('queries EmailLookupIndex with ScanIndexForward false and Limit 10', async () => {
    queryPromiseMock.mockResolvedValue({
      Items: [{ leadId: 'lead-a', email: 'jane@acme.com', userId: 'user-1' }],
    });
    const result = await crmDb.findLeadsByEmail('Jane@Acme.com');

    const params = lastQueryParams();
    expect(params.IndexName).toBe('EmailLookupIndex');
    expect(params.ScanIndexForward).toBe(false);
    expect(params.Limit).toBe(10);
    expect(params.ExpressionAttributeValues[':email']).toBe('jane@acme.com');
    expect(result).toHaveLength(1);
    expect(result[0].leadId).toBe('lead-a');
  });

  it('returns multiple matches in DDB-returned order (already sorted by sort key updatedAt desc)', async () => {
    queryPromiseMock.mockResolvedValue({
      Items: [
        { leadId: 'fresh', email: 'jane@acme.com', updatedAt: '2026-05-12T10:00:00Z' },
        { leadId: 'stale', email: 'jane@acme.com', updatedAt: '2026-01-01T00:00:00Z' },
      ],
    });
    const result = await crmDb.findLeadsByEmail('jane@acme.com');
    expect(result.map(r => r.leadId)).toEqual(['fresh', 'stale']);
  });
});

describe('crmDb.findLeadsByLinkedin', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns [] without calling DDB when linkedin is empty', async () => {
    expect(await crmDb.findLeadsByLinkedin('')).toEqual([]);
    expect(await crmDb.findLeadsByLinkedin('   ')).toEqual([]);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('queries LinkedinLookupIndex with the trimmed linkedin value', async () => {
    queryPromiseMock.mockResolvedValue({ Items: [] });
    await crmDb.findLeadsByLinkedin('  https://linkedin.com/in/jane  ');

    const params = lastQueryParams();
    expect(params.IndexName).toBe('LinkedinLookupIndex');
    expect(params.ScanIndexForward).toBe(false);
    expect(params.Limit).toBe(10);
    expect(params.ExpressionAttributeValues[':linkedin']).toBe('https://linkedin.com/in/jane');
  });

  it('returns matching leads', async () => {
    queryPromiseMock.mockResolvedValue({
      Items: [{ leadId: 'lead-li', linkedin: 'https://linkedin.com/in/jane' }],
    });
    const result = await crmDb.findLeadsByLinkedin('https://linkedin.com/in/jane');
    expect(result).toHaveLength(1);
  });
});

describe('crmDb.findLeadsByNameCompany', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns [] without calling DDB when any of f/l/c is missing', async () => {
    expect(await crmDb.findLeadsByNameCompany('', 'Doe', 'Acme')).toEqual([]);
    expect(await crmDb.findLeadsByNameCompany('Jane', '', 'Acme')).toEqual([]);
    expect(await crmDb.findLeadsByNameCompany('Jane', 'Doe', '')).toEqual([]);
    expect(await crmDb.findLeadsByNameCompany('  ', 'Doe', 'Acme')).toEqual([]);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('queries NameCompanyLookupIndex with synthesized lowercased key', async () => {
    queryPromiseMock.mockResolvedValue({ Items: [] });
    await crmDb.findLeadsByNameCompany('Jane', 'Doe', 'Acme Inc');

    const params = lastQueryParams();
    expect(params.IndexName).toBe('NameCompanyLookupIndex');
    expect(params.ScanIndexForward).toBe(false);
    expect(params.Limit).toBe(10);
    expect(params.ExpressionAttributeValues[':nameCompanyKey']).toBe('jane|doe|acme inc');
  });

  it('returns matching leads', async () => {
    queryPromiseMock.mockResolvedValue({
      Items: [{ leadId: 'lead-nc', nameCompanyKey: 'jane|doe|acme' }],
    });
    const result = await crmDb.findLeadsByNameCompany('Jane', 'Doe', 'Acme');
    expect(result).toHaveLength(1);
  });
});

describe('crmDb.findLeadsByLinkedinPaged (ENG-3401)', () => {
  beforeEach(() => { jest.clearAllMocks(); queryPromiseMock.mockReset(); });
  const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ leadId: `l${from + i}`, listId: 'x' }));

  it('empty value: nothing read, complete', async () => {
    expect(await crmDb.findLeadsByLinkedinPaged('  ')).toEqual({ items: [], complete: true });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('walks LinkedinLookupIndex page by page until it ends, returning only the attributes asked for: complete', async () => {
    queryPromiseMock.mockResolvedValueOnce({ Items: rows(100), LastEvaluatedKey: { k: 1 } }).mockResolvedValueOnce({ Items: rows(5, 100) });
    const r = await crmDb.findLeadsByLinkedinPaged('https://www.linkedin.com/in/pat', { pageSize: 100, maxRows: 2000, attributes: ['listId', 'email'] });
    expect(r.items).toHaveLength(105);
    expect(r.complete).toBe(true);
    expect(querySpy).toHaveBeenCalledTimes(2);
    expect(lastQueryParams()).toMatchObject({
      IndexName: 'LinkedinLookupIndex', KeyConditionExpression: '#lk = :linkedin', Limit: 100, ExclusiveStartKey: { k: 1 },
      ProjectionExpression: '#p0, #p1', ExpressionAttributeNames: { '#lk': 'linkedin', '#p0': 'listId', '#p1': 'email' },
    });
  });

  it('the budget is in rows: never more than maxRows rows plus a one-row probe; rows left past it: not complete', async () => {
    queryPromiseMock.mockResolvedValue({ Items: rows(100), LastEvaluatedKey: { k: 1 } });
    const r = await crmDb.findLeadsByLinkedinPaged('x', { pageSize: 100, maxRows: 250 });
    expect(r.complete).toBe(false);
    expect(querySpy.mock.calls.map((c: any[]) => c[0].Limit)).toEqual([100, 100, 50, 1]);
    expect(r.items).toHaveLength(300); // as the mock returned; the real index returns at most Limit
  });

  it('exactly the budget, and nothing after it: complete (the probe finds no row)', async () => {
    queryPromiseMock
      .mockResolvedValueOnce({ Items: rows(100), LastEvaluatedKey: { k: 1 } })
      .mockResolvedValueOnce({ Items: rows(100, 100), LastEvaluatedKey: { k: 2 } }) // DynamoDB hands back a key when the page is full, even at the end
      .mockResolvedValueOnce({ Items: [] });
    expect(await crmDb.findLeadsByLinkedinPaged('x', { pageSize: 100, maxRows: 200 })).toMatchObject({ complete: true });
    expect(querySpy).toHaveBeenCalledTimes(3);
    expect(querySpy.mock.calls[2][0]).toMatchObject({ Limit: 1, ExclusiveStartKey: { k: 2 } });
  });

  it('a failed read throws', async () => {
    queryPromiseMock.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ProvisionedThroughputExceededException' }));
    await expect(crmDb.findLeadsByLinkedinPaged('x')).rejects.toThrow();
  });
});

describe('crmDb.getLeadListOwners (ENG-3401)', () => {
  beforeEach(() => { jest.clearAllMocks(); batchGetPromiseMock.mockReset(); });
  const table = (params: any) => Object.keys(params.RequestItems)[0];

  it('1,000 rows across 50 lists: one batch read of the 50 distinct lists, owner and id only; a missing list maps to undefined', async () => {
    const listIds = Array.from({ length: 1000 }, (_, i) => `list${i % 50}`);
    batchGetPromiseMock.mockImplementation(async () => {
      const params = batchGetSpy.mock.calls[batchGetSpy.mock.calls.length - 1][0];
      const keys = params.RequestItems[table(params)].Keys as Array<{ listId: string }>;
      return { Responses: { [table(params)]: keys.filter((k) => k.listId !== 'list7').map((k) => ({ listId: k.listId, userId: `u-${k.listId}` })) } };
    });
    const owners = await crmDb.getLeadListOwners(listIds);
    expect(batchGetSpy).toHaveBeenCalledTimes(1);
    const params = batchGetSpy.mock.calls[0][0];
    expect(params.RequestItems[table(params)].Keys).toHaveLength(50);
    expect(params.RequestItems[table(params)]).toMatchObject({ ProjectionExpression: 'listId, #u', ExpressionAttributeNames: { '#u': 'userId' } });
    expect(owners.get('list3')).toBe('u-list3');
    expect(owners.has('list7')).toBe(true);
    expect(owners.get('list7')).toBeUndefined();
  });

  it('more than 100 lists: 100 keys a call; unprocessed keys retried; still unprocessed after a few tries: throws', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `L${i}`);
    batchGetPromiseMock.mockImplementation(async () => {
      const params = batchGetSpy.mock.calls[batchGetSpy.mock.calls.length - 1][0];
      const keys = params.RequestItems[table(params)].Keys as Array<{ listId: string }>;
      return { Responses: { [table(params)]: keys.slice(1).map((k) => ({ listId: k.listId, userId: 'u' })) }, UnprocessedKeys: keys.length > 1 ? { [table(params)]: { Keys: keys.slice(0, 1) } } : {} };
    });
    const owners = await crmDb.getLeadListOwners(ids);
    expect(batchGetSpy.mock.calls.map((c: any[]) => c[0].RequestItems[table(c[0])].Keys.length)).toEqual([100, 1, 50, 1]);
    expect(owners.size).toBe(150);
    batchGetSpy.mockClear();
    batchGetPromiseMock.mockImplementation(async () => {
      const params = batchGetSpy.mock.calls[batchGetSpy.mock.calls.length - 1][0];
      return { Responses: {}, UnprocessedKeys: { [table(params)]: { Keys: params.RequestItems[table(params)].Keys } } };
    });
    // Waits are recorded, not slept.
    const waits: number[] = [];
    const sleep = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => { waits.push(ms); fn(); return 0 as any; }) as any);
    try {
      await expect(crmDb.getLeadListOwners(['a'])).rejects.toThrow('Some lead list owners could not be read');
    } finally { sleep.mockRestore(); }
    expect(batchGetSpy).toHaveBeenCalledTimes(6);
    expect(waits).toEqual([50, 100, 200, 400, 800]); // about 1.55 s in all, then it throws
  });

  it('keys left unprocessed five times and read on the sixth try: answered, not thrown', async () => {
    let calls = 0;
    batchGetPromiseMock.mockImplementation(async () => {
      const params = batchGetSpy.mock.calls[batchGetSpy.mock.calls.length - 1][0];
      calls++;
      return calls < 6
        ? { Responses: {}, UnprocessedKeys: { [table(params)]: { Keys: params.RequestItems[table(params)].Keys } } }
        : { Responses: { [table(params)]: [{ listId: 'a', userId: 'u-a' }] } };
    });
    const sleep = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0 as any; }) as any);
    try {
      expect((await crmDb.getLeadListOwners(['a'])).get('a')).toBe('u-a');
    } finally { sleep.mockRestore(); }
    expect(batchGetSpy).toHaveBeenCalledTimes(6);
  });

  it('no lists: nothing read', async () => {
    expect((await crmDb.getLeadListOwners([])).size).toBe(0);
    expect(batchGetSpy).not.toHaveBeenCalled();
  });
});

describe('crmDb.findAllLeadsByEmail cap warning', () => {
  beforeEach(() => jest.clearAllMocks());

  it('warns when the cap is reached; quietCap silences it for a first-match caller, with the same result', async () => {
    queryPromiseMock.mockResolvedValue({ Items: [{ leadId: 'a', email: 'x@y.com' }, { leadId: 'b', email: 'x@y.com' }] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const loud = await crmDb.findAllLeadsByEmail('x@y.com', 1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('hit the 1-row cap'));
      warn.mockClear();
      const quiet = await crmDb.findAllLeadsByEmail('x@y.com', 1, undefined, { quietCap: true });
      expect(warn).not.toHaveBeenCalled();
      expect(quiet).toEqual(loud);
    } finally { warn.mockRestore(); }
  });
});
