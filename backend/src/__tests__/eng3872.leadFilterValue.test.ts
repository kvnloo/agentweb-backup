/** ENG-3872: a filter without the value it needs matched every lead: a wrong answer in search_leads, the whole list in delete_leads_by_filter. less_than matched empty fields. */
jest.mock('../services/db', () => ({
  crmDb: { getLeadListById: jest.fn(), getLeadsByListId: jest.fn(), canOrgMemberAccessList: jest.fn(), deleteLead: jest.fn() },
}));
jest.mock('../services/crmAccessControl', () => ({ canDestructiveCrmList: jest.fn().mockResolvedValue(true), CRM_EDITOR_REQUIRED_MESSAGE: 'no' }));

import { searchLeads, deleteLeadsByFilter } from '../emma/impl/leads';
import { crmDb } from '../services/db';

const db = crmDb as jest.Mocked<typeof crmDb>;
const search = (filter: unknown) => searchLeads('list-A', [filter] as any, 'user-1', 100);
const remove = (filters: unknown, confirm?: boolean) => deleteLeadsByFilter('list-A', filters as any, 'user-1', confirm);
const deleted = () => (db.deleteLead as jest.Mock).mock.calls.map(call => call[1]);

beforeEach(() => {
  jest.clearAllMocks();
  (db.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
  db.getLeadListById.mockImplementation(async (id: string) => ({ listId: id, userId: 'user-1', name: id }) as any);
  db.getLeadsByListId.mockResolvedValue({
    items: [
      { leadId: 'acme', email: 'a@x.com', company: 'Acme', phone: '+1 200', dealValue: 5, icpMatch: { score: 0 }, customFields: {} },
      { leadId: 'other', email: 'b@x.com', company: 'Other Co', phone: '+1 333', dealValue: 50, engagementCount: 2, customFields: {} },
      { leadId: 'none', email: 'c@x.com', company: '', customFields: {} },
    ],
    lastEvaluatedKey: null,
  } as any);
});

const incomplete = [
  { field: 'company', operator: 'contains' },
  { field: 'company', operator: 'contains', val: 'Acme' },
  { field: 'company', operator: 'contains', value: '' },
  { field: 'company', operator: 'contains', value: [] },
  { field: 'company', operator: 'starts_with', value: null },
  { field: 'company', operator: 'greater_than' },
  { field: 'dealValue', operator: 'less_than', value: '' },
  { field: 'company', operator: 'equals' },
  { field: 'company', operator: 'not_equals' },
  { field: 'company', operator: 'contains', value: { x: 1 } },
  { field: 'company', operator: 'equals', value: ['Acme'] },
  { field: 'icpScore', operator: 'less_than', value: { v: 30 } },
];
const badLists = ['in', 'not_in'].flatMap(operator => ['Acme', [], [{ x: 1 }], null].map(value => ({ field: 'company', operator, value })));

it.each([...incomplete, ...badLists, { field: 'company', operator: 'ilike' }, { field: 'company', operator: 'in' }, { field: 'company', operator: 'not_in' }])(
  'search_leads refuses %j', async (filter) => {
    const result = await search(filter);
    expect(result).toMatchObject({ success: false, message: 'Nothing was searched' });
    expect(result.error).toMatch(/^filters\[0\].*value/);
    expect(db.getLeadsByListId).not.toHaveBeenCalled();
  });

it.each([
  ...incomplete.map(filter => ({ filters: [filter] })),
  { filters: [{ field: 'company', operator: 'eq', value: 'Acme' }] },
  { filters: [{ field: 'company', operator: 'not_in', value: [] }] },
  { filters: [{ operator: 'is_empty' }] },
  { filters: [{ field: 'company', operator: 'equals', value: 'Acme' }, { field: 'email', operator: 'contains' }] },
  { filters: { field: 'company', operator: 'is_empty' } },
  { filters: 'company is_empty' },
])('delete_leads_by_filter deletes nothing for %j, also when confirmed', async ({ filters }) => {
  for (const confirm of [undefined, true]) {
    expect(await remove(filters, confirm)).toMatchObject({ success: false, message: 'Nothing was deleted' });
  }
  expect(db.getLeadsByListId).not.toHaveBeenCalled();
  expect(db.deleteLead).not.toHaveBeenCalled();
});

it.each([
  [{ field: 'company', operator: 'contains', value: 'acme' }, ['acme']],
  [{ field: 'company', operator: 'contains', value: ' ' }, ['other']],
  [{ field: 'phone', operator: 'contains', value: 0 }, ['acme']],
  [{ field: 'company', operator: 'starts_with', value: 'Oth' }, ['other']],
  [{ field: 'company', operator: 'equals', value: '' }, ['none']],
  [{ field: 'company', operator: 'not_equals', value: '' }, ['acme', 'other']],
  [{ field: 'company', operator: 'is_empty' }, ['none']],
  [{ field: 'company', operator: 'is_not_empty' }, ['acme', 'other']],
  [{ field: 'dealValue', operator: 'greater_than', value: 0 }, ['acme', 'other']],
  [{ field: 'dealValue', operator: 'greater_than', value: -1 }, ['acme', 'other']],
  [{ field: 'dealValue', operator: 'less_than', value: 10 }, ['acme']],
  [{ field: 'company', operator: 'less_than', value: 'B' }, ['acme']],
  [{ field: 'icpScore', operator: 'less_than', value: 30 }, ['acme']],
  [{ field: 'engagementCount', operator: 'less_than', value: 1 }, ['acme', 'none']],
])('%j finds and deletes %j', async (filter, ids) => {
  expect((await search(filter)).leads.map((l: any) => l.leadId)).toEqual(ids);
  expect(await remove([filter])).toMatchObject({ success: true, matchCount: ids.length, requiresConfirmation: true });
  expect(db.deleteLead).not.toHaveBeenCalled();
  expect(await remove([filter], true)).toMatchObject({ success: true, successCount: ids.length });
  expect(deleted()).toEqual(ids);
});

describe('0, false and an empty field are three different values', () => {
  beforeEach(() => {
    db.getLeadsByListId.mockResolvedValue({
      items: [
        { leadId: 'zero', dealValue: 0, engagementCount: 0, icpMatch: { score: 0, isMatch: false }, customFields: { vip: false } },
        { leadId: 'none', customFields: {} },
        { leadId: 'five', dealValue: 5, engagementCount: 5, icpMatch: { score: 90, isMatch: true }, customFields: { vip: true } },
      ],
      lastEvaluatedKey: null,
    } as any);
  });

  it.each([
    ['icpScore', 'equals', 0, ['zero']],
    ['dealValue', 'equals', 0, ['zero']],
    ['dealValue', 'equals', '0', ['zero']],
    ['dealValue', 'equals', '', ['none']],
    ['dealValue', 'not_equals', 0, ['none', 'five']],
    ['vip', 'equals', false, ['zero']],
    ['vip', 'equals', 'true', ['five']],
    // search_leads shows these two as 0 and false when the lead has none
    ['engagementCount', 'equals', 0, ['zero', 'none']],
    ['engagementCount', 'equals', '', ['none']],
    ['icpMatch', 'equals', false, ['zero', 'none']],
    ['icpMatch', 'equals', 'false', ['zero', 'none']],
    ['icpMatch', 'not_equals', false, ['five']],
  ])('%s %s %j finds and deletes %j', async (field, operator, value, ids) => {
    const filter = { field, operator, value };
    expect((await search(filter)).leads.map((l: any) => l.leadId)).toEqual(ids);
    expect(await remove([filter], true)).toMatchObject({ success: true, successCount: ids.length });
    expect(deleted()).toEqual(ids);
  });
});
