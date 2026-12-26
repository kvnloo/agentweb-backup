/**
 * ENG-3401: the account-level outreach pause. The store and the user/org records are in memory and follow the real conditional-write rules; the
 * module itself is real. The routes (who may resume) are in routes/__tests__/outreachPause.test.ts.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const rows = new Map<string, any>();
const users: Record<string, any> = {};
const orgs: Record<string, any> = {};
const flags = { readFails: false, failNextReads: 0 };
const conflict = () => Object.assign(new Error('conditional'), { code: 'ConditionalCheckFailedException' });

jest.mock('../settingsService', () => ({
  settingsService: {
    getSettingConsistent: jest.fn(async (name: string) => { if (flags.readFails) throw new Error('dynamo down'); if (flags.failNextReads > 0) { flags.failNextReads -= 1; throw new Error('dynamo blip'); } return rows.has(name) ? { settingName: name, settingValue: rows.get(name) } : null; }),
    setSettingIfAbsent: jest.fn(async (name: string, value: string) => { if (rows.has(name)) return false; rows.set(name, value); return true; }),
    setSettingIfValueMatches: jest.fn(async (name: string, value: string, expected: string) => { if (rows.get(name) !== expected) throw conflict(); rows.set(name, value); }),
  },
}));
jest.mock('../db', () => ({
  userDb: { getUserByIdConsistent: jest.fn(async (id: string) => users[id]) },
  orgDb: { getOrgById: jest.fn(async (id: string) => orgs[id] ?? null) },
}));

import {
  actorFromRequest, assertOutreachNotPaused, AUDIT_MAX, carryOrgPauseToMembers, cleanReason, getPauseStatus, READ_RETRY_BACKOFF_MS, OUTREACH_PAUSED_MESSAGE, OutreachPausedError, outreachPauseCode, outreachPauseRefusal,
  pauseOutreach, publicChange, settingNameFor, unpauseAllowance, unpauseOutreach, type Actor,
} from '../outreachPause';
import { SenderDailyLimitExceededError } from '../senderUsageTracker';

const emma: Actor = { userId: 'solo', kind: 'agent', via: 'emma' };
const person = (userId: string): Actor => ({ userId, email: `${userId}@x.test`, kind: 'human', via: 'session' });
const session = (userId: string) => ({ userId });
const resume = async (userId: string) => {
  const a = await unpauseAllowance(session(userId));
  if (!a.ok) throw new Error(a.message);
  return unpauseOutreach(userId, person(userId), 'resume', a.scopes);
};

beforeEach(() => {
  rows.clear(); flags.readFails = false; flags.failNextReads = 0;
  for (const k of Object.keys(users)) delete users[k];
  Object.assign(users, {
    solo: { userId: 'solo' }, other: { userId: 'other' },
    owner: { userId: 'owner', orgId: 'o1', orgRole: 'owner' }, admin: { userId: 'admin', orgId: 'o1', orgRole: 'admin' }, member: { userId: 'member', orgId: 'o1', orgRole: 'member' },
  });
  orgs.o1 = { orgId: 'o1', ownerUserId: 'owner' };
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the pause and who it covers', () => {
  it('an account nobody paused may send; a paused one may not, and others are not touched', async () => {
    await expect(assertOutreachNotPaused(['solo'])).resolves.toBeUndefined();
    await pauseOutreach('solo', emma, 'customer asked to hold');
    await expect(assertOutreachNotPaused(['solo'])).rejects.toThrow(OUTREACH_PAUSED_MESSAGE);
    await expect(assertOutreachNotPaused(['other'])).resolves.toBeUndefined();
    expect(await outreachPauseRefusal(['other', 'solo'])).toEqual({ status: 423, code: 'outreach_paused', message: OUTREACH_PAUSED_MESSAGE });
  });

  it('one org member pausing stops every member of the org', async () => {
    await pauseOutreach('member', person('member'), 'hold');
    for (const id of ['owner', 'admin', 'member']) expect(await outreachPauseCode([id])).toBe('outreach_paused');
  });

  it('a person who paused on their own and then joins or creates an org is still paused', async () => {
    await pauseOutreach('solo', person('solo'), 'hold');
    users.solo = { userId: 'solo', orgId: 'o1', orgRole: 'member' };
    expect(await outreachPauseCode(['solo'])).toBe('outreach_paused');
    expect((await getPauseStatus('solo')).paused).toBe(true);
    expect(await outreachPauseCode(['owner'])).toBeNull();
  });

  it('is a daily-limit error, so every batch that stops at the limit also stops at the pause', () => {
    const e = new OutreachPausedError('s1');
    expect(e).toBeInstanceOf(SenderDailyLimitExceededError);
    expect(e.message).toBe(OUTREACH_PAUSED_MESSAGE);
  });
});

describe('what cannot be checked refuses', () => {
  it.each([
    ['the pause row cannot be read', () => { flags.readFails = true; }, ['solo']],
    ['the user record is missing', () => { delete users.solo; }, ['solo']],
    ['one of two users is missing', () => { delete users.other; }, ['solo', 'other']],
    ['there is no user at all', () => undefined, [undefined, '']],
  ])('%s', async (_name, arrange, ids) => {
    arrange();
    expect(await outreachPauseRefusal(ids as string[])).toEqual(expect.objectContaining({ status: 503, code: 'outreach_pause_unverified' }));
  });

  it.each(['not json', 'null', '[]', '{}', '{"paused":"false","audit":[]}', '{"paused":false}', undefined, 7])('a corrupt row (%p) reads as paused', async (raw) => {
    rows.set(settingNameFor({ kind: 'user', id: 'solo' }), raw);
    expect(await outreachPauseCode(['solo'])).toBe('outreach_paused');
    expect(await getPauseStatus('solo')).toEqual(expect.objectContaining({ paused: true, unreadable: true }));
  });

  it('the owner can still resume from a corrupt row, and the audit says what was lost', async () => {
    rows.set(settingNameFor({ kind: 'user', id: 'solo' }), '{broken');
    const status = await resume('solo');
    expect(status.paused).toBe(false);
    expect(status.audit[0]).toEqual(expect.objectContaining({ action: 'unpause', previousUnreadable: true }));
  });
});

describe('who may resume', () => {
  it('the owner of their own account, and an org owner or admin', async () => {
    for (const id of ['solo', 'owner', 'admin']) {
      await pauseOutreach(id, emma, 'hold');
      expect(await resume(id)).toEqual(expect.objectContaining({ paused: false, changed: true }));
      expect(await outreachPauseCode([id])).toBeNull();
    }
  });

  it.each([{ isSelfCall: true }, { isDelegated: true }, { isOutsideAgentCall: true }, { restrictionProfile: 'share_visitor' }])('not a caller marked %p, even as the owner', async (mark) => {
    expect((await unpauseAllowance({ userId: 'solo', ...mark })).ok).toBe(false);
    expect((await unpauseAllowance({ userId: 'owner', ...mark })).ok).toBe(false);
  });

  it.each([{ isSelfCall: true }, { isDelegated: true }, { isOutsideAgentCall: true }, { restrictionProfile: 'share_visitor' }])('the words refusing %p, and the paused message, name an owner or admin (the code lets both resume), not only "the account owner"', async (mark) => {
    const refused = await unpauseAllowance({ userId: 'solo', ...mark });
    expect(refused).toEqual({ ok: false, message: expect.stringMatching(/^Only an owner or admin can resume outreach, signed in to AgentWeb themselves\./) });
    expect(JSON.stringify(refused)).not.toMatch(/account owner/i);
    expect(OUTREACH_PAUSED_MESSAGE).toBe('Outreach is paused for this account. Nothing was sent. Only an owner or admin can resume it in Settings.');
    expect(OUTREACH_PAUSED_MESSAGE).not.toMatch(/account owner/i);
  });

  it('not a plain org member, nor an owner role left over from another org', async () => {
    await pauseOutreach('owner', person('owner'), 'hold');
    expect(await unpauseAllowance(session('member'))).toEqual({ ok: false, message: expect.stringMatching(/owner or admin/) });
    // An org read that fails refuses (see 'an org read that fails is not a deleted org'); an org that is gone is the deletion case (edge cases).
  });

  it('a member may lift only their own earlier pause, never the org one', async () => {
    await pauseOutreach('solo', person('solo'), 'mine');
    users.solo = { userId: 'solo', orgId: 'o1', orgRole: 'member' };
    const a = await unpauseAllowance(session('solo'));
    expect(a).toEqual({ ok: true, scopes: [{ kind: 'user', id: 'solo' }] });
    await pauseOutreach('owner', person('owner'), 'org hold'); // between the check and the change
    expect((await unpauseOutreach('solo', person('solo'), 'r', (a as any).scopes)).paused).toBe(true);
    expect(await outreachPauseCode(['solo'])).toBe('outreach_paused');
    expect((await unpauseAllowance(session('solo'))).ok).toBe(false);
  });
});

describe('the audit trail', () => {
  it('keeps who, when, what, why and whether it was an agent, newest first', async () => {
    await pauseOutreach('solo', emma, 'user asked to stop');
    await resume('solo');
    const { audit } = await getPauseStatus('solo');
    expect(audit).toEqual([
      { at: expect.any(String), action: 'unpause', actorUserId: 'solo', actorEmail: 'solo@x.test', actorKind: 'human', via: 'session', reason: 'resume' },
      { at: expect.any(String), action: 'pause', actorUserId: 'solo', actorKind: 'agent', via: 'emma', reason: 'user asked to stop' },
    ]);
  });

  it('three pauses at the same moment: exactly one pauses and is recorded, the others change nothing', async () => {
    const results = await Promise.all([pauseOutreach('owner', person('owner'), 'a'), pauseOutreach('admin', person('admin'), 'b'), pauseOutreach('member', person('member'), 'c')]);
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    const { audit, paused } = await getPauseStatus('owner');
    expect(paused).toBe(true);
    expect(audit).toHaveLength(1);
  });

  it('a pause while already paused is a no-op: no write, no entry, and it says so', async () => {
    expect((await pauseOutreach('solo', emma, 'first')).changed).toBe(true);
    const before = rows.get(settingNameFor({ kind: 'user', id: 'solo' }));
    const again = await pauseOutreach('solo', emma, 'second');
    expect(again).toEqual(expect.objectContaining({ changed: false, paused: true }));
    expect(rows.get(settingNameFor({ kind: 'user', id: 'solo' }))).toBe(before);
    expect(again.audit.map((e) => e.reason)).toEqual(['first']);
  });

  it('an agent pausing over and over never pushes the pause/resume transitions out of the trail', async () => {
    await pauseOutreach('solo', person('solo'), 'owner stop');
    for (let i = 0; i < AUDIT_MAX + 5; i++) await pauseOutreach('solo', emma, `again ${i}`);
    expect((await getPauseStatus('solo')).audit.map((e) => e.reason)).toEqual(['owner stop']);
  });

  it('resuming what is not paused changes and records nothing; the trail is bounded', async () => {
    expect((await resume('solo')).changed).toBe(false);
    expect(rows.size).toBe(0);
    for (let i = 0; i < AUDIT_MAX + 5; i++) {
      await pauseOutreach('solo', emma, `r${i}`);
      await resume('solo');
    }
    const { audit } = await getPauseStatus('solo');
    expect(audit).toHaveLength(AUDIT_MAX);
    expect(audit[1].reason).toBe(`r${AUDIT_MAX + 4}`);
    expect(audit[0].action).toBe('unpause');
  });

  it('a reason is one bounded line with no hidden characters, and an empty one is no reason', () => {
    expect(cleanReason('hold\n\u202eevil\u200b\u2028  now')).toBe('hold evil now');
    expect(cleanReason('x'.repeat(900))).toHaveLength(500);
    for (const bad of ['', '  \u200b ', undefined, null, 5, {}, ['a']]) expect(cleanReason(bad)).toBeNull();
  });
});

describe('edge cases (ENG-3401)', () => {
  it('leaving an org with the pause carried: the person stays paused on their own row, with an entry saying why', async () => {
    await pauseOutreach('member', person('member'), 'org-wide stop');
    expect(await carryOrgPauseToMembers('o1', ['member'], person('member'), 'left')).toEqual(['member']);
    users.member = { userId: 'member' }; // left the org
    await expect(assertOutreachNotPaused(['member'])).rejects.toBeInstanceOf(OutreachPausedError);
    await expect(assertOutreachNotPaused(['owner'])).rejects.toBeInstanceOf(OutreachPausedError); // the org itself stays paused
    const { audit, scope } = await getPauseStatus('member');
    expect(scope).toEqual({ kind: 'user', id: 'member' });
    expect(audit).toEqual([expect.objectContaining({ action: 'pause', actorUserId: 'member', reason: 'Outreach was paused for your organization when you left it. Leaving an organization does not resume outreach.', carriedFromOrgId: 'o1' })]);
    // once out, the person may lift their own row (the org is no longer theirs)
    expect((await resume('member')).paused).toBe(false);
  });

  it.each([
    ['left', 'Outreach was paused for your organization when you left it. Leaving an organization does not resume outreach.'],
    ['removed', 'Outreach was paused for your organization when you were removed from it. Being removed from an organization does not resume outreach.'],
    ['org_deleted', 'Outreach was paused for your organization when it was deleted. Deleting an organization does not resume outreach.'],
  ] as const)('a carry for %s names the reason in plain words, for every person given', async (why, words) => {
    await pauseOutreach('owner', person('owner'), 'stop');
    expect((await carryOrgPauseToMembers('o1', ['owner', 'admin', 'member', 'member', ''], person('owner'), why)).sort()).toEqual(['admin', 'member', 'owner']);
    for (const id of ['owner', 'admin', 'member']) {
      expect(rows.has(settingNameFor({ kind: 'user', id }))).toBe(true);
      expect((await getPauseStatus('solo')).paused).toBe(false);
    }
    const memberRow = JSON.parse(rows.get(settingNameFor({ kind: 'user', id: 'member' })));
    expect(memberRow.audit[0].reason).toBe(words);
  });

  it.each(['left', 'removed', 'org_deleted'] as const)('a carry for %s never puts the organization id in the words a customer reads; it is kept in an internal field', async (why) => {
    const orgId = 'org_8f3a21c9';
    orgs[orgId] = { orgId, ownerUserId: 'owner' };
    users.owner = { userId: 'owner', orgId, orgRole: 'owner' };
    await pauseOutreach('owner', person('owner'), 'stop');
    expect(await carryOrgPauseToMembers(orgId, ['member'], person('owner'), why)).toEqual(['member']);
    const entry = JSON.parse(rows.get(settingNameFor({ kind: 'user', id: 'member' }))!).audit[0];
    expect(entry.reason).not.toContain(orgId);
    expect(entry.reason).not.toMatch(/\borg_|\bo1\b|organization [A-Za-z0-9_-]+ when/);
    expect(entry.reason).toMatch(/^Outreach was paused for your organization when /);
    expect(entry.carriedFromOrgId).toBe(orgId);
    // What a customer or an API caller is shown has no internal field, and the entry's other fields are kept.
    const shown = publicChange(entry);
    expect(shown).not.toHaveProperty('carriedFromOrgId');
    expect(JSON.stringify(shown)).not.toContain(orgId);
    const rest = { ...entry };
    delete rest.carriedFromOrgId;
    expect(shown).toEqual(rest);
    // The org's own pause entry, and a person's own pause, carry no such field.
    expect(JSON.parse(rows.get(settingNameFor({ kind: 'org', id: orgId }))!)?.audit?.[0]).not.toHaveProperty('carriedFromOrgId');
  });

  it('publicChange passes through an entry it cannot read as it is (a corrupt trail)', () => {
    for (const odd of [null, undefined, 'x', 5, []] as unknown[]) expect(publicChange(odd as never)).toBe(odd);
    const plain = { at: 'now', action: 'pause', actorUserId: 'u', actorKind: 'human', via: 'session', reason: 'r' } as const;
    expect(publicChange(plain)).toEqual(plain);
  });

  it('a carry from an org that is not paused writes nothing', async () => {
    expect(await carryOrgPauseToMembers('o1', ['member'], person('owner'), 'removed')).toEqual([]);
    expect(rows.size).toBe(0);
  });

  it('a carry onto a person who had paused on their own keeps their entry and adds none', async () => {
    rows.set(settingNameFor({ kind: 'user', id: 'member' }), JSON.stringify({ paused: true, changedAt: '2026-12-01T00:00:00.000Z', audit: [{ at: '2026-12-01T00:00:00.000Z', action: 'pause', actorUserId: 'member', actorKind: 'human', via: 'session', reason: 'mine' }] }));
    await pauseOutreach('owner', person('owner'), 'stop');
    expect(await carryOrgPauseToMembers('o1', ['member'], person('owner'), 'removed')).toEqual([]);
    expect(JSON.parse(rows.get(settingNameFor({ kind: 'user', id: 'member' }))).audit.map((e: any) => e.reason)).toEqual(['mine']);
  });

  it('a corrupt org row counts as paused and is carried; an org row that cannot be read (twice) throws, so the membership is not changed', async () => {
    rows.set(settingNameFor({ kind: 'org', id: 'o1' }), '{broken');
    expect(await carryOrgPauseToMembers('o1', ['member'], person('owner'), 'removed')).toEqual(['member']);
    rows.clear();
    flags.readFails = true;
    await expect(carryOrgPauseToMembers('o1', ['member'], person('owner'), 'removed')).rejects.toThrow();
  });

  it('a person the org deletion missed (index lag) stays paused by the kept org row and is not stuck: they may lift it themselves, an agent may not', async () => {
    await pauseOutreach('owner', person('owner'), 'org-wide stop');
    users.missed = { userId: 'missed', orgId: 'o1', orgRole: 'member' };
    delete orgs.o1; // deleted; the deletion did not see 'missed', whose record still points at it
    expect(await outreachPauseCode(['missed'])).toBe('outreach_paused');
    expect(await unpauseAllowance({ userId: 'missed', isSelfCall: true })).toEqual(expect.objectContaining({ ok: false }));
    expect(await unpauseAllowance({ userId: 'missed', isDelegated: true })).toEqual(expect.objectContaining({ ok: false }));
    expect((await resume('missed')).paused).toBe(false);
    expect(await outreachPauseCode(['missed'])).toBeNull();
    orgs.o1 = { orgId: 'o1', ownerUserId: 'owner' };
  });

  it('the self-resume for a deleted org trusts only a consistent read of the org record (a stale read must not count as deleted)', async () => {
    const { orgDb } = jest.requireMock('../db');
    users.missed = { userId: 'missed', orgId: 'o1', orgRole: 'member' };
    orgDb.getOrgById.mockClear();
    await unpauseAllowance(session('missed'));
    expect(orgDb.getOrgById).toHaveBeenCalledTimes(1);
    expect(orgDb.getOrgById).toHaveBeenCalledWith('o1', undefined, true); // consistent = true, i.e. ConsistentRead: true in orgDb.getOrgById
  });

  it('an org read that fails is not a deleted org: resuming throws (the route answers 503)', async () => {
    await pauseOutreach('member', person('member'), 'stop');
    const { orgDb } = jest.requireMock('../db');
    orgDb.getOrgById.mockRejectedValueOnce(new Error('dynamo down'));
    await expect(unpauseAllowance(session('member'))).rejects.toThrow('dynamo down');
  });

  it('a carry with no org writes nothing', async () => {
    expect(await carryOrgPauseToMembers('', ['member'], person('owner'), 'left')).toEqual([]);
  });

  it('a pause and a resume at the same moment: no transition is lost, and the row ends paused or resumed, never corrupt', async () => {
    await pauseOutreach('solo', person('solo'), 'first');
    const allowance = await unpauseAllowance(session('solo'));
    if (!allowance.ok) throw new Error(allowance.message);
    await Promise.all([pauseOutreach('solo', emma, 'agent stop'), unpauseOutreach('solo', person('solo'), 'go', allowance.scopes)]);
    const status = await getPauseStatus('solo');
    expect(status.unreadable).toBeUndefined();
    const reasons = status.audit.map((e) => e.reason);
    // The agent's pause either landed on the paused row (a no-op) or after the resume (a new pause, newest).
    expect([['go', 'first'], ['agent stop', 'go', 'first']]).toContainEqual(reasons);
    expect(status.paused).toBe(status.audit[0].action === 'pause'); // the newest entry is the state
  });

  it('a change that keeps losing the race fails loudly instead of being dropped (the route answers 503)', async () => {
    await pauseOutreach('solo', person('solo'), 'first');
    const { settingsService } = jest.requireMock('../settingsService');
    settingsService.setSettingIfValueMatches.mockImplementation(async () => { throw conflict(); });
    const allowance = await unpauseAllowance(session('solo'));
    if (!allowance.ok) throw new Error(allowance.message);
    await expect(unpauseOutreach('solo', person('solo'), 'go', allowance.scopes)).rejects.toThrow('changed at the same time');
    settingsService.setSettingIfValueMatches.mockImplementation(async (name: string, value: string, expected: string) => { if (rows.get(name) !== expected) throw conflict(); rows.set(name, value); });
  });

  it('a read that fails once is retried after a short wait: a passing error does not refuse a send', async () => {
    flags.failNextReads = 1;
    const started = Date.now();
    await expect(assertOutreachNotPaused(['solo'])).resolves.toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(READ_RETRY_BACKOFF_MS - 20);
    await pauseOutreach('solo', emma, 'stop');
    flags.failNextReads = 1;
    expect(await outreachPauseCode(['solo'])).toBe('outreach_paused');
  });

  it('a read that fails twice refuses as unverified (one retry, not a loop)', async () => {
    flags.failNextReads = 2;
    expect(await outreachPauseCode(['solo'])).toBe('outreach_pause_unverified');
    expect(flags.failNextReads).toBe(0);
  });

  it('the audit actor of a request: a session, a delegate (the staff member behind it), an agent key', () => {
    expect(actorFromRequest({ user: { userId: 'u', email: 'u@x' } })).toEqual({ userId: 'u', email: 'u@x', kind: 'human', via: 'session' });
    expect(actorFromRequest({ user: { userId: 'u' }, delegateInfo: { isDelegated: true, adminUserId: 'staff', adminEmail: 's@x' } })).toEqual({ userId: 'staff', email: 's@x', kind: 'human', via: 'delegated' });
    expect(actorFromRequest({ user: { userId: 'u' }, isSelfCall: true })).toEqual(expect.objectContaining({ kind: 'agent', via: 'mcp' }));
    expect(actorFromRequest({ user: { userId: 'u' }, isSelfCall: true, isOutsideAgentCall: true })).toEqual(expect.objectContaining({ kind: 'agent', via: 'api_key' }));
  });

  it('a send for a user that does not exist, or with no user at all, refuses as unverified', async () => {
    await expect(assertOutreachNotPaused(['ghost'])).rejects.toMatchObject({ unverified: true });
    await expect(assertOutreachNotPaused([undefined, null, ''])).rejects.toMatchObject({ unverified: true });
  });
});

describe('every place that sends email is classified', () => {
  // A new file that sends email must be put in one of these lists on purpose: behind the pause (it can reach leads), or exempt, with why.
  const SRC = join(__dirname, '..', '..');
  const BEHIND_THE_PAUSE = ['services/sendAsSender.ts', 'emma/tools.ts', 'routes/emmaApi.ts', 'routes/webhooks.ts'];
  const EXEMPT = new Set([
    // mail to our own users, their teams and our own staff
    'controllers/auth.ts', 'routes/org.ts', 'routes/support.ts', 'routes/admin.ts', 'cron/accountHealthClassifierCron.ts', 'services/agentSuiteSlackHardening.ts',
    'services/leadListAlertService.ts', 'services/whatsappOwnerNotices.ts', 'services/whatsappInboundSupport.ts', 'services/voice/hotLeadCallPlatformAlert.ts',
    'services/voice/hotLeadCallCapNotices.ts', 'services/linkedInDisconnectNotifyService.ts', 'services/metaConnectionExpiredAlert.ts', 'services/approvalInboxCustomerNotify.ts',
    'services/gtmPlanNotificationService.ts', 'services/replyDigestService.ts', 'services/intakeService.ts', 'mcp/zomaReportSchedule.ts', 'mcp/zomaBilling.ts', 'mcp/zomaWeeklyReport.ts',
    // the system mailer itself, and task results and reports to subscribers and recipients a person configured
    'services/resendService.ts', 'services/emailService.ts', 'routes/slack.ts',
    // a result the recipient asked for themselves, from the system address
    'services/roadmapDelivery.ts', 'routes/resultEndpoints.ts', 'emma/impl/workPlans.ts', 'controllers/agentModeController.ts',
    // replies to someone who wrote to Emma
    'services/emmaEmailService.ts',
  ]);
  // Files whose own email call is mail to the account owner (exempt), while the outreach they run goes through a covered path and asks the pause itself.
  // The drip worker: its emailService call tells a sequence's owner about held steps; its lead email goes through sendAsSender and every step asks the pause.
  const OWNER_NOTICE_IN_COVERED_FILE = ['services/dripSequenceWorker.ts'];
  // The provider calls themselves: only these files talk to Gmail, Outlook or Resend directly, so every send goes through a function the lists above cover.
  const RAW_PROVIDER_SENDS = ['services/gmailService.ts', 'services/outlookService.ts', 'services/resendService.ts'];
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === '__tests__' || n === 'scripts' ? [] : files(p);
    return /\.ts$/.test(n) && !/\.(test|d)\.ts$/.test(n) ? [p] : [];
  });
  const code = (p: string) => readFileSync(p, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');

  it('no file sends email without being in a list', () => {
    const senders = files(SRC).filter((p) => /\.(sendEmail|sendSystemEmail|sendZomaEmail|sendEmailStrict)\(/.test(code(p))).map((p) => relative(SRC, p));
    expect(senders.filter((p) => !BEHIND_THE_PAUSE.includes(p) && !EXEMPT.has(p) && !OWNER_NOTICE_IN_COVERED_FILE.includes(p))).toEqual([]);
    expect([...BEHIND_THE_PAUSE, ...OWNER_NOTICE_IN_COVERED_FILE].filter((p) => !senders.includes(p))).toEqual([]);
  });

  it('only the provider files call Gmail, Outlook or Resend directly', () => {
    const raw = files(SRC).filter((p) => /users\.messages\.send\(|\boauth\.sendMailUrl\b|\.emails\.send\(/.test(code(p))).map((p) => relative(SRC, p));
    expect(raw.sort()).toEqual([...RAW_PROVIDER_SENDS].sort());
  });

  it('a file that sends lead email and an owner notice asks the pause before every step', () => {
    for (const p of OWNER_NOTICE_IN_COVERED_FILE) expect(code(join(SRC, p))).toMatch(/assertOutreachNotPaused\(/);
  });

  it('the covered files ask the pause, and the exempt ones do not', () => {
    for (const p of BEHIND_THE_PAUSE) expect(code(join(SRC, p))).toMatch(/assertOutreachNotPaused\(|outreachPauseRefusal\(/);
    // An exempt file never gates a send on the pause. (routes/org.ts uses the service only to carry an org's pause onto people who leave it.)
    for (const p of EXEMPT) expect(code(join(SRC, p))).not.toMatch(/assertOutreachNotPaused|outreachPauseRefusal|outreachPauseCode|isOutreachPausedFor/);
  });

  it('the Smartlead and Lemlist push services are built with the real check', () => {
    for (const p of ['services/smartleadPushRuntime.ts', 'services/lemlistRuntime.ts']) expect(code(join(SRC, p))).toMatch(/outreachPaused: outreachPauseCode,/);
  });
});

describe('every LinkedIn send to a lead is classified (ENG-3401: LinkedIn is outreach)', () => {
  const SRC = join(__dirname, '..', '..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === '__tests__' || n === 'scripts' ? [] : files(p);
    return /\.ts$/.test(n) && !/\.(test|d)\.ts$/.test(n) ? [p] : [];
  });
  const code = (p: string) => readFileSync(p, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
  // Emma's linkedin_outreach, the two CRM send routes, the sequence worker, and the invite step it alone calls.
  const BEHIND_THE_PAUSE = ['emma/impl/linkedin.ts', 'routes/crm.ts', 'services/dripSequenceWorker.ts'];
  const REACHED_ONLY_FROM_THE_WORKER = ['services/dripLinkedInInvite.ts'];

  it('only these files send a LinkedIn invitation, message or InMail', () => {
    const senders = files(SRC).filter((p) => /linkedInOutreachService\.(sendInvitation|sendMessage|sendInMail)\(/.test(code(p))).map((p) => relative(SRC, p));
    expect(senders.sort()).toEqual([...BEHIND_THE_PAUSE, ...REACHED_ONLY_FROM_THE_WORKER].sort());
  });

  it('only the LinkedIn service calls Unipile to send', () => {
    const raw = files(SRC).filter((p) => /users\.sendInvitation\(|messaging\.(startNewChat|sendMessage)\(/.test(code(p))).map((p) => relative(SRC, p));
    expect(raw).toEqual(['services/linkedInOutreachService.ts']);
  });

  it('the covered files ask the pause, and the invite step is called only by the worker', () => {
    for (const p of BEHIND_THE_PAUSE) expect(code(join(SRC, p))).toMatch(/assertOutreachNotPaused\(|outreachPauseRefusal\(/);
    const callers = files(SRC).filter((p) => /\bsendLinkedInInviteStep\(/.test(code(p))).map((p) => relative(SRC, p)).filter((p) => !REACHED_ONLY_FROM_THE_WORKER.includes(p));
    expect(callers).toEqual(['services/dripSequenceWorker.ts']);
  });
});
