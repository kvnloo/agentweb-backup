/**
 * ENG-3401 CAN (design v2.4 PR 6, a temporary fitting): `reply_stops_outreach_mark_scopes` runs the reply stop as mark for listed scopes only, while
 * `reply_stops_outreach_mode` is off or detect. The settings are stand-ins; the mode logic, the stop store (over an in-memory table) and the readers are real.
 */
const mockSettings = new Map<string, string | Error | null>();
const mockSettingRead = async (name: string) => {
  const v = mockSettings.get(name);
  if (v instanceof Error) throw v;
  return v === undefined || v === null ? null : { settingName: name, settingValue: v };
};
jest.mock('../settingsService', () => ({ settingsService: { getSettingConsistent: jest.fn() } }));
jest.mock('../db', () => ({
  crmDb: { findAllLeadsByEmail: jest.fn(async () => []), getLeadById: jest.fn(), setLeadOutreachStop: jest.fn(), getLeadListById: jest.fn(), getLeadListOwners: jest.fn(), findLeadsByLinkedinPaged: jest.fn() },
  userDb: { getUserById: jest.fn() }, orgDb: { getOrgMembers: jest.fn() },
}));
jest.mock('../crmAccessControl', () => ({ canAccessCrmList: jest.fn(), getReadableOrgMemberIds: jest.fn() }));

import { settingsService } from '../settingsService';
import { crmDb, userDb } from '../db';
import { expireReplyStopModeCache, getReplyStopMode, getReplyStopModeFor, getReplyStopModeForUsers, markScopesListed, ReplyStopScopesUnreadableError, resetReplyStopModeCache } from '../replyOptOutMode';
import { enrollmentStops, isEnrollmentStopped, linkedInLeadRefusal, outreachStopView, stoppedAmong, stoppedRecipients, xDmRefusal } from '../outreachStop';
import { markStop, setOutreachStoreClient } from '../outreachStopStore';
import { fakeOutreachStoreClient, type FakeStoreClient } from './helpers/fakeOutreachStoreClient';

const MODE = 'reply_stops_outreach_mode';
const SCOPES = 'reply_stops_outreach_mark_scopes';
const PAT = 'pat@acme.com';
const get = settingsService.getSettingConsistent as jest.Mock;
const readsOf = (name: string) => get.mock.calls.filter((c) => c[0] === name).length;
let store: FakeStoreClient;
/** Users: `aw-*` are in AgentWeb's own org (org:aw), `cust-*` in a customer's (org:cust), `solo` in none. */
const orgOf = (id: string) => (id.startsWith('aw-') ? 'aw' : id.startsWith('cust-') ? 'cust' : undefined);

beforeEach(() => {
  jest.clearAllMocks();
  get.mockReset().mockImplementation(mockSettingRead);
  mockSettings.clear();
  resetReplyStopModeCache();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  store = fakeOutreachStoreClient();
  setOutreachStoreClient(store as any);
  (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => (orgOf(id) ? { userId: id, orgId: orgOf(id) } : { userId: id }));
  (crmDb.getLeadListById as jest.Mock).mockImplementation(async (listId: string) => ({ listId, userId: listId === 'aw-list' ? 'aw-owner' : 'cust-owner' }));
  (crmDb.getLeadListOwners as jest.Mock).mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, id === 'aw-list' ? 'aw-owner' : 'cust-owner'])));
});
afterEach(() => { jest.restoreAllMocks(); setOutreachStoreClient(null); });

describe('getReplyStopModeFor', () => {
  it('test 1: a listed org is mark; any other scope keeps the global mode (detect or off)', async () => {
    for (const global of ['detect', 'off']) {
      resetReplyStopModeCache();
      mockSettings.set(MODE, global).set(SCOPES, 'org:aw');
      expect(await getReplyStopModeFor(['org:aw', 'user:aw-1'])).toBe('mark');
      expect(await getReplyStopModeFor(['org:cust', 'user:cust-1'])).toBe(global);
      expect(await getReplyStopModeFor([])).toBe(global);
    }
  });

  it('test 3: with the global mode mark (or unknown) the list is ignored, and not even read', async () => {
    mockSettings.set(MODE, 'mark').set(SCOPES, 'org:aw');
    expect(await getReplyStopModeFor(['org:cust'])).toBe('mark');
    expect(await getReplyStopModeFor(['org:aw'])).toBe('mark');
    expect(readsOf(SCOPES)).toBe(0);
    expireReplyStopModeCache();
    mockSettings.set(MODE, new Error('down')); // unreadable after mark: unknown
    expect(await getReplyStopModeFor(['org:cust'])).toBe('unknown');
    expect(readsOf(SCOPES)).toBe(0);
  });

  it('test 4: a user in two scopes is mark when either is listed', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'user:aw-1');
    expect(await getReplyStopModeFor(['org:aw', 'user:aw-1'])).toBe('mark');
    resetReplyStopModeCache();
    mockSettings.set(SCOPES, 'org:aw');
    expect(await getReplyStopModeFor(['org:aw', 'user:aw-1'])).toBe('mark');
  });

  it('test 2: the list unreadable: never mark; a scope listed at the last good read is unknown (only somebody already stopped stays stopped), any other the global mode', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    expect(await getReplyStopModeFor(['org:aw'])).toBe('mark');
    expireReplyStopModeCache();
    mockSettings.set(SCOPES, new Error('dynamo down'));
    expect(await getReplyStopModeFor(['org:aw'])).toBe('unknown');
    expect(await getReplyStopModeFor(['org:cust'])).toBe('detect');
    // never read well: nobody is listed
    resetReplyStopModeCache();
    expect(await getReplyStopModeFor(['org:aw'])).toBe('detect');
    expect(await markScopesListed()).toBe(false);
  });

  it('a read that hangs is given up after 1.5 seconds, as the mode\'s is (nobody listed when none was read before)', async () => {
    jest.useFakeTimers();
    try {
      mockSettings.set(MODE, 'detect');
      get.mockImplementation(async (name: string) => (name === SCOPES ? new Promise(() => {}) : { settingValue: 'detect' }));
      const read = getReplyStopModeFor(['org:aw']);
      await jest.advanceTimersByTimeAsync(1600);
      expect(await read).toBe('detect');
    } finally { jest.useRealTimers(); }
  });

  it('the list is read once a minute; a change takes effect after that', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    await getReplyStopModeFor(['org:aw']);
    await getReplyStopModeFor(['org:cust']);
    expect(readsOf(SCOPES)).toBe(1);
    mockSettings.set(SCOPES, '');
    expect(await getReplyStopModeFor(['org:aw'])).toBe('mark'); // still the kept value
    expireReplyStopModeCache();
    expect(await getReplyStopModeFor(['org:aw'])).toBe('detect');
  });

  it.each([
    ['comma separated', 'org:aw, user:solo', ['org:aw', 'user:solo']],
    ['blank separated', 'org:aw\nuser:solo', ['org:aw', 'user:solo']],
    ['a JSON array', '["org:aw","user:solo"]', ['org:aw', 'user:solo']],
    ['entries that are not scopes are left out', 'org:aw, aw, org:, everyone, *, user:"x"', ['org:aw']],
    ['empty', '  ', []],
  ])('the stored value: %s', async (_n, value, listed) => {
    mockSettings.set(MODE, 'detect').set(SCOPES, value);
    for (const s of ['org:aw', 'user:solo', 'aw', 'org:', 'everyone', '*']) expect(await getReplyStopModeFor([s])).toBe(listed.includes(s) ? 'mark' : 'detect');
  });

  it('never made: nobody is listed, and the global mode answers exactly as getReplyStopMode', async () => {
    for (const global of [null, 'off', 'detect', 'mark', 'typo']) {
      resetReplyStopModeCache();
      mockSettings.clear();
      if (global !== null) mockSettings.set(MODE, global);
      expect(await getReplyStopModeFor(['org:aw', 'user:aw-1'])).toBe(await getReplyStopMode());
    }
  });
});

describe('getReplyStopModeForUsers', () => {
  it('nothing listed: the global mode, and no user is read to work out their scopes', async () => {
    mockSettings.set(MODE, 'detect');
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('detect');
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
  it('listed: judged in the users\' scopes (their org and their own)', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('mark');
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect');
    expect(await getReplyStopModeForUsers(['cust-1', 'aw-owner'])).toBe('mark'); // a customer's sequence on AgentWeb's list: either scope listed
  });
  it('r1 B1: an org is listed and a user\'s scopes cannot be read and were never known: it throws, never the global mode (not even for a user who may not be in the org: whether they are cannot be told)', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    await expect(getReplyStopModeForUsers(['aw-x'])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
    await expect(getReplyStopModeForUsers(['cust-1'])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => (orgOf(id) ? { userId: id, orgId: orgOf(id) } : { userId: id })); // readable again: answers again
    expect(await getReplyStopModeForUsers(['aw-x'])).toBe('mark');
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect');
  });
  it('r2 (1): a listed `user:<id>` entry matches the id directly: mark, with no read of the user\'s scopes (the read may be down)', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'user:aw-x, org:aw');
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await getReplyStopModeForUsers(['aw-x'])).toBe('mark');
    expect(await getReplyStopModeForUsers(['cust-1', 'aw-x'])).toBe('mark'); // either of two users
    expect(userDb.getUserById).not.toHaveBeenCalled();
    // the list itself unreadable after a good read: the listed user is `unknown`, as getReplyStopModeFor answers
    expireReplyStopModeCache();
    mockSettings.set(SCOPES, new Error('dynamo down'));
    expect(await getReplyStopModeForUsers(['aw-x'])).toBe('unknown');
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
  it('r2 (2): a list with only `user:` entries lists nobody else: the global mode for another user whose scopes cannot be read, no read and no throw', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'user:aw-x user:aw-y');
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect');
    expect(await getReplyStopModeForUsers(['cust-1', 'solo'])).toBe('detect');
    expect(await getReplyStopModeForUsers([undefined])).toBe('detect');
    expect(userDb.getUserById).not.toHaveBeenCalled();
    resetReplyStopModeCache();
    mockSettings.set(MODE, 'off');
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('off');
  });
  it('r2 (3): a user whose scopes cannot be read now is judged in the scopes last resolved for them (the entry has expired): an unlisted user is not refused, a listed one is still mark', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect'); // resolved: org:cust, user:cust-1
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('mark'); // resolved: org:aw, user:aw-1
    const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000); // the minute the scopes are kept for, and the settings', have passed
    (userDb.getUserById as jest.Mock).mockClear().mockRejectedValue(new Error('down'));
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect'); // not refused, the global mode
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('mark'); // last known: the listed org
    expect(await getReplyStopModeForUsers(['cust-1', 'aw-1'])).toBe('mark');
    expect(userDb.getUserById).toHaveBeenCalled(); // it did try to read first
    spy.mockRestore();
  });
  it('r2 (4): a user with no known scopes at all still throws, even beside a user whose scopes are known', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect');
    const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await getReplyStopModeForUsers(['cust-1'])).toBe('detect');
    await expect(getReplyStopModeForUsers(['cust-1', 'cust-never-read'])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
    await expect(getReplyStopModeForUsers(['cust-never-read'])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
    spy.mockRestore();
  });
  it('r1 B1: the same with the list itself unreadable after a good read (still the last good list): it throws', async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('mark');
    expireReplyStopModeCache();
    mockSettings.set(SCOPES, new Error('dynamo down'));
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    await expect(getReplyStopModeForUsers(['aw-2'])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError); // a user whose scopes were not read a minute ago
  });
  it('r1 B1: nothing listed (unset, empty, or never read well) and the users\' scopes unreadable: unchanged, the global mode, no user is read, nothing throws', async () => {
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    for (const value of [null, '', '  ', 'everyone, *'] as const) {
      resetReplyStopModeCache();
      mockSettings.set(MODE, 'detect');
      if (value === null) mockSettings.delete(SCOPES); else mockSettings.set(SCOPES, value);
      expect(await getReplyStopModeForUsers(['aw-1'])).toBe('detect');
    }
    resetReplyStopModeCache(); // the list never read well
    mockSettings.set(MODE, 'off').set(SCOPES, new Error('dynamo down'));
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('off');
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
  it('r1 B1: the global mode mark (or unknown) ignores the list: no scope is read, nothing throws', async () => {
    mockSettings.set(MODE, 'mark').set(SCOPES, 'org:aw');
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await getReplyStopModeForUsers(['aw-1'])).toBe('mark');
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
});

describe('the readers (outreachStop) with AgentWeb\'s org listed and the global mode detect', () => {
  beforeEach(async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    await markStop('org:aw', PAT, { at: '2026-12-18T00:00:00.000Z', kind: 'replied', replyId: 'r1' });
    await markStop('org:cust', PAT, { at: '2026-12-18T00:00:00.000Z', kind: 'replied', replyId: 'r1' }); // written in mark earlier, say
  });

  it('test 1: an agent send for the listed org is refused; for another org it is not, and nothing is read', async () => {
    expect(await stoppedRecipients(['aw-1'], [PAT])).toEqual([{ address: PAT, kind: 'replied' }]);
    const before = store.calls.batchGet ?? 0;
    expect(await stoppedRecipients(['cust-1'], [PAT])).toEqual([]);
    expect(store.calls.batchGet ?? 0).toBe(before);
  });

  it('a sequence step: stopped in the listed org (by the sequence owner or by the list owner), not in another', async () => {
    expect(await isEnrollmentStopped({ userId: 'aw-1', listId: 'aw-list' }, { email: PAT })).toBe(true);
    expect(await isEnrollmentStopped({ userId: 'cust-1', listId: 'aw-list' }, { email: PAT })).toBe(true); // the list owner is in the listed org
    expect(await isEnrollmentStopped({ userId: 'cust-1', listId: 'cust-list' }, { email: PAT })).toBe(false);
  });

  it('enrolling: only the lists judged in a listed scope leave anybody out', async () => {
    const check = await enrollmentStops('cust-1', [{ leadEmail: PAT, listId: 'aw-list' }, { leadEmail: PAT, listId: 'cust-list' }]);
    expect(check!({ leadEmail: PAT, listId: 'aw-list' })).toBe('replied');
    expect(check!({ leadEmail: PAT, listId: 'cust-list' })).toBeNull();
    expect(await enrollmentStops('cust-1', [{ leadEmail: PAT, listId: 'cust-list' }])).toBeNull();
  });

  it('the contact notice shows for the listed org only', async () => {
    expect((await outreachStopView(['aw-1'], { email: PAT })).notice).toContain('replied to one of your outreach emails');
    expect((await outreachStopView(['cust-1'], { email: PAT })).notice).toBeNull();
  });
});

describe('r1 B1: a scope is listed and a user\'s scopes cannot be read: the readers fail closed, as when a stop row cannot be read', () => {
  beforeEach(async () => {
    mockSettings.set(MODE, 'detect').set(SCOPES, 'org:aw');
    await markStop('org:aw', PAT, { at: '2026-12-18T00:00:00.000Z', kind: 'replied', replyId: 'r1' });
    expect(await markScopesListed()).toBe(true); // the list is read well first; then the users' scopes stop being readable
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
  });

  it('an agent send, a sequence step and a contact lookup cannot be judged: they throw (the send is refused, the step held), nothing is let through', async () => {
    await expect(stoppedRecipients(['aw-1'], [PAT])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
    await expect(stoppedRecipients(['cust-1'], [PAT])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError); // whether they are in a listed org cannot be told either
    await expect(stoppedAmong(['cust-1'], [PAT])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
    await expect(isEnrollmentStopped({ userId: 'cust-1', listId: 'cust-list' }, { email: PAT })).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError);
  });
  it('a LinkedIn send and an X message are refused as unverified; the contact page says the stop could not be read; enrolling enrolls (the worker then holds each step)', async () => {
    expect(await linkedInLeadRefusal('cust-1', 'cust-list', 'lead-1', 'https://www.linkedin.com/in/pat')).toMatchObject({ blocked: true, reason: 'replied_unverified' });
    expect(await xDmRefusal('cust-1', 'cust-1', { lead_email: PAT })).toMatchObject({ blocked: true, reason: 'replied_unverified' });
    expect(await outreachStopView(['cust-1'], { email: PAT })).toMatchObject({ notice: null, unverified: true });
    expect(await enrollmentStops('cust-1', [{ leadEmail: PAT, listId: 'cust-list' }])).toBeNull();
  });
  it('r2: a user outside the listed org whose scopes were resolved earlier is not refused when their scopes cannot be read now (the readers answer as the global mode)', async () => {
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => (orgOf(id) ? { userId: id, orgId: orgOf(id) } : { userId: id }));
    expect(await stoppedRecipients(['cust-1'], [PAT])).toEqual([]); // resolved while the read worked
    expect(await isEnrollmentStopped({ userId: 'cust-1', listId: 'cust-list' }, { email: PAT })).toBe(false); // the sequence owner and the list owner both
    const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await stoppedRecipients(['cust-1'], [PAT])).toEqual([]); // not refused
    expect(await isEnrollmentStopped({ userId: 'cust-1', listId: 'cust-list' }, { email: PAT })).toBe(false);
    await expect(stoppedRecipients(['cust-never-read'], [PAT])).rejects.toBeInstanceOf(ReplyStopScopesUnreadableError); // a user never resolved still cannot be judged
    spy.mockRestore();
  });
  it('once the scopes can be read again the answers are the normal ones', async () => {
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => (orgOf(id) ? { userId: id, orgId: orgOf(id) } : { userId: id }));
    expect(await stoppedRecipients(['aw-1'], [PAT])).toEqual([{ address: PAT, kind: 'replied' }]);
    expect(await stoppedRecipients(['cust-1'], [PAT])).toEqual([]);
  });
});

describe('r1 B1: nothing listed and a user\'s scopes unreadable: no read, no hold, exactly as before', () => {
  it.each(['detect', 'off'])('global %s: every reader answers as before and no user is read', async (global) => {
    mockSettings.set(MODE, global);
    (userDb.getUserById as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await stoppedRecipients(['aw-1'], [PAT])).toEqual([]);
    expect(await isEnrollmentStopped({ userId: 'aw-1', listId: 'aw-list' }, { email: PAT })).toBe(false);
    expect(await enrollmentStops('aw-1', [{ leadEmail: PAT, listId: 'aw-list' }])).toBeNull();
    expect(await linkedInLeadRefusal('aw-1', 'aw-list', 'lead-1', 'https://www.linkedin.com/in/pat')).toBeNull();
    expect(await xDmRefusal('aw-1', 'aw-1', { lead_email: PAT })).toBeNull();
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
});

describe('nothing listed: every reader answers exactly as before CAN', () => {
  it.each(['detect', 'off'])('global %s: no stop is read, nobody is refused or stopped, no list owner is read', async (global) => {
    mockSettings.set(MODE, global);
    await markStop('org:aw', PAT, { at: '2026-12-18T00:00:00.000Z', kind: 'replied', replyId: 'r1' });
    const calls = { ...store.calls };
    expect(await stoppedRecipients(['aw-1'], [PAT])).toEqual([]);
    expect(await isEnrollmentStopped({ userId: 'aw-1', listId: 'aw-list' }, { email: PAT })).toBe(false);
    expect(await enrollmentStops('aw-1', [{ leadEmail: PAT, listId: 'aw-list' }])).toBeNull();
    expect(store.calls).toEqual(calls);
    expect(crmDb.getLeadListById).not.toHaveBeenCalled();
    expect(crmDb.getLeadListOwners).not.toHaveBeenCalled();
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
  it('global mark: everybody, listed or not', async () => {
    mockSettings.set(MODE, 'mark').set(SCOPES, 'org:aw');
    await markStop('org:cust', PAT, { at: '2026-12-18T00:00:00.000Z', kind: 'replied', replyId: 'r1' });
    expect(await stoppedRecipients(['cust-1'], [PAT])).toEqual([{ address: PAT, kind: 'replied' }]);
  });
});
