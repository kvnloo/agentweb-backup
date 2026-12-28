jest.mock('../services/db', () => ({ orgDb: {}, userDb: {}, crmDb: {} }));
jest.mock('../services/settingsService', () => ({ settingsService: {} }));

import { runScheduledDigest, runReplyDigestTick, sendTestDigest, digestView, digestsSwitchedOff, digestEmailSender, ACCOUNT_CONCURRENCY, COLLECT_BUDGET_MS, INGEST_LAG_MS, RECONCILE_EVERY_MS, TEST_COLLECT_BUDGET_MS, type RunDeps } from '../services/replyDigestService';
import { canManage, parseConfig, validateChange, type DigestAccount, type DigestScope, type DigestState, type ReplyDigestConfig } from '../services/replyDigestConfig';
import type { CollectedDigest, DigestItem } from '../services/replyDigestCollect';

/**
 * The reply digest's delivery: exactly once per account and slot across instances, catch-up after downtime, recipients (removed member, bounced address,
 * notifications off, none at all), skip when empty, who may read reply text, a failed send, the stop link, the test send, and who may change the settings.
 */
const ORG: DigestScope = { kind: 'org', id: 'org1' };
const config = (over: Partial<ReplyDigestConfig> = {}): ReplyDigestConfig => ({
  v: 1, enabled: true, weekdays: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC', recipientUserIds: ['u1', 'u2'], skipWhenEmpty: false,
  scheduleChangedAt: '2026-12-01T00:00:00Z', ...over,
});
const item = (over: Partial<DigestItem> = {}): DigestItem => ({
  category: 'replied', at: '2026-12-21T08:00:00Z', ownerUserId: 'u1', listId: 'L1', leadId: 'D1', listOwnerId: 'u1', leadName: 'Jane', sequences: ['S'], channel: 'email',
  source: { kind: 'enrollment', enrollment: { enrollmentId: 'e', sequenceId: 's', userId: 'u1', listId: 'L1', leadId: 'D1' } }, ...over,
});

/** One shared store, like AW-Settings: the claim is a conditional put, so it can be won once. */
class World {
  claims = new Map<string, Record<string, unknown>>();
  state = new Map<string, DigestState>();
  sent: Array<{ to: string; subject: string; html: string; text: string; headers?: Record<string, string> }> = [];
  failFor = new Set<string>();
  now = Date.parse('2026-12-21T09:02:00Z');
  cfg: ReplyDigestConfig | null = config();
  members: DigestAccount['members'] = new Map([
    ['u1', { userId: 'u1', email: 'owner@co.com', orgRole: 'owner' }],
    ['u2', { userId: 'u2', email: 'member@co.com', orgRole: 'member' }],
  ]);
  collected: CollectedDigest = { items: [item()], truncated: false };
  collectCalls: Array<[number, number]> = [];
  textWanted: Array<((owner: string) => boolean) | undefined> = [];
  deadlines: Array<number | undefined> = [];
  readable = true;

  deps(): RunDeps & { accountOfUser(userId: string): Promise<DigestAccount> } {
    return {
      now: () => this.now,
      readConfig: async () => (this.cfg ? { config: this.cfg, raw: JSON.stringify(this.cfg), exists: true } : { config: null, exists: false }),
      accountOfScope: async (scope) => ({ scope, members: this.members, org: { orgId: 'org1', ownerUserId: 'u1' } }),
      accountOfUser: async () => ({ scope: ORG, members: this.members, org: { orgId: 'org1', ownerUserId: 'u1' } }),
      readState: async (scope) => ({ ...(this.state.get(`${scope.kind}:${scope.id}`) ?? {}) }),
      writeState: async (scope, s) => { this.state.set(`${scope.kind}:${scope.id}`, s); },
      claimSlot: async (scope, slotIso, value) => {
        await new Promise((r) => setImmediate(r)); // let racing callers interleave
        const key = `${scope.kind}:${scope.id}:${slotIso}`;
        if (this.claims.has(key)) return false;
        this.claims.set(key, value);
        return true;
      },
      markSlot: async (scope, slotIso, value) => { this.claims.set(`${scope.kind}:${scope.id}:${slotIso}`, value); },
      collect: async (_a, since, until, textWanted, deadlineMs) => { this.collectCalls.push([since, until]); this.textWanted.push(textWanted); this.deadlines.push(deadlineMs); return this.collected; },
      sendEmail: async (to, subject, text, html, headers) => {
        if (this.failFor.has(to)) return 'failed';
        this.sent.push({ to, subject, html, text, headers });
        return 'sent';
      },
      canReadList: async () => this.readable,
      stopUrl: (scope, userId) => `https://api.example/stop?for=${scope.kind}:${scope.id}:${userId}`,
      portalUrl: 'https://app.agentweb.pro',
    };
  }
}

describe('runScheduledDigest', () => {
  it('two instances racing on the same slot: exactly one sends', async () => {
    const w = new World();
    const outcomes = await Promise.all([runScheduledDigest(ORG, w.deps()), runScheduledDigest(ORG, w.deps()), runScheduledDigest(ORG, w.deps())]);
    expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'claimed_elsewhere')).toHaveLength(2);
    expect(w.sent.map((s) => s.to).sort()).toEqual(['member@co.com', 'owner@co.com']);
  });

  it('never twice: later ticks in the same slot send nothing; the next day sends again, from where the last one ended', async () => {
    const w = new World();
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    w.now += 5 * 60_000;
    expect(await runScheduledDigest(ORG, w.deps())).toBe('claimed_elsewhere');
    expect(w.sent).toHaveLength(2);
    const firstEnd = Date.parse(w.state.get('org:org1')!.lastPeriodEnd!);
    w.now = Date.parse('2026-12-22T09:01:00Z');
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.collectCalls[1][0]).toBe(firstEnd);
    expect(w.sent).toHaveLength(4);
  });

  it('downtime: only the latest slot goes out, once, marked late; a slot past the catch-up window is not sent', async () => {
    const w = new World();
    w.state.set('org:org1', { lastPeriodEnd: '2026-12-18T09:00:00Z' });
    w.now = Date.parse('2026-12-21T13:00:00Z'); // down since Dec 18
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect([...w.claims.keys()]).toEqual(['org:org1:2026-12-21T09:00:00.000Z']);
    expect(w.collectCalls[0][0]).toBe(Date.parse('2026-12-18T09:00:00Z')); // the period covers the whole gap
    expect(w.sent[0].html).toContain('This digest was due at');
    const late = new World();
    late.now = Date.parse('2026-12-21T22:00:00Z');
    expect(await runScheduledDigest(ORG, late.deps())).toBe('not_due');
    expect(late.sent).toHaveLength(0);
  });

  it('feature off, or never set up: nothing is claimed or sent', async () => {
    const w = new World();
    w.cfg = config({ enabled: false });
    expect(await runScheduledDigest(ORG, w.deps())).toBe('off');
    w.cfg = null;
    expect(await runScheduledDigest(ORG, w.deps())).toBe('off');
    expect(w.claims.size).toBe(0);
    expect(w.sent).toHaveLength(0);
  });

  it('a stored time zone that is no longer valid: skipped and recorded, nothing claimed', async () => {
    const w = new World();
    w.cfg = config({ timeZone: 'Mars/Base' });
    expect(await runScheduledDigest(ORG, w.deps())).toBe('invalid_timezone');
    expect(w.state.get('org:org1')?.lastStatus).toBe('invalid_timezone');
    expect(w.claims.size).toBe(0);
  });

  it('a removed member, a bounced address and notifications turned off are skipped; with nobody left nothing is sent', async () => {
    const w = new World();
    w.cfg = config({ recipientUserIds: ['u1', 'u2', 'gone', 'u3'] });
    w.members.set('u3', { userId: 'u3', email: 'quiet@co.com', emailNotificationsEnabled: false });
    w.members.set('u2', { userId: 'u2', email: 'member@co.com', emailUndeliverable: true });
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.sent.map((s) => s.to)).toEqual(['owner@co.com']);
    expect(w.state.get('org:org1')?.skipped).toEqual([
      { userId: 'u2', why: 'address_bounced' }, { userId: 'gone', why: 'not_a_member' }, { userId: 'u3', why: 'notifications_off' },
    ]);
    const none = new World();
    none.cfg = config({ recipientUserIds: ['gone'] });
    expect(await runScheduledDigest(ORG, none.deps())).toBe('no_recipients');
    expect(none.sent).toHaveLength(0);
    expect(none.state.get('org:org1')?.lastStatus).toBe('no_recipients');
  });

  it('each recipient sees only what they may read; skipWhenEmpty sends nothing to someone with nothing new', async () => {
    const w = new World();
    w.readable = false;
    w.cfg = config({ skipWhenEmpty: true });
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.sent.map((s) => s.to)).toEqual(['owner@co.com']); // u2 cannot read the owner's list: nothing new for them
    expect(w.state.get('org:org1')?.skipped).toEqual([{ userId: 'u2', why: 'nothing_new' }]);
  });

  it('without skipWhenEmpty an empty period still sends a short "nothing needs your attention" digest', async () => {
    const w = new World();
    w.collected = { items: [], truncated: false };
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.sent[0].subject).toBe('AgentWeb daily reply digest: nothing needs your attention');
  });

  it('a failure after the claim is not retried (the slot stays claimed, so it is never sent twice)', async () => {
    const w = new World();
    const deps = { ...w.deps(), collect: async () => { throw new Error('boom'); } };
    expect(await runScheduledDigest(ORG, deps)).toBe('failed');
    expect(await runScheduledDigest(ORG, deps)).toBe('claimed_elsewhere');
    expect(w.sent).toHaveLength(0);
  });

  it('reply text goes only to the mailbox owner and to owners and admins; a member who may read the list gets name, tag and link', async () => {
    const w = new World();
    w.cfg = config({ recipientUserIds: ['u1', 'u2', 'u3', 'u4'] });
    w.members.set('u3', { userId: 'u3', email: 'admin@co.com', orgRole: 'admin' });
    w.members.set('u4', { userId: 'u4', email: 'seller@co.com', orgRole: 'member' });
    // u4's own sequence got the reply (u4's mailbox); the org owner is u1.
    w.collected = { items: [item({ ownerUserId: 'u4', snippet: 'Yes, call me Tuesday.' })], truncated: false };
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    const byTo = Object.fromEntries(w.sent.map((s) => [s.to, s.text]));
    expect(byTo['seller@co.com']).toContain('Yes, call me Tuesday.'); // the mailbox owner
    expect(byTo['owner@co.com']).toContain('Yes, call me Tuesday.'); // org owner
    expect(byTo['admin@co.com']).toContain('Yes, call me Tuesday.'); // org admin
    expect(byTo['member@co.com']).not.toContain('Yes, call me Tuesday.'); // a plain member who may read the list
    expect(byTo['member@co.com']).toContain('Jane: Replied');
    expect(byTo['member@co.com']).toContain('teammate\'s mailbox');
  });

  it('one recipient\'s failed send is logged and counted; the others still get theirs; nothing is retried', async () => {
    const w = new World();
    w.failFor.add('owner@co.com');
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.sent.map((s) => s.to)).toEqual(['member@co.com']);
    expect(w.state.get('org:org1')).toMatchObject({ lastStatus: 'sent', sent: 1, failed: 1, skipped: [{ userId: 'u1', why: 'send_failed' }] });
    const all = new World();
    all.failFor = new Set(['owner@co.com', 'member@co.com']);
    expect(await runScheduledDigest(ORG, all.deps())).toBe('failed');
    expect(all.state.get('org:org1')).toMatchObject({ lastStatus: 'failed', sent: 0, failed: 2 });
    expect(await runScheduledDigest(ORG, all.deps())).toBe('claimed_elsewhere'); // the slot is taken: never sent twice
  });

  it('when every copy failed, the period is not lost: the next digest starts where the last one that went out ended', async () => {
    const w = new World();
    w.state.set('org:org1', { lastPeriodEnd: '2026-12-20T09:00:00.000Z' });
    w.failFor = new Set(['owner@co.com', 'member@co.com']);
    expect(await runScheduledDigest(ORG, w.deps())).toBe('failed');
    expect(w.state.get('org:org1')).toMatchObject({ lastSlot: '2026-12-21T09:00:00.000Z', lastStatus: 'failed', lastPeriodEnd: '2026-12-20T09:00:00.000Z' });
    w.failFor.clear();
    w.now = Date.parse('2026-12-22T09:01:00Z');
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.collectCalls[1][0]).toBe(Date.parse('2026-12-20T09:00:00.000Z')); // covers Dec 20 to Dec 22, both days
    expect(w.state.get('org:org1')?.lastPeriodEnd).toBe(new Date(w.now - INGEST_LAG_MS).toISOString());
  });

  it('the period ends a little before the run, so an exit written just before it is still being indexed is counted next time, not lost', async () => {
    const w = new World();
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.collectCalls[0][1]).toBe(w.now - INGEST_LAG_MS);
  });

  it('reading cut short by the deadline: the period does not move on (the next digest reads it again), and the state and slot record say so', async () => {
    const w = new World();
    w.state.set('org:org1', { lastPeriodEnd: '2026-12-20T09:00:00.000Z' });
    w.collected = { items: [item()], truncated: true, cutShort: true };
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    expect(w.state.get('org:org1')).toMatchObject({ lastPeriodEnd: '2026-12-20T09:00:00.000Z', truncated: true, cutShort: true, lastStatus: 'sent' });
    expect(w.claims.get('org:org1:2026-12-21T09:00:00.000Z')).toMatchObject({ truncated: true, cutShort: true });
    expect(w.sent[0].text).toContain('The next digest will cover this period again');
    w.collected = { items: [], truncated: false };
    w.now = Date.parse('2026-12-22T09:01:00Z');
    await runScheduledDigest(ORG, w.deps());
    expect(w.collectCalls[1][0]).toBe(Date.parse('2026-12-20T09:00:00.000Z'));
  });

  it('a FIRST digest cut short: the next run reads again from this slot\'s start (nothing before the slot is lost)', async () => {
    const w = new World();
    w.collected = { items: [item()], truncated: true, cutShort: true };
    expect(await runScheduledDigest(ORG, w.deps())).toBe('sent');
    const firstStart = w.collectCalls[0][0];
    expect(w.state.get('org:org1')?.lastPeriodEnd).toBe(new Date(firstStart).toISOString());
    w.collected = { items: [], truncated: false };
    w.now = Date.parse('2026-12-22T09:01:00Z');
    await runScheduledDigest(ORG, w.deps());
    expect(w.collectCalls[1][0]).toBe(firstStart);
  });

  it('cut short with the last end beyond the 8-day cap: the next run reads again from this run\'s (fallback) start, not a stale end', async () => {
    const w = new World();
    w.state.set('org:org1', { lastPeriodEnd: '2026-12-10T09:00:00.000Z' }); // 11 days back: outside MAX_PERIOD_MS
    w.collected = { items: [item()], truncated: true, cutShort: true };
    await runScheduledDigest(ORG, w.deps());
    const start = w.collectCalls[0][0];
    expect(start).toBe(Date.parse('2026-12-20T09:00:00.000Z')); // the fallback: one slot back
    expect(w.state.get('org:org1')?.lastPeriodEnd).toBe(new Date(start).toISOString());
    w.collected = { items: [], truncated: false };
    w.now = Date.parse('2026-12-22T09:01:00Z');
    await runScheduledDigest(ORG, w.deps());
    expect(w.collectCalls[1][0]).toBe(start);
  });

  it('incomplete for another reason (page cap, failed read): recorded, but the period moves on (reading again would hit the same wall)', async () => {
    const w = new World();
    w.state.set('org:org1', { lastPeriodEnd: '2026-12-20T09:00:00.000Z' });
    w.collected = { items: [item()], truncated: true };
    await runScheduledDigest(ORG, w.deps());
    expect(w.state.get('org:org1')).toMatchObject({ lastPeriodEnd: new Date(w.now - INGEST_LAG_MS).toISOString(), truncated: true });
    expect(w.state.get('org:org1')).not.toHaveProperty('cutShort');
  });

  it('reading has a deadline (a scheduled digest sends what it read by then, marked incomplete)', async () => {
    const w = new World();
    await runScheduledDigest(ORG, w.deps());
    expect(w.deadlines[0]).toBe(w.now + COLLECT_BUDGET_MS);
  });

  it('the one-click unsubscribe headers reach the email service as its headers argument (6th, after cc), never as cc', async () => {
    const sendEmail = jest.fn(async () => undefined);
    await digestEmailSender({ sendEmail } as any)('a@co.com', 'S', 't', '<p>h</p>', { 'List-Unsubscribe': '<https://x/stop>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    expect(sendEmail).toHaveBeenCalledWith('a@co.com', 'S', 't', '<p>h</p>', undefined, { 'List-Unsubscribe': '<https://x/stop>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  });

  it('reads a member\'s mailbox only when someone getting the digest may see that text (an owner or admin, or that member)', async () => {
    const w = new World();
    w.cfg = config({ recipientUserIds: ['u2'] }); // only a member gets it
    await runScheduledDigest(ORG, w.deps());
    expect(w.textWanted[0]!('u2')).toBe(true);
    expect(w.textWanted[0]!('u1')).toBe(false);
    const withOwner = new World();
    await runScheduledDigest(ORG, withOwner.deps());
    expect(withOwner.textWanted[0]!('u3')).toBe(true);
  });

  it('a send that throws is caught the same way', async () => {
    const w = new World();
    const deps = { ...w.deps(), sendEmail: async () => { throw new Error('resend down'); } };
    expect(await runScheduledDigest(ORG, deps)).toBe('failed');
    expect(w.state.get('org:org1')?.failed).toBe(2);
  });

  it('each copy carries that recipient\'s own stop link, in the body and as one-click List-Unsubscribe', async () => {
    const w = new World();
    await runScheduledDigest(ORG, w.deps());
    const member = w.sent.find((s) => s.to === 'member@co.com')!;
    expect(member.text).toContain('Stop sending me this digest: https://api.example/stop?for=org:org1:u2');
    expect(member.headers).toEqual({ 'List-Unsubscribe': '<https://api.example/stop?for=org:org1:u2>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  });
});

describe('sendTestDigest', () => {
  it('goes to the caller only, claims no slot and moves no state', async () => {
    const w = new World();
    expect(await sendTestDigest('u2', w.deps())).toEqual({ sent: true, items: 1 });
    expect(w.sent.map((s) => s.to)).toEqual(['member@co.com']);
    expect(w.sent[0].subject.startsWith('[Test] ')).toBe(true);
    expect(w.claims.size).toBe(0);
    expect(w.state.size).toBe(0);
    expect(w.textWanted[0]!('u2')).toBe(true); // a member's test reads only their own mailbox
    expect(w.textWanted[0]!('u1')).toBe(false);
    expect(w.deadlines[0]).toBe(w.now + TEST_COLLECT_BUDGET_MS);
  });

  it('a staff member viewing the account gets the test at their own address, with that user\'s view (even if the user\'s address bounced)', async () => {
    const w = new World();
    w.members.set('u2', { userId: 'u2', email: 'member@co.com', orgRole: 'member', emailUndeliverable: true } as any);
    expect(await sendTestDigest('u2', w.deps(), { toEmail: 'staff@agentweb.pro' })).toEqual({ sent: true, items: 1 });
    expect(w.sent.map((s) => s.to)).toEqual(['staff@agentweb.pro']);
    expect(w.textWanted[0]!('u1')).toBe(false); // still only what u2 may read
  });

  it('a staff copy carries no reply text at all (names, tags and links only), even for an owner\'s view, and reads no mailbox', async () => {
    const w = new World();
    w.collected = { items: [item({ snippet: 'Call me Tuesday at 555-0100.' })], truncated: false };
    expect(await sendTestDigest('u1', w.deps(), { toEmail: 'staff@agentweb.pro' })).toEqual({ sent: true, items: 1 });
    expect(w.textWanted[0]!('u1')).toBe(false);
    expect(w.sent[0].text).not.toContain('555-0100');
    expect(w.sent[0].html).not.toContain('555-0100');
    expect(w.sent[0].text).toContain('sent to AgentWeb staff');
    expect(w.sent[0].text).toContain('Jane');
  });
  it('refuses a caller whose address bounced', async () => {
    const w = new World();
    w.members.set('u2', { userId: 'u2', email: 'member@co.com', emailUndeliverable: true });
    expect(await sendTestDigest('u2', w.deps())).toEqual({ sent: false, code: 'address_bounced' });
    expect(w.sent).toHaveLength(0);
  });
});

describe('settings', () => {
  const members = new Set(['u1', 'u2']);
  const ctx = { memberIds: members, now: '2026-12-21T10:00:00Z', by: 'u1' };
  it('refuses an invalid time zone, a non-member recipient, unknown fields, and turning on with nobody to send to', () => {
    expect(validateChange({ timeZone: 'Mars/Base' }, config(), ctx)).toMatchObject({ ok: false, code: 'invalid_timezone' });
    expect(validateChange({ recipientUserIds: ['u1', 'outsider'] }, config(), ctx)).toMatchObject({ ok: false, code: 'invalid_recipients' });
    expect(validateChange({ admin: true }, config(), ctx)).toMatchObject({ ok: false, code: 'invalid' });
    expect(validateChange({ enabled: true, recipientUserIds: [] }, config({ enabled: false }), ctx)).toMatchObject({ ok: false, code: 'no_recipients' });
    expect(validateChange({ time: '9am' }, config(), ctx)).toMatchObject({ ok: false, code: 'invalid_time' });
    expect(validateChange({ weekdays: [] }, config(), ctx)).toMatchObject({ ok: false, code: 'invalid_weekdays' });
    expect(validateChange({ slack: true }, config(), ctx)).toMatchObject({ ok: false, code: 'invalid' }); // no Slack copy in this version
  });
  it('stores the time zone as given and restarts the schedule clock only when the schedule changes', () => {
    const on = validateChange({ enabled: true, timeZone: 'Asia/Calcutta' }, config({ enabled: false, scheduleChangedAt: undefined }), ctx);
    expect(on).toMatchObject({ ok: true, config: { timeZone: 'Asia/Calcutta', scheduleChangedAt: ctx.now } });
    const recipientsOnly = validateChange({ recipientUserIds: ['u2'] }, config(), ctx);
    expect(recipientsOnly).toMatchObject({ ok: true, config: { scheduleChangedAt: '2026-12-01T00:00:00Z' } });
  });
  it('putting someone who stopped it back on the list clears their "stopped it themselves" mark', () => {
    const out = validateChange({ recipientUserIds: ['u1', 'u2'] }, config({ recipientUserIds: ['u1'], optedOutUserIds: ['u2'] }), ctx);
    expect(out.ok && out.config.optedOutUserIds).toBeUndefined();
    const kept = validateChange({ time: '10:00' }, config({ recipientUserIds: ['u1'], optedOutUserIds: ['u2'] }), ctx);
    expect(kept.ok && kept.config.optedOutUserIds).toEqual(['u2']);
  });
  it('a stored row of the wrong shape reads as invalid (off)', () => {
    expect(parseConfig('{"v":1,"enabled":true}')).toBeNull();
    expect(parseConfig('not json')).toBeNull();
    expect(parseConfig(JSON.stringify(config()))).toMatchObject({ enabled: true });
  });
  it('only a solo user, or an org owner or admin, may change it', () => {
    const org = { scope: ORG, org: { orgId: 'org1', ownerUserId: 'u1' }, members: new Map([['u1', { userId: 'u1' }], ['u2', { userId: 'u2', orgRole: 'member' }], ['u3', { userId: 'u3', orgRole: 'admin' }]]) };
    expect(canManage(org as any, 'u1')).toBe(true);
    expect(canManage(org as any, 'u3')).toBe(true);
    expect(canManage(org as any, 'u2')).toBe(false);
    expect(canManage(org as any, 'outsider')).toBe(false);
    expect(canManage({ scope: { kind: 'user', id: 'solo' }, members: new Map() } as any, 'solo')).toBe(true);
  });
  it('the view hides the member list from a plain member', async () => {
    const w = new World();
    const deps = w.deps();
    const member = await digestView('u2', deps);
    expect(member).toMatchObject({ enabled: true, canManage: false, youAreRecipient: true, recipientCount: 2 });
    expect(member).not.toHaveProperty('members');
    const owner = await digestView('u1', deps);
    expect(owner).toMatchObject({ canManage: true, recipientUserIds: ['u1', 'u2'] });
    expect(owner.nextRunAt).toBe('2026-12-22T09:00:00.000Z');
  });
});

describe('runReplyDigestTick', () => {
  it('works on at most ACCOUNT_CONCURRENCY accounts at once, and every account is handled', async () => {
    const scopes = Array.from({ length: 10 }, (_, i) => `org:o${i}`);
    jest.resetModules();
    jest.doMock('../services/settingsService', () => ({ settingsService: {
      getSetting: async () => null,
      getSettingConsistent: async (name: string) => (name === 'reply_digest_accounts' ? { settingMembers: { values: scopes } } : null),
    } }));
    const svc = require('../services/replyDigestService') as typeof import('../services/replyDigestService');
    const w = new World();
    let inFlight = 0;
    let peak = 0;
    const seen: string[] = [];
    const deps = { ...w.deps(), readConfig: async (scope: DigestScope) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--; seen.push(scope.id);
      return { config: null, exists: false };
    } };
    const counts = await svc.runReplyDigestTick(deps);
    expect(counts).toEqual({ off: 10 });
    expect(seen.sort()).toEqual(scopes.map((s) => s.split(':')[1]).sort());
    expect(peak).toBe(svc.ACCOUNT_CONCURRENCY);
    jest.dontMock('../services/settingsService');
  });

  it('a kill switch that cannot be read counts as off (fails safe); "off" is off; no row is on', async () => {
    expect(await digestsSwitchedOff({} as any, async () => { throw new Error('throttled'); })).toBe(true);
    expect(await digestsSwitchedOff({} as any, async () => ({ settingValue: ' OFF ' }))).toBe(true);
    expect(await digestsSwitchedOff({} as any, async () => null)).toBe(false);
    const w = new World();
    const readConfig = jest.fn();
    expect(await runReplyDigestTick({ ...w.deps(), readConfig }, async () => true)).toEqual({});
    expect(readConfig).not.toHaveBeenCalled();
  });

  it('re-derives the accounts list from the stored settings on its first tick, then once a day (no Settings visit needed)', async () => {
    jest.resetModules();
    jest.doMock('../services/settingsService', () => ({ settingsService: { getSetting: async () => null, getSettingConsistent: async () => null } }));
    const svc = require('../services/replyDigestService') as typeof import('../services/replyDigestService');
    const w = new World();
    const reconcile = jest.fn(async () => undefined);
    await svc.runReplyDigestTick({ ...w.deps(), reconcile }, async () => false);
    w.now += 5 * 60_000;
    await svc.runReplyDigestTick({ ...w.deps(), reconcile }, async () => false);
    expect(reconcile).toHaveBeenCalledTimes(1);
    w.now += RECONCILE_EVERY_MS;
    await svc.runReplyDigestTick({ ...w.deps(), reconcile }, async () => false);
    expect(reconcile).toHaveBeenCalledTimes(2);
    jest.dontMock('../services/settingsService');
  });

  it('a re-derive that failed is tried again on the next tick, not a day later', async () => {
    jest.resetModules();
    jest.doMock('../services/settingsService', () => ({ settingsService: { getSetting: async () => null, getSettingConsistent: async () => null } }));
    const svc = require('../services/replyDigestService') as typeof import('../services/replyDigestService');
    const w = new World();
    const reconcile = jest.fn().mockRejectedValueOnce(new Error('throttled')).mockResolvedValue(undefined);
    await svc.runReplyDigestTick({ ...w.deps(), reconcile }, async () => false);
    w.now += 5 * 60_000;
    await svc.runReplyDigestTick({ ...w.deps(), reconcile }, async () => false);
    w.now += 5 * 60_000;
    await svc.runReplyDigestTick({ ...w.deps(), reconcile }, async () => false);
    expect(reconcile).toHaveBeenCalledTimes(2); // failed, retried and worked, then not again the same day
    jest.dontMock('../services/settingsService');
  });

  it('the environment kill switch stops every digest without reading anything', async () => {
    expect(await digestsSwitchedOff({ REPLY_DIGEST_DISABLED: 'true' } as any)).toBe(true);
    expect(await digestsSwitchedOff({ REPLY_DIGEST_DISABLED: '1' } as any)).toBe(true);
    const w = new World();
    const readConfig = jest.fn();
    const before = process.env.REPLY_DIGEST_DISABLED;
    process.env.REPLY_DIGEST_DISABLED = '1';
    try {
      expect(await runReplyDigestTick({ ...w.deps(), readConfig })).toEqual({});
    } finally {
      if (before === undefined) delete process.env.REPLY_DIGEST_DISABLED; else process.env.REPLY_DIGEST_DISABLED = before;
    }
    expect(readConfig).not.toHaveBeenCalled();
    expect(ACCOUNT_CONCURRENCY).toBeGreaterThan(1);
  });
});
