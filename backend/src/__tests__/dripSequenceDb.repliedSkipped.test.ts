/** ENG-3401: people who replied to our outreach are not enrolled, and the answer says how many and why. */
const mockTransactWrite = jest.fn(() => ({ promise: () => Promise.resolve({}) }));
jest.mock('aws-sdk', () => {
  const client = () => ({ query: jest.fn(() => ({ promise: () => Promise.resolve({ Items: [] }) })), transactWrite: mockTransactWrite });
  const AWS = { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
  return { __esModule: true, default: AWS, ...AWS };
});
const mockCheck = jest.fn();
jest.mock('../services/outreachStop', () => ({ enrollmentStopCheck: (...a: any[]) => mockCheck(...a), leftOutNote: (r: number, n: number) => `note ${r}/${n}` }));
import { dripSequenceDb } from '../services/dripSequenceDb';

const input = (n: number, over = {}) => ({ sequenceId: 's', userId: 'u', listId: 'l', leadId: `lead-${n}`, leadEmail: `p${n}@x.com`, ...over });
const inputs = [1, 2, 3, 4].map((n) => input(n));
beforeEach(() => jest.clearAllMocks());

it('leaves them out and reports how many and why', async () => {
  mockCheck.mockResolvedValue(async (i: any) => ({ 'lead-2': 'replied', 'lead-3': 'not_interested' } as any)[i.leadId] ?? null);
  expect(await dripSequenceDb.bulkEnroll(inputs)).toEqual({ enrolled: 2, skipped: 2, enrolledLeadIds: ['lead-1', 'lead-4'], skippedReplied: 1, skippedNotInterested: 1, skippedNote: 'note 1/1' });
  expect(mockCheck).toHaveBeenCalledTimes(1); // the setting is read once
});

it('answers exactly as before when the setting stops nobody', async () => {
  mockCheck.mockResolvedValue(null);
  expect(await dripSequenceDb.bulkEnroll(inputs)).toEqual({ enrolled: 4, skipped: 0, enrolledLeadIds: ['lead-1', 'lead-2', 'lead-3', 'lead-4'] });
});

it('a form the person sent enrolls them without asking, and says so on the enrollment', async () => {
  mockCheck.mockResolvedValue(async () => 'not_interested');
  expect(await dripSequenceDb.bulkEnroll([input(1, { inbound: true })])).toMatchObject({ enrolled: 1, skipped: 0 });
  expect(JSON.stringify(mockTransactWrite.mock.calls)).toContain('"inbound":true');
});

it('a single enrolment (a LinkedIn connection was accepted) answers null for them', async () => {
  mockCheck.mockResolvedValue(async () => 'replied');
  expect(await dripSequenceDb.enrollLead(input(1))).toBeNull();
  expect(mockTransactWrite).not.toHaveBeenCalled();
});
