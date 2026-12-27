/** ENG-3261: the table calls behind the reply watch. */
const mockPut = jest.fn(); const mockScan = jest.fn(); const mockQuery = jest.fn();
jest.mock('aws-sdk', () => {
  const p = (fn: jest.Mock) => (params: any) => ({ promise: () => fn(params) });
  const client = () => ({ put: p(mockPut), scan: p(mockScan), query: p(mockQuery) });
  const known: any = { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
  return { __esModule: true, ...known, default: new Proxy(known, { get: (t, k) => t[k] ?? class {}, has: () => true }) };
});
import { dripSequenceDb } from '../services/dripSequenceDb';

beforeEach(() => { mockPut.mockReset(); mockScan.mockReset(); mockQuery.mockReset(); });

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
  expect((await dripSequenceDb.getSequencesThatInvite('2026-11-20T00:00:00Z')).map((s) => s.sequenceId)).toEqual(['a', 'd']);
  expect(mockScan.mock.calls[1][0].ExclusiveStartKey).toEqual({ sequenceId: 'b' });
  // Narrowed in the scan: the reply stop is on, and an archived sequence only while it was archived within the window.
  expect(mockScan.mock.calls[0][0]).toMatchObject({
    FilterExpression: 'exitConditions.onLinkedInReply = :true AND (#s <> :archived OR updatedAt >= :from)',
    ExpressionAttributeValues: { ':true': true, ':archived': 'archived', ':from': '2026-11-20T00:00:00Z' },
  });
});

it('the watched enrollments of a sequence: every page, narrowed in the query to people written to within the window and not yet dealt with', async () => {
  mockQuery.mockResolvedValueOnce({ Items: [{ enrollmentId: 'e1' }], LastEvaluatedKey: { enrollmentId: 'e1' } }).mockResolvedValueOnce({ Items: [{ enrollmentId: 'e2' }] });
  expect((await dripSequenceDb.listWatchedLinkedInEnrollments('s1', '2026-11-20T00:00:00Z')).map((e) => e.enrollmentId)).toEqual(['e1', 'e2']);
  expect(mockQuery.mock.calls[1][0].ExclusiveStartKey).toEqual({ enrollmentId: 'e1' });
  expect(mockQuery.mock.calls[0][0]).toMatchObject({
    IndexName: 'sequenceId-status-index',
    KeyConditionExpression: 'sequenceId = :sid',
    FilterExpression: expect.stringContaining('attribute_not_exists(linkedInReplyAt)'),
    ExpressionAttributeValues: { ':sid': 's1', ':from': '2026-11-20T00:00:00Z' },
  });
  // Counted from our last contact: a send, or the step that found them already connected or invited (not from the enrolment, when there is either).
  expect(mockQuery.mock.calls[0][0].FilterExpression).toContain('linkedInWatchFrom >= :from');
  expect(mockQuery.mock.calls[0][0].FilterExpression).toContain('attribute_not_exists(lastLinkedInSentAt) AND attribute_not_exists(linkedInWatchFrom) AND enrolledAt >= :from');
});
