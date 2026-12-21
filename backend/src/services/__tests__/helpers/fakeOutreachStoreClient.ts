/**
 * ENG-3401: an in-memory stand-in for the DocumentClient outreachStopStore uses. It keeps the conditions the store writes with (attribute_not_exists(pk), rev = :rev),
 * so a test that races two writers sees what DynamoDB would do. `calls` counts each operation; `fail` makes the next calls of one operation throw.
 */
export interface FakeStoreClient {
  items: Map<string, any>;
  calls: Record<string, number>;
  fail: Partial<Record<'get' | 'put' | 'update' | 'delete' | 'batchGet' | 'query', { code: string; times: number }>>;
  /** Keys batchGet leaves unprocessed this many times before answering them. */
  unprocessedRounds: number;
  /** A query answers at most this many items per page (with LastEvaluatedKey), as DynamoDB does; 0 = all of them. */
  pageSize: number;
  get: any; put: any; update: any; delete: any; batchGet: any; query: any;
}

const keyOf = (k: { pk: string; sk: string }) => `${k.pk}|${k.sk}`;
const conditional = () => Object.assign(new Error('The conditional request failed'), { code: 'ConditionalCheckFailedException' });

export function fakeOutreachStoreClient(): FakeStoreClient {
  const c: FakeStoreClient = {
    items: new Map(), calls: {}, fail: {}, unprocessedRounds: 0, pageSize: 0,
    get: undefined, put: undefined, update: undefined, delete: undefined, batchGet: undefined, query: undefined,
  };
  const op = (name: keyof FakeStoreClient['fail'], run: (p: any) => any) => (p: any) => ({
    promise: async () => {
      c.calls[name] = (c.calls[name] ?? 0) + 1;
      const f = c.fail[name];
      if (f && f.times > 0) { f.times--; throw Object.assign(new Error(f.code), { code: f.code }); }
      return run(structuredClone(p));
    },
  });
  const check = (p: any, existing: any) => {
    if (!p.ConditionExpression) return;
    if (p.ConditionExpression === 'attribute_not_exists(pk)') { if (existing) throw conditional(); return; }
    if (p.ConditionExpression === 'rev = :rev') { if (!existing || existing.rev !== p.ExpressionAttributeValues[':rev']) throw conditional(); return; }
    throw new Error(`fake store: unknown condition ${p.ConditionExpression}`);
  };
  c.get = op('get', (p) => ({ Item: structuredClone(c.items.get(keyOf(p.Key))) }));
  c.put = op('put', (p) => { check(p, c.items.get(keyOf(p.Item))); c.items.set(keyOf(p.Item), p.Item); return {}; });
  c.delete = op('delete', (p) => { c.items.delete(keyOf(p.Key)); return {}; });
  c.update = op('update', (p) => {
    const existing = c.items.get(keyOf(p.Key));
    check(p, existing);
    if (p.UpdateExpression !== 'SET resumedAt = :now, resumedBy = :by, seenAt = :seen, rev = :next, updatedAt = :now') throw new Error('fake store: unknown update');
    const v = p.ExpressionAttributeValues;
    c.items.set(keyOf(p.Key), { ...existing, resumedAt: v[':now'], resumedBy: v[':by'], seenAt: v[':seen'], rev: v[':next'], updatedAt: v[':now'] });
    return {};
  });
  c.query = op('query', (p) => {
    if (p.KeyConditionExpression !== 'pk = :pk') throw new Error('fake store: unknown query');
    // As DynamoDB: in sort-key order (reversed by ScanIndexForward false), from ExclusiveStartKey, at most Limit (and pageSize) items, LastEvaluatedKey when there are more.
    let items = [...c.items.values()].filter((i) => i.pk === p.ExpressionAttributeValues[':pk']).sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
    if (p.ScanIndexForward === false) items.reverse();
    if (p.ExclusiveStartKey) items = items.slice(items.findIndex((i) => i.sk === p.ExclusiveStartKey.sk) + 1);
    const size = Math.min(p.Limit ?? Infinity, c.pageSize || Infinity);
    const page = items.slice(0, size);
    return { Items: page.map((i) => structuredClone(i)), ...(items.length > page.length ? { LastEvaluatedKey: { pk: page[page.length - 1].pk, sk: page[page.length - 1].sk } } : {}) };
  });
  c.batchGet = op('batchGet', (p) => {
    const [table, req] = Object.entries(p.RequestItems)[0] as [string, any];
    if (req.Keys.length > 100) throw new Error('fake store: more than 100 keys');
    if (c.unprocessedRounds > 0) { c.unprocessedRounds--; return { Responses: { [table]: [] }, UnprocessedKeys: { [table]: { Keys: req.Keys } } }; }
    return { Responses: { [table]: req.Keys.map((k: any) => c.items.get(keyOf(k))).filter(Boolean).map((i: any) => structuredClone(i)) } };
  });
  return c;
}
