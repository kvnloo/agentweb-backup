/**
 * The company mailing address (CAN-SPAM): validation, where it is kept (org row in an org, user row otherwise), the activation/group-send refusal and
 * who may change it. The settings store and the user/org records are in memory; the module is real.
 */
const rows = new Map<string, string>();
const users: Record<string, any> = {};
const orgs: Record<string, any> = {};
const flags = { settingsReadFails: false, userReadFails: false, orgReadFails: false };

jest.mock('../settingsService', () => ({
  settingsService: {
    getSetting: jest.fn(async (name: string) => { if (flags.settingsReadFails) throw new Error('dynamo down'); return rows.has(name) ? { settingName: name, settingValue: rows.get(name) } : null; }),
    setSetting: jest.fn(async (name: string, value: string) => { rows.set(name, value); }),
    deleteSetting: jest.fn(async (name: string) => { rows.delete(name); }),
  },
}));
jest.mock('../db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => { if (flags.userReadFails) throw new Error('dynamo down'); return users[id]; }),
    getUserByIdConsistent: jest.fn(async (id: string) => { if (flags.userReadFails) throw new Error('dynamo down'); return users[id]; }),
  },
  orgDb: { getOrgById: jest.fn(async (id: string) => { if (flags.orgReadFails) throw new Error('dynamo down'); return orgs[id] ?? null; }) },
}));

import {
  getMailingAddress, getMailingAddressOrNull, isMailingAddressMissing, mailingAddressEditAllowance, mailingAddressRefusal, mailingAddressScopeOf, mailingAddressSettingName,
  MAILING_ADDRESS_MAX_LENGTH, MAILING_ADDRESS_MISSING_NOTE, MAILING_ADDRESS_MISSING_SEQUENCE_NOTE, mailingAddressRequiredMessage, normalizeMailingAddress, parseStoredMailingAddress, sequenceHasEmailStep, setMailingAddress,
} from '../mailingAddress';

const stored = (address: string) => JSON.stringify({ address, updatedAt: '2026-12-21T00:00:00Z', updatedBy: 'u' });

beforeEach(() => {
  rows.clear();
  for (const k of Object.keys(users)) delete users[k];
  for (const k of Object.keys(orgs)) delete orgs[k];
  Object.assign(flags, { settingsReadFails: false, userReadFails: false, orgReadFails: false });
  users.solo = { userId: 'solo' };
  users.owner = { userId: 'owner', orgId: 'org1', orgRole: 'owner' };
  users.admin = { userId: 'admin', orgId: 'org1', orgRole: 'admin' };
  users.member = { userId: 'member', orgId: 'org1', orgRole: 'member' };
  orgs.org1 = { orgId: 'org1', ownerUserId: 'owner' };
});

describe('normalizeMailingAddress', () => {
  it('unifies line breaks, collapses spaces, drops blank lines and keeps the lines', () => {
    expect(normalizeMailingAddress('  Acme  Inc.\r\n\r\n 1 Main   St\rSuite 2\n\n Austin, TX 78701  ')).toEqual({ ok: true, value: 'Acme Inc.\n1 Main St\nSuite 2\nAustin, TX 78701' });
  });
  it('removes invisible, direction-changing and control characters', () => {
    expect(normalizeMailingAddress('1 Main\u202e St\u200b\u0007, Austin\u00a0TX')).toEqual({ ok: true, value: '1 Main St, Austin TX' });
  });
  it('refuses an address that is empty after cleaning, and anything that is not text', () => {
    expect(normalizeMailingAddress('  \n \u200b ').ok).toBe(false);
    expect(normalizeMailingAddress('').ok).toBe(false);
    expect(normalizeMailingAddress(42).ok).toBe(false);
    expect(normalizeMailingAddress(undefined).ok).toBe(false);
    expect(normalizeMailingAddress({ address: 'x' }).ok).toBe(false);
  });
  it('null clears', () => {
    expect(normalizeMailingAddress(null)).toEqual({ ok: true, value: null });
  });
  it(`enforces ${MAILING_ADDRESS_MAX_LENGTH} characters and 6 lines`, () => {
    expect(normalizeMailingAddress('a'.repeat(MAILING_ADDRESS_MAX_LENGTH)).ok).toBe(true);
    expect(normalizeMailingAddress('a'.repeat(MAILING_ADDRESS_MAX_LENGTH + 1)).ok).toBe(false);
    expect(normalizeMailingAddress('1\n2\n3\n4\n5\n6').ok).toBe(true);
    expect(normalizeMailingAddress('1\n2\n3\n4\n5\n6\n7').ok).toBe(false);
    expect(normalizeMailingAddress('x'.repeat(100_000)).ok).toBe(false);
  });
});

describe('where the address lives', () => {
  it('a user in an org reads the org row; the org row is the only one that counts there', async () => {
    rows.set(mailingAddressSettingName({ kind: 'user', id: 'member' }), stored('Member own'));
    expect(await getMailingAddress('member')).toBeNull();
    rows.set(mailingAddressSettingName({ kind: 'org', id: 'org1' }), stored('Org HQ, Austin TX'));
    expect(await getMailingAddress('member')).toBe('Org HQ, Austin TX');
    expect(await getMailingAddress('owner')).toBe('Org HQ, Austin TX');
    expect(await mailingAddressScopeOf('member')).toEqual({ kind: 'org', id: 'org1' });
  });
  it('a user with no org reads their own row', async () => {
    rows.set('outreach_mailing_address:user:solo', stored('Solo, 1 Main St'));
    expect(await getMailingAddress('solo')).toBe('Solo, 1 Main St');
    expect(await mailingAddressScopeOf('solo')).toEqual({ kind: 'user', id: 'solo' });
  });
  it('a stored value that is not a valid address reads as none', () => {
    expect(parseStoredMailingAddress('not json')).toBeNull();
    expect(parseStoredMailingAddress(JSON.stringify({ address: '   ' }))).toBeNull();
    expect(parseStoredMailingAddress(JSON.stringify({ other: 'x' }))).toBeNull();
    expect(parseStoredMailingAddress(undefined)).toBeNull();
  });
  it('a read failure throws from getMailingAddress, is "none" for a send, and is NOT reported as missing', async () => {
    flags.settingsReadFails = true;
    await expect(getMailingAddress('solo')).rejects.toThrow();
    expect(await getMailingAddressOrNull('solo')).toBeNull();
    expect(await isMailingAddressMissing('solo')).toBe(false);
    flags.settingsReadFails = false;
    flags.userReadFails = true;
    await expect(getMailingAddress('solo')).rejects.toThrow();
  });
  it('an unknown user throws (never falls back to an unscoped row)', async () => {
    await expect(mailingAddressScopeOf('ghost')).rejects.toThrow();
  });
  it('setMailingAddress writes the JSON value and null deletes it', async () => {
    await setMailingAddress({ kind: 'org', id: 'org1' }, 'HQ', 'owner');
    const value = JSON.parse(rows.get('outreach_mailing_address:org:org1')!);
    expect(value).toMatchObject({ address: 'HQ', updatedBy: 'owner' });
    expect(typeof value.updatedAt).toBe('string');
    await setMailingAddress({ kind: 'org', id: 'org1' }, null, 'owner');
    expect(rows.has('outreach_mailing_address:org:org1')).toBe(false);
  });
});

describe('mailingAddressRefusal', () => {
  it('none set: 422 mailing_address_required naming the action and where to set it', async () => {
    const r = await mailingAddressRefusal('solo', 'activate this sequence');
    expect(r).toMatchObject({ status: 422, code: 'mailing_address_required' });
    expect(r!.message).toMatch(/before you activate this sequence/);
    expect(r!.message).toContain('To set it: in CRM, click Add mailing address on the Sequences tab, or open any lead list and click the Senders button with the envelope icon, then Company mailing address.');
    expect(r!.message).not.toMatch(/Configure Email Senders/);
  });
  it('every text that says where to set the address names a path that exists in the portal', () => {
    for (const text of [mailingAddressRequiredMessage('activate this sequence'), mailingAddressRequiredMessage('send this group email'), MAILING_ADDRESS_MISSING_NOTE, MAILING_ADDRESS_MISSING_SEQUENCE_NOTE]) {
      expect(text).toContain('in CRM, click Add mailing address on the Sequences tab, or open any lead list and click the Senders button with the envelope icon, then Company mailing address.');
      expect(text).not.toMatch(/Configure Email Senders/);
    }
  });
  it('unreadable: 503 mailing_address_unverified (never let through unchecked)', async () => {
    flags.settingsReadFails = true;
    expect(await mailingAddressRefusal('solo', 'send this group email')).toMatchObject({ status: 503, code: 'mailing_address_unverified' });
  });
  it('set: null', async () => {
    rows.set('outreach_mailing_address:user:solo', stored('1 Main St'));
    expect(await mailingAddressRefusal('solo', 'send this group email')).toBeNull();
  });
});

describe('sequenceHasEmailStep', () => {
  it('reads a step with no channel as email, and a LinkedIn-only sequence as none', () => {
    expect(sequenceHasEmailStep([{ subject: 'x' }])).toBe(true);
    expect(sequenceHasEmailStep([{ channel: 'linkedin' }, { channel: 'email' }])).toBe(true);
    expect(sequenceHasEmailStep([{ channel: 'linkedin' }, { channel: ' LinkedIn ' }])).toBe(false);
    expect(sequenceHasEmailStep([])).toBe(false);
    expect(sequenceHasEmailStep(undefined)).toBe(false);
  });
});

describe('mailingAddressEditAllowance', () => {
  it('agents, delegate sessions, share-link and outside-agent callers are refused before anything is read', async () => {
    for (const extra of [{ isSelfCall: true }, { isDelegated: true }, { restrictionProfile: 'share_link' }, { isOutsideAgentCall: true }]) {
      flags.userReadFails = true; // proves nothing is read
      expect(await mailingAddressEditAllowance({ userId: 'owner', ...extra })).toMatchObject({ ok: false, status: 403 });
    }
  });
  it('AgentWeb staff in the admin delegate session: the account decides as for its own person (solo: own row; org owner or admin: org row; member: refused)', async () => {
    const staff = { isDelegated: true, delegateViaStaffPortal: true, delegateIsContractor: false };
    expect(await mailingAddressEditAllowance({ userId: 'solo', ...staff })).toEqual({ ok: true, scope: { kind: 'user', id: 'solo' } });
    expect(await mailingAddressEditAllowance({ userId: 'owner', ...staff })).toEqual({ ok: true, scope: { kind: 'org', id: 'org1' } });
    expect(await mailingAddressEditAllowance({ userId: 'admin', ...staff })).toEqual({ ok: true, scope: { kind: 'org', id: 'org1' } });
    expect(await mailingAddressEditAllowance({ userId: 'member', ...staff })).toMatchObject({ ok: false, status: 403 });
  });
  it('a delegate without the staff-portal marker (agent client_id, evaluation, old token), a contractor, or a staff delegate on a self-call, restricted or outside-agent request: refused before anything is read', async () => {
    const staff = { isDelegated: true, delegateViaStaffPortal: true, delegateIsContractor: false };
    for (const caller of [
      { isDelegated: true },
      { isDelegated: true, delegateViaStaffPortal: false },
      { ...staff, delegateIsContractor: true },
      { ...staff, isSelfCall: true },
      { ...staff, restrictionProfile: 'share_link' },
      { ...staff, isOutsideAgentCall: true },
      { delegateViaStaffPortal: true, isSelfCall: true },
    ]) {
      flags.userReadFails = true; // proves nothing is read
      expect(await mailingAddressEditAllowance({ userId: 'solo', ...caller })).toMatchObject({ ok: false, status: 403 });
    }
  });
  it('a solo user sets their own; an org owner or admin sets the org row; a member is refused', async () => {
    expect(await mailingAddressEditAllowance({ userId: 'solo' })).toEqual({ ok: true, scope: { kind: 'user', id: 'solo' } });
    expect(await mailingAddressEditAllowance({ userId: 'owner' })).toEqual({ ok: true, scope: { kind: 'org', id: 'org1' } });
    expect(await mailingAddressEditAllowance({ userId: 'admin' })).toEqual({ ok: true, scope: { kind: 'org', id: 'org1' } });
    expect(await mailingAddressEditAllowance({ userId: 'member' })).toMatchObject({ ok: false, status: 403 });
  });
  it('an owner role claimed for another org does not count', async () => {
    users.intruder = { userId: 'intruder', orgId: 'org1', orgRole: 'member' };
    users.otherOwner = { userId: 'otherOwner', orgId: 'org2', orgRole: 'owner' };
    orgs.org2 = { orgId: 'org2', ownerUserId: 'otherOwner' };
    expect(await mailingAddressEditAllowance({ userId: 'intruder' })).toMatchObject({ ok: false });
    expect(await mailingAddressEditAllowance({ userId: 'otherOwner' })).toEqual({ ok: true, scope: { kind: 'org', id: 'org2' } });
  });
  it('a read failure throws (the route answers 503), never allows', async () => {
    flags.orgReadFails = true;
    await expect(mailingAddressEditAllowance({ userId: 'member' })).rejects.toThrow();
    flags.orgReadFails = false;
    flags.userReadFails = true;
    await expect(mailingAddressEditAllowance({ userId: 'solo' })).rejects.toThrow();
  });
  it('a deleted org the user record still names: they set the row that is read for them', async () => {
    users.orphan = { userId: 'orphan', orgId: 'gone', orgRole: 'member' };
    expect(await mailingAddressEditAllowance({ userId: 'orphan' })).toEqual({ ok: true, scope: { kind: 'org', id: 'gone' } });
    expect(await mailingAddressScopeOf('orphan')).toEqual({ kind: 'org', id: 'gone' });
  });
});
