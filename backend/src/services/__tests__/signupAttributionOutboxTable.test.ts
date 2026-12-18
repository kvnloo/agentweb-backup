/**
 * ENG-3386: the AW-SignupAttributionOutbox table definition, in both places it is written, and its registration at boot.
 */
const createTable = jest.fn((_params: any) => ({ promise: async () => ({}) }));
const waitFor = jest.fn((_state: string, _params: any) => ({ promise: async () => ({}) }));
const updateTimeToLive = jest.fn((_params: any) => ({ promise: async () => ({}) }));
jest.mock('aws-sdk', () => {
  class DynamoDB {
    createTable = createTable;
    waitFor = waitFor;
    updateTimeToLive = updateTimeToLive;
    static DocumentClient = class {};
  }
  const mod = { DynamoDB, S3: class {}, config: { update: jest.fn() } };
  return { __esModule: true, default: mod, ...mod };
});

import { CRITICAL_TABLE_SETTINGS, CRITICAL_TABLE_SPECS } from '../ensureCriticalTables';
import { SIGNUP_ATTRIBUTION_OUTBOX_TABLE, SIGNUP_ATTRIBUTION_OUTBOX_TABLE_SPEC as SPEC } from '../signupAttributionOutbox';

describe('AW-SignupAttributionOutbox table definition (ENG-3386)', () => {
  it('defines every key attribute and nothing unused, which DynamoDB rejects at create time', () => {
    expect(SPEC.AttributeDefinitions.map(a => a.AttributeName).sort()).toEqual(SPEC.KeySchema.map(k => k.AttributeName).sort());
  });

  it('is created at boot, on demand, with a TTL applied as a separate step and no recovery or protection settings', () => {
    expect(SPEC.BillingMode).toBe('PAY_PER_REQUEST');
    expect(CRITICAL_TABLE_SPECS).toContain(SPEC);
    expect(CRITICAL_TABLE_SETTINGS[SIGNUP_ATTRIBUTION_OUTBOX_TABLE]).toEqual({ ttlAttribute: 'ttl' });
  });

  it('is exactly what scripts/create-tables.ts creates, and that script also turns on TTL', async () => {
    const { createSignupAttributionOutboxTable } = require('../../scripts/create-tables');
    await createSignupAttributionOutboxTable();
    expect(createTable).toHaveBeenCalledTimes(1);
    expect(createTable.mock.calls[0][0]).toEqual(SPEC);
    expect(waitFor).toHaveBeenCalledWith('tableExists', { TableName: SPEC.TableName });
    expect(updateTimeToLive).toHaveBeenCalledWith({ TableName: SPEC.TableName, TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' } });
  });
});
