/**
 * ENG-1611 acceptance: GET /api/tasks reads a bounded number of rows' details for a large account.
 * The real controller and the real taskDb run; only DynamoDB is replaced.
 */
const queries: any[] = [];
const taskRows: Record<string, any[]> = {};

jest.mock('aws-sdk', () => ({
  config: { update: jest.fn() },
  DynamoDB: {
    DocumentClient: jest.fn(() => ({
      query: jest.fn((params: any) => ({
        promise: async () => {
          queries.push(params);
          const table = params.TableName as string;
          if (table.endsWith('AW-Tasks')) return { Items: (taskRows[params.ExpressionAttributeValues[':userId']] ?? []).map((t) => ({ ...t })) };
          if (table.endsWith('AW-TaskExecutions')) return { Items: [{ executionId: `e-${params.ExpressionAttributeValues[':taskId']}` }] };
          return { Items: [] };
        },
      })),
    })),
  },
  S3: jest.fn(() => ({})),
  SecretsManager: jest.fn(() => ({})),
}));

import { getTasks } from '../controllers/tasks';
import { userDb, orgDb } from '../services/db';

const tasksOf = (uid: string, n: number) => Array.from({ length: n }, (_, i) => ({
  taskId: `${uid}-${i}`, userId: uid, createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
}));
const detailReads = () => queries.filter((q) => !q.TableName.endsWith('AW-Tasks'));

async function get(query: any = {}): Promise<{ status: number; body: any }> {
  const out = { status: 200, body: undefined as any };
  const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = b; return res; } };
  await getTasks({ user: { userId: 'me' }, query } as any, res);
  return out;
}

describe('GET /api/tasks pages', () => {
  beforeEach(() => {
    queries.length = 0;
    taskRows.me = tasksOf('me', 600);
    taskRows.mate = tasksOf('mate', 400);
    jest.spyOn(userDb, 'getUserById').mockResolvedValue({ userId: 'me', orgId: 'org' } as any);
    jest.spyOn(orgDb, 'getOrgById').mockResolvedValue({ orgId: 'org', shareSettings: { knowledgeBase: { enabled: true } } } as any);
    jest.spyOn(orgDb, 'getOrgMembers').mockResolvedValue([{ userId: 'me' }, { userId: 'mate' }] as any);
  });

  it('a page of 50 out of 1,000 tasks reads the details of those 50 only', async () => {
    const { body } = await get({ limit: '50' });
    expect(body.items).toHaveLength(50);
    expect(body.items[0]).toMatchObject({ taskId: 'me-599', latestExecution: { executionId: 'e-me-599' }, scheduleCount: 0, subscriberCount: 0 });
    expect(detailReads()).toHaveLength(150);
  });

  it('walks all 1,000 tasks in capped pages, newest first, with no repeat', async () => {
    const seen: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const { body }: any = await get({ limit: '5000', ...(cursor ? { cursor } : {}) });
      expect(body.items.length).toBeLessThanOrEqual(200);
      seen.push(...body.items);
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 20);
    expect(pages).toBe(5);
    expect(new Set(seen.map((t) => t.taskId)).size).toBe(1000);
    const dates = seen.map((t) => t.createdAt);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it('does not list a teammate\'s tasks when knowledge base sharing is off', async () => {
    jest.spyOn(orgDb, 'getOrgById').mockResolvedValue({ orgId: 'org' } as any);
    const { body } = await get({ limit: '200' });
    expect(body.items.every((t: any) => t.userId === 'me')).toBe(true);
  });

  it('keeps the plain array, with details, without limit or cursor', async () => {
    taskRows.me = tasksOf('me', 3);
    taskRows.mate = tasksOf('mate', 2);
    const { body } = await get();
    expect(body.map((t: any) => t.taskId)).toEqual(['me-0', 'me-1', 'me-2', 'mate-0', 'mate-1']);
    expect(body[0].latestExecution).toEqual({ executionId: 'e-me-0' });
  });

  it('answers 400 to a malformed cursor before any task is read', async () => {
    expect((await get({ cursor: '%%' })).status).toBe(400);
    expect(queries).toHaveLength(0);
  });
});
