/** ENG-3876: search_leads over MCP dropped the cursor it had asked for, so every page was the first one. The tool runs against the real route and search. */
import express from 'express';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-1' }; next(); },
}));
jest.mock('../services/tokenUsageService', () => ({ checkTokenUsage: jest.fn().mockResolvedValue({ allowed: true }) }));
jest.mock('../services/db', () => ({
  crmDb: { getLeadListById: jest.fn(), getLeadsByListId: jest.fn(), canOrgMemberAccessList: jest.fn() },
}));
jest.mock('../services/agentModeService', () => ({
  agentModeService: { searchLeads: (...args: any[]) => jest.requireActual('../emma/impl/leads').searchLeads(...args) },
}));
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));

import emmaApiRoutes from '../routes/emmaApi';
import { mcpFetch } from '../mcp/server/httpClient';
import { mcpToolRegistry } from '../mcp/server/registry';
import '../mcp/server/apiTools';
import { crmDb } from '../services/db';

const db = crmDb as jest.Mocked<typeof crmDb>;
const app = express().use(express.json()).use('/api/emma', emmaApiRoutes);
const LEADS = Array.from({ length: 450 }, (_, i) => ({
  listId: 'list-A', leadId: `lead-${String(i).padStart(3, '0')}`, email: `p${i}@x.com`, company: i % 2 ? 'Acme' : 'Other', customFields: {},
}));

const tool = async (args: Record<string, unknown>) => {
  const result: any = await (mcpToolRegistry as any).getTool('search_leads').execute({ list_id: 'list-A', filters: [], ...args }, { userId: 'user-1' });
  return JSON.parse(result.content[0].text);
};
const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

beforeEach(() => {
  jest.clearAllMocks();
  (db.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
  db.getLeadListById.mockImplementation(async (id: string) => ({ listId: id, userId: 'user-1', name: id }) as any);
  (db.getLeadsByListId as jest.Mock).mockImplementation(async (_id: string, size: number, after?: { leadId: string }) => {
    const start = after ? LEADS.findIndex(lead => lead.leadId === after.leadId) + 1 : 0;
    const items = LEADS.slice(start, start + size);
    return { items, lastEvaluatedKey: start + size < LEADS.length ? { listId: 'list-A', leadId: items[items.length - 1].leadId } : null };
  });
  (mcpFetch as jest.Mock).mockImplementation(async ({ path, body }: any) => {
    const res = await request(app).post(path).send(body);
    if (res.status !== 200) throw new Error(`API error (${res.status}): ${res.body.message}`);
    return res.body;
  });
});

it.each([
  ['a filter', { filters: [{ field: 'company', operator: 'equals', value: 'Acme' }] }, 225],
  ['a search', { search: 'acme' }, 225],
  ['neither', {}, 450],
])('following next_cursor with %s gives every lead once and then ends', async (_name, args, total) => {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await tool({ ...args, limit: 40, ...(cursor ? { cursor } : {}) });
    seen.push(...page.leads.map((lead: any) => lead.leadId));
    cursor = page.next_cursor;
    pages += 1;
  } while (cursor && pages < 20);

  expect(cursor).toBeUndefined();
  expect(seen).toHaveLength(total);
  expect(new Set(seen).size).toBe(total);
});

it('a search that matches nothing finds nothing', async () => {
  expect(await tool({ search: 'zzzz-none' })).toMatchObject({ success: true, matchCount: 0 });
});

it.each([
  'zzz', 5, ['x'],
  cursorOf(null), cursorOf('lead-010'), cursorOf({ listId: 'list-A' }), cursorOf({ listId: 'list-A', leadId: { x: 1 } }),
  cursorOf({ listId: 'list-B', leadId: 'lead-010' }), cursorOf({ leadId: 'lead-010' }),
  cursorOf({ listIds: ['list-B'], currentIdx: 0, leadId: 'lead-010', listId: 'list-A' }),
])('the cursor %j is refused instead of starting again from the first page', async (cursor) => {
  await expect(tool({ cursor })).rejects.toThrow('cursor must be the next_cursor of an earlier answer');
  expect(db.getLeadsByListId).not.toHaveBeenCalled();
});

it('a search that is not text is refused', async () => {
  await expect(tool({ search: { x: 1 } })).rejects.toThrow('search must be text');
});

it.each([{}, { cursor: null, search: null }, { cursor: '', search: '' }])('%j starts from the first page', async (args) => {
  const page = await tool({ ...args, limit: 1 });
  expect(page.leads.map((lead: any) => lead.leadId)).toEqual(['lead-000']);
  expect(page.next_cursor).toBeTruthy();
});
