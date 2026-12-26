/** ENG-3401: people who replied to our outreach are not enrolled, and the answer says how many and why. */
const mockTransactWrite = jest.fn(() => ({ promise: () => Promise.resolve({}) }));
jest.mock('aws-sdk', () => {
  const client = () => ({ query: jest.fn(() => ({ promise: () => Promise.resolve({ Items: [] }) })), transactWrite: mockTransactWrite });
  const AWS = { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
  return { __esModule: true, default: AWS, ...AWS };
});
const mockCheck = jest.fn();
jest.mock('../services/outreachStop', () => ({ enrollmentStops: (...a: any[]) => mockCheck(...a), leftOutNote: (r: number, n: number) => `note ${r}/${n}` }));
import { dripSequenceDb } from '../services/dripSequenceDb';

const input = (n: number, over = {}) => ({ sequenceId: 's', userId: 'u', listId: 'l', leadId: `lead-${n}`, leadEmail: `p${n}@x.com`, ...over });
const inputs = [1, 2, 3, 4].map((n) => input(n));
beforeEach(() => jest.clearAllMocks());

it('leaves them out and reports how many and why', async () => {
  mockCheck.mockResolvedValue((i: any) => ({ 'p2@x.com': 'replied', 'p3@x.com': 'not_interested' } as any)[i.leadEmail] ?? null);
  expect(await dripSequenceDb.bulkEnroll(inputs)).toEqual({ enrolled: 2, skipped: 2, enrolledLeadIds: ['lead-1', 'lead-4'], skippedReplied: 1, skippedNotInterested: 1, skippedNote: 'note 1/1' });
  expect(mockCheck).toHaveBeenCalledTimes(1); // one batch read for all of them
  expect(mockCheck).toHaveBeenCalledWith('u', inputs);
});

it('answers exactly as before when the setting stops nobody', async () => {
  mockCheck.mockResolvedValue(null);
  expect(await dripSequenceDb.bulkEnroll(inputs)).toEqual({ enrolled: 4, skipped: 0, enrolledLeadIds: ['lead-1', 'lead-2', 'lead-3', 'lead-4'] });
});

it('an enrolment from a form post is held like any other: a post proves nothing about who sent it', async () => {
  mockCheck.mockResolvedValue(() => 'replied');
  expect(await dripSequenceDb.bulkEnroll([input(1, { autoEnrolled: true })])).toMatchObject({ enrolled: 0, skipped: 1, skippedReplied: 1 });
  expect(await dripSequenceDb.enrollLead(input(2, { autoEnrolled: true }))).toBeNull();
  expect(mockTransactWrite).not.toHaveBeenCalled();
});

it('a single enrolment (a LinkedIn connection was accepted) answers null for them', async () => {
  mockCheck.mockResolvedValue(() => 'replied');
  expect(await dripSequenceDb.enrollLead(input(1))).toBeNull();
  expect(mockTransactWrite).not.toHaveBeenCalled();
});

it('ENG-3401 B1-S: a request to stop (asked_to_stop) is left out and counted with "not interested"', async () => {
  mockCheck.mockResolvedValue((i: any) => ({ 'p2@x.com': 'asked_to_stop', 'p3@x.com': 'not_interested' } as any)[i.leadEmail] ?? null);
  expect(await dripSequenceDb.bulkEnroll(inputs)).toEqual({ enrolled: 2, skipped: 2, enrolledLeadIds: ['lead-1', 'lead-4'], skippedNotInterested: 2, skippedNote: 'note 0/2' });
});
