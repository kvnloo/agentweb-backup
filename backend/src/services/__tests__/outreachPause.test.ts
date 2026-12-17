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
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === '__tests__' || n === 'scripts' ? [] : files(p);
    return /\.ts$/.test(n) && !/\.(test|d)\.ts$/.test(n) ? [p] : [];
  });
  const code = (p: string) => readFileSync(p, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');

  it('no file sends email without being in a list', () => {
    const senders = files(SRC).filter((p) => /\.(sendEmail|sendSystemEmail)\(/.test(code(p))).map((p) => relative(SRC, p));
    expect(senders.filter((p) => !BEHIND_THE_PAUSE.includes(p) && !EXEMPT.has(p))).toEqual([]);
    expect(BEHIND_THE_PAUSE.filter((p) => !senders.includes(p))).toEqual([]);
  });

  it('the covered files ask the pause, and the exempt ones do not', () => {
    for (const p of BEHIND_THE_PAUSE) expect(code(join(SRC, p))).toMatch(/assertOutreachNotPaused\(|outreachPauseRefusal\(/);
    for (const p of EXEMPT) expect(code(join(SRC, p))).not.toMatch(/outreachPause/);
  });

  it('the Smartlead and Lemlist push services are built with the real check', () => {
    for (const p of ['services/smartleadPushRuntime.ts', 'services/lemlistRuntime.ts']) expect(code(join(SRC, p))).toMatch(/outreachPaused: outreachPauseCode,/);
  });
});
