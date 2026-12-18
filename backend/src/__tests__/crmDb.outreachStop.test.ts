/** ENG-3401: `outreachStop` has one writer, and it writes only what it read. */
const getPromiseMock = jest.fn();
const updatePromiseMock = jest.fn();
const getSpy: jest.Mock = jest.fn(() => ({ promise: getPromiseMock }));
const updateSpy: jest.Mock = jest.fn(() => ({ promise: updatePromiseMock }));

jest.mock('aws-sdk', () => ({
  config: { update: jest.fn() },
  DynamoDB: {
    DocumentClient: jest.fn(() => ({
      get: getSpy,
      update: updateSpy,
      query: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({ Items: [] }) })),
      put: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
      delete: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
      scan: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({ Items: [] }) })),
      batchGet: jest.fn(() => ({ promise: jest.fn().mockResolvedValue({}) })),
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

const STOP = { at: '2026-12-18T01:00:00.000Z', kind: 'replied' };
beforeEach(() => { jest.clearAllMocks(); updatePromiseMock.mockResolvedValue({ Attributes: {} }); jest.spyOn(console, 'error').mockImplementation(() => {}); });

it('a display copy: written only while the row exists and still has the address that was read; a newer copy simply replaces an older one', async () => {
  expect(await crmDb.setLeadOutreachStop({ listId: 'l', leadId: 'a', email: 'pat@acme.com' }, STOP)).toBe(true);
  expect(updateSpy.mock.calls[0][0]).toEqual(expect.objectContaining({
    Key: { listId: 'l', leadId: 'a' }, UpdateExpression: 'SET outreachStop = :stop',
    ConditionExpression: 'attribute_exists(leadId) AND email = :email',
    ExpressionAttributeValues: { ':stop': STOP, ':email': 'pat@acme.com' },
  }));
  // ENG-3401 review: no condition on the old copy any more (the address's row is the stop; this is display only)
  expect(updateSpy.mock.calls[0][0].ConditionExpression).not.toMatch(/outreachStop/);
});

it('a person brought them back: the copy is removed, under the same address condition', async () => {
  expect(await crmDb.setLeadOutreachStop({ listId: 'l', leadId: 'a', email: 'pat@acme.com' }, null)).toBe(true);
  expect(updateSpy.mock.calls[0][0]).toEqual(expect.objectContaining({
    UpdateExpression: 'REMOVE outreachStop', ConditionExpression: 'attribute_exists(leadId) AND email = :email', ExpressionAttributeValues: { ':email': 'pat@acme.com' },
  }));
  await crmDb.setLeadOutreachStop({ listId: 'l', leadId: 'a' }, null);
  expect(updateSpy.mock.calls[1][0]).not.toHaveProperty('ExpressionAttributeValues');
  expect(updateSpy.mock.calls[1][0].ConditionExpression).toBe('attribute_exists(leadId) AND attribute_not_exists(email)');
});

it('answers false when the row changed, and throws on any other failure', async () => {
  updatePromiseMock.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ConditionalCheckFailedException' }));
  expect(await crmDb.setLeadOutreachStop({ listId: 'l', leadId: 'a' }, STOP)).toBe(false);
  updatePromiseMock.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ProvisionedThroughputExceededException' }));
  await expect(crmDb.setLeadOutreachStop({ listId: 'l', leadId: 'a' }, STOP)).rejects.toThrow();
});

it('an ordinary update of the lead can neither set nor lift it', async () => {
  getPromiseMock.mockResolvedValue({ Item: { listId: 'l', leadId: 'a', email: 'pat@acme.com', outreachStop: STOP } });
  for (const outreachStop of [null, { ...STOP, resumedAt: '2030-01-01T00:00:00.000Z' }]) await crmDb.updateLead('l', 'a', { notes: 'n', outreachStop } as any);
  const onLead = updateSpy.mock.calls.filter(([p]) => p.TableName.endsWith('AW-Leads'));
  expect(onLead).toHaveLength(2);
  expect(JSON.stringify(onLead)).not.toContain('outreachStop');
});
