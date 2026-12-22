/** ENG-3401 — `allowUnvalidated` is stored only when the owner says true, and can be switched on and off. */
const mockPut = jest.fn();
const mockUpdate = jest.fn();
const mockGet = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ put: mockPut, update: mockUpdate, get: mockGet });
  return { __esModule: true, default: { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } }, DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const ok = (value: unknown = {}) => ({ promise: () => Promise.resolve(value) });
beforeEach(() => {
  mockPut.mockReset().mockImplementation(() => ok());
  mockUpdate.mockReset().mockImplementation(() => ok({ Attributes: {} }));
  mockGet.mockReset().mockImplementation(() => ok({ Item: { sequenceId: 'seq-1', userId: 'u1', name: 'S', status: 'draft', exitConditions: { onUnsubscribe: true }, steps: [], updatedAt: 't' } }));
});

describe('allowUnvalidated', () => {
  it('is stored on create only when true', async () => {
    await dripSequenceDb.createSequence({ userId: 'u1', name: 'A', allowUnvalidated: true });
    expect(mockPut.mock.calls[0][0].Item.allowUnvalidated).toBe(true);
    await dripSequenceDb.createSequence({ userId: 'u1', name: 'B' });
    expect(mockPut.mock.calls[1][0].Item).not.toHaveProperty('allowUnvalidated');
    await dripSequenceDb.createSequence({ userId: 'u1', name: 'C', allowUnvalidated: false });
    expect(mockPut.mock.calls[2][0].Item).not.toHaveProperty('allowUnvalidated');
  });

  it.each([true, false])('is written on update as %s, and left alone when not sent', async (value) => {
    await dripSequenceDb.updateSequence('seq-1', 'u1', { allowUnvalidated: value });
    const sent = JSON.stringify(mockUpdate.mock.calls[0][0]);
    expect(sent).toContain('allowUnvalidated');
    const call = mockUpdate.mock.calls[0][0];
    expect(JSON.stringify([call.UpdateExpression, call.ExpressionAttributeNames])).toContain('allowUnvalidated');
    expect(Object.values(call.ExpressionAttributeValues)).toContain(value);
    mockUpdate.mockClear();
    await dripSequenceDb.updateSequence('seq-1', 'u1', { name: 'Renamed' });
    expect(JSON.stringify(mockUpdate.mock.calls[0][0])).not.toContain('allowUnvalidated');
  });
});
