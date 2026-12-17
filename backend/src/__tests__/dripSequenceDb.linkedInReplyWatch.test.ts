/** ENG-3261: the table calls behind the reply watch. */
const mockPut = jest.fn(); const mockScan = jest.fn();
jest.mock('aws-sdk', () => {
  const p = (fn: jest.Mock) => (params: any) => ({ promise: () => fn(params) });
  const client = () => ({ put: p(mockPut), scan: p(mockScan) });
  const known: any = { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
  return { __esModule: true, ...known, default: new Proxy(known, { get: (t, k) => t[k] ?? class {}, has: () => true }) };
});
import { dripSequenceDb } from '../services/dripSequenceDb';

beforeEach(() => { mockPut.mockReset(); mockScan.mockReset(); });

it('one alert per person and owner a day: the second caller is refused, any other failure is not a refusal', async () => {
  mockPut.mockResolvedValueOnce({});
  expect(await dripSequenceDb.claimLinkedInReplyAlert('u', 'p')).toBe(true);
  const params = mockPut.mock.calls[0][0];
  expect(params.ConditionExpression).toBe('attribute_not_exists(enrollmentId) OR createdAt < :dayAgo');
  expect(Math.abs(Date.now() - 24 * 3600 * 1000 - Date.parse(params.ExpressionAttributeValues[':dayAgo']))).toBeLessThan(5000);
  expect(Object.keys(params.Item).sort()).toEqual(['createdAt', 'enrollmentId']); // nothing a query of this table looks for
  mockPut.mockRejectedValueOnce(Object.assign(new Error('held'), { code: 'ConditionalCheckFailedException' }));
  expect(await dripSequenceDb.claimLinkedInReplyAlert('u', 'p')).toBe(false);
  mockPut.mockRejectedValueOnce(new Error('throttled'));
  await expect(dripSequenceDb.claimLinkedInReplyAlert('u', 'p')).rejects.toThrow('throttled');
});

it('only sequences with a connection-request step are watched, from every page of the table', async () => {
  const seq = (id: string, steps: any[]) => ({ sequenceId: id, steps });
  mockScan
    .mockResolvedValueOnce({ Items: [seq('a', [{ channel: 'linkedin', linkedInAction: 'invite' }]), seq('b', [{ channel: 'linkedin' }])], LastEvaluatedKey: { sequenceId: 'b' } })
    .mockResolvedValueOnce({ Items: [seq('c', [{ channel: 'email', linkedInAction: 'invite' }]), seq('d', [{}, { channel: 'LinkedIn', linkedInAction: 'invite' }])] });
  expect((await dripSequenceDb.getSequencesThatInvite()).map((s) => s.sequenceId)).toEqual(['a', 'd']);
  expect(mockScan.mock.calls[1][0].ExclusiveStartKey).toEqual({ sequenceId: 'b' });
});
