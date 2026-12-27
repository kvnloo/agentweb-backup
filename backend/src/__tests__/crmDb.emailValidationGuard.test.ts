/**
 * ENG-3401 — the email validation result is the validator's alone (crmDb.setLeadEmailValidation). No other write can plant it (public form, webhook, import),
 * overwrite it, erase it by writing a whole customFields map without it, or let it outlive the address it checked. The aws-sdk is replaced by the table fake
 * that EXECUTES every expression, so the stored result is read back, not asserted from a request shape.
 */

import { LeadTableFake } from './helpers/leadTableFake';

jest.mock('aws-sdk', () => {
  const { LeadTableFake: Fake } = require('./helpers/leadTableFake');
  const fake = new Fake();
  (globalThis as any).__leadTableFake = fake;
  const base: any = {
    config: { update: jest.fn() },
    DynamoDB: { DocumentClient: jest.fn(() => fake.client()) },
    S3: jest.fn(() => ({})),
    SecretsManager: jest.fn(() => ({})),
  };
  const proxy: any = new Proxy(base, { get: (t, p) => (p === 'default' ? proxy : p in t ? t[p] : jest.fn(() => ({}))) });
  return proxy;
});
jest.mock('../services/orgLeadNotificationService', () => ({ dispatchLeadCreated: jest.fn(), dispatchLeadsCreated: jest.fn() }));

import { crmDb } from '../services/db';
import { emailTrust } from '../services/emailTrust';

const fake: LeadTableFake = (globalThis as any).__leadTableFake;
const L = 'L1';
const result = (status: string, email = 'a@b.com') => ({ status, email, checkedAt: '2026-12-01T00:00:00.000Z', provider: 'enrich.so' });
const row = (extra: any = {}) => ({ listId: L, leadId: 'lead_1', email: 'a@b.com', createdAt: 'x', customFields: { note: 'n', email_validation: result('undeliverable') }, ...extra });
const stored = () => fake.lead(L, 'lead_1');

describe('crmDb — the email validation result is the validator\'s alone', () => {
  beforeEach(() => {
    fake.reset();
    fake.seedList({ listId: L, userId: 'u1', name: 'L', fieldNames: ['note'], leadCount: 1 });
    fake.seedLead(row());
  });

  it('an update cannot overwrite it (the stored result stands, the other keys are written)', async () => {
    await crmDb.updateLead(L, 'lead_1', { customFields: { note: 'changed', email_validation: { status: 'deliverable' } } });
    expect(stored().customFields.note).toBe('changed');
    expect(stored().customFields.email_validation.status).toBe('undeliverable');
  });

  it('a whole-map write that leaves it out does not erase it', async () => {
    await crmDb.updateLead(L, 'lead_1', { customFields: { note: 'only this' } });
    expect(stored().customFields).toEqual({ note: 'only this', email_validation: result('undeliverable') });
  });

  it('a key-merge write cannot overwrite it either', async () => {
    await crmDb.updateLead(L, 'lead_1', { customFields: { email_validation: { status: 'deliverable' }, extra: 1 }, customFieldsKeyMerge: true });
    expect(stored().customFields.email_validation.status).toBe('undeliverable');
    expect(stored().customFields.extra).toBe(1);
  });

  it('changing the address binds the old result to the OLD address, so it says nothing about the new one', async () => {
    fake.seedLead(row({ customFields: { email_validation: { status: 'deliverable', checkedAt: '2026-12-01T00:00:00.000Z' } } })); // a result written before results named their address
    await crmDb.updateLead(L, 'lead_1', { email: 'sarah.j@clinic.com' });
    expect(stored().email).toBe('sarah.j@clinic.com');
    expect(stored().customFields.email_validation.email).toBe('a@b.com');
    expect(emailTrust(stored())).toBe('unvalidated'); // the guessed address does not inherit "deliverable"
  });

  it('correcting a typo on an undeliverable address is no longer blocked by the old result', async () => {
    fake.seedLead(row({ customFields: { email_validation: { status: 'undeliverable' } } }));
    await crmDb.updateLead(L, 'lead_1', { email: 'fixed@b.com' });
    expect(emailTrust(stored())).toBe('unvalidated');
  });

  it('an address change that carries its own whole customFields map still binds it', async () => {
    await crmDb.updateLead(L, 'lead_1', { email: 'other@b.com', customFields: { note: 'x' } });
    expect(stored().customFields.email_validation.email).toBe('a@b.com');
    expect(stored().customFields.note).toBe('x');
  });

  it('changing the address AWAY and BACK keeps the verdict on the original address', async () => {
    fake.seedLead(row({ customFields: { email_validation: { status: 'undeliverable' } } })); // legacy result: names no address
    await crmDb.updateLead(L, 'lead_1', { email: 'x@b.com' });
    expect(emailTrust(stored())).toBe('unvalidated'); // the new address inherits nothing
    await crmDb.updateLead(L, 'lead_1', { email: 'a@b.com' });
    expect(stored().email).toBe('a@b.com');
    expect(emailTrust(stored())).toBe('undeliverable'); // the old address still reads undeliverable: the hard block did not vanish
  });

  it('a null customFields cannot erase it', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await crmDb.updateLead(L, 'lead_1', { customFields: null as any });
    expect(stored().customFields.email_validation.status).toBe('undeliverable');
  });

  it('the enrichment writer (setLeadFields) can neither replace nor clear it, and binds it when it changes the address', async () => {
    await crmDb.setLeadFields(L, 'lead_1', { customFields: { email_validation: 'overwritten', other: 'x' }, removeCustomFieldKeys: ['email_validation'] });
    expect(stored().customFields.email_validation.status).toBe('undeliverable');
    expect(stored().customFields.other).toBe('x');
    fake.seedLead(row({ customFields: { email_validation: { status: 'deliverable' } } }));
    await crmDb.setLeadFields(L, 'lead_1', { topLevel: { email: 'guess@b.com' } });
    expect(stored().email).toBe('guess@b.com');
    expect(emailTrust(stored())).toBe('unvalidated');
  });

  it('the public session merge (forward-lead twice from one session) cannot write it, in a custom field or a cumulative group', async () => {
    await crmDb.mergeSessionLeadEvent(L, 'lead_1', {
      customFields: { email_validation: { status: 'deliverable', checkedAt: new Date().toISOString() }, visits: 2 },
    });
    expect(stored().customFields.email_validation.status).toBe('undeliverable');
    expect(stored().customFields.visits).toBe(2);
  });

  it('a lead created with one in its custom fields (public form, webhook, import) carries none', async () => {
    const lead: any = await crmDb.createLead(L, { email: 'new@b.com', customFields: { email_validation: { status: 'deliverable' }, note: 'n' } } as any, 'manual');
    expect(fake.lead(L, lead.leadId).customFields.email_validation).toBeUndefined();
    expect(fake.lead(L, lead.leadId).customFields.note).toBe('n');
  });

  it('the validator\'s own write still works', async () => {
    await crmDb.setLeadEmailValidation(L, 'lead_1', result('deliverable'), { source: 'web_search' });
    expect(stored().customFields.email_validation.status).toBe('deliverable');
  });
});
