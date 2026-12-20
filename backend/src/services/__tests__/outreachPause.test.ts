/**
 * ENG-3401: the account-level outreach pause. The store and the user/org records are in memory and follow the real conditional-write rules; the
 * module itself is real. The routes (who may resume) are in routes/__tests__/outreachPause.test.ts.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const rows = new Map<string, any>();
const users: Record<string, any> = {};
const orgs: Record<string, any> = {};
const flags = { readFails: false };
const conflict = () => Object.assign(new Error('conditional'), { code: 'ConditionalCheckFailedException' });

jest.mock('../settingsService', () => ({
  settingsService: {
    getSettingConsistent: jest.fn(async (name: string) => { if (flags.readFails) throw new Error('dynamo down'); return rows.has(name) ? { settingName: name, settingValue: rows.get(name) } : null; }),
    setSettingIfAbsent: jest.fn(async (name: string, value: string) => { if (rows.has(name)) return false; rows.set(name, value); return true; }),
    setSettingIfValueMatches: jest.fn(async (name: string, value: string, expected: string) => { if (rows.get(name) !== expected) throw conflict(); rows.set(name, value); }),
  },
}));
jest.mock('../db', () => ({
  userDb: { getUserByIdConsistent: jest.fn(async (id: string) => users[id]) },
  orgDb: { getOrgById: jest.fn(async (id: string) => orgs[id] ?? null) },
}));

import {
  assertOutreachNotPaused, AUDIT_MAX, cleanReason, getPauseStatus, OUTREACH_PAUSED_MESSAGE, OutreachPausedError, outreachPauseCode, outreachPauseRefusal,
  pauseOutreach, settingNameFor, unpauseAllowance, unpauseOutreach, type Actor,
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
  rows.clear(); flags.readFails = false;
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

  it('not a plain org member, nor an owner role left over from another org', async () => {
    await pauseOutreach('owner', person('owner'), 'hold');
    expect(await unpauseAllowance(session('member'))).toEqual({ ok: false, message: expect.stringMatching(/owner or admin/) });
    orgs.o1 = null;
    expect((await unpauseAllowance(session('admin'))).ok).toBe(false); // the org cannot be read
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

  it('two pauses at the same moment both leave an entry', async () => {
    await Promise.all([pauseOutreach('owner', person('owner'), 'a'), pauseOutreach('admin', person('admin'), 'b'), pauseOutreach('member', person('member'), 'c')]);
    expect((await getPauseStatus('owner')).audit.map((e) => e.reason).sort()).toEqual(['a', 'b', 'c']);
  });

  it('resuming what is not paused changes and records nothing; the trail is bounded', async () => {
    expect((await resume('solo')).changed).toBe(false);
    expect(rows.size).toBe(0);
    for (let i = 0; i < AUDIT_MAX + 5; i++) await pauseOutreach('solo', emma, `r${i}`);
    const { audit } = await getPauseStatus('solo');
    expect(audit).toHaveLength(AUDIT_MAX);
    expect(audit.some((e) => e.reason === `r${AUDIT_MAX + 4}`)).toBe(true);
  });

  it('a reason is one bounded line with no hidden characters, and an empty one is no reason', () => {
    expect(cleanReason('hold\n\u202eevil\u200b\u2028  now')).toBe('hold evil now');
    expect(cleanReason('x'.repeat(900))).toHaveLength(500);
    for (const bad of ['', '  \u200b ', undefined, null, 5, {}, ['a']]) expect(cleanReason(bad)).toBeNull();
  });
});

describe('edge cases (ENG-3401)', () => {
  it('leaving an org leaves the org pause behind: the person sends again unless they paused themselves (a written limit, not a bug)', async () => {
    await pauseOutreach('member', person('member'), 'org-wide stop');
    await expect(assertOutreachNotPaused(['member'])).rejects.toBeInstanceOf(OutreachPausedError);
    users.member = { userId: 'member' }; // left the org
    await expect(assertOutreachNotPaused(['member'])).resolves.toBeUndefined();
    await expect(assertOutreachNotPaused(['owner'])).rejects.toBeInstanceOf(OutreachPausedError); // the org itself stays paused
  });

  it('a pause and a resume at the same moment: neither entry is lost, and the row ends paused or resumed, never corrupt', async () => {
    await pauseOutreach('solo', person('solo'), 'first');
    const allowance = await unpauseAllowance(session('solo'));
    if (!allowance.ok) throw new Error(allowance.message);
    await Promise.all([pauseOutreach('solo', emma, 'agent stop'), unpauseOutreach('solo', person('solo'), 'go', allowance.scopes)]);
    const status = await getPauseStatus('solo');
    expect(status.unreadable).toBeUndefined();
    expect(status.audit.map((e) => e.reason).sort()).toEqual(['agent stop', 'first', 'go']);
    expect(status.paused).toBe(status.audit[0].action === 'pause'); // the newest entry is the state
  });

  it('a change that keeps losing the race fails loudly instead of being dropped (the route answers 503)', async () => {
    await pauseOutreach('solo', person('solo'), 'first');
    const { settingsService } = jest.requireMock('../settingsService');
    settingsService.setSettingIfValueMatches.mockImplementation(async () => { throw conflict(); });
    await expect(pauseOutreach('solo', emma, 'again')).rejects.toThrow('changed at the same time');
    settingsService.setSettingIfValueMatches.mockImplementation(async (name: string, value: string, expected: string) => { if (rows.get(name) !== expected) throw conflict(); rows.set(name, value); });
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
    'services/gtmPlanNotificationService.ts', 'services/intakeService.ts', 'mcp/zomaReportSchedule.ts', 'mcp/zomaBilling.ts', 'mcp/zomaWeeklyReport.ts',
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
    for (const p of EXEMPT) expect(code(join(SRC, p))).not.toMatch(/outreachPause/);
  });

  it('the Smartlead and Lemlist push services are built with the real check', () => {
    for (const p of ['services/smartleadPushRuntime.ts', 'services/lemlistRuntime.ts']) expect(code(join(SRC, p))).toMatch(/outreachPaused: outreachPauseCode,/);
  });
});
