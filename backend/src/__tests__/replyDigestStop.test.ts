/**
 * The reply digest's "stop sending me this digest" link: a token signed for one recipient of one account, a page that changes nothing when opened, and a
 * POST (the page's button, or a mail program's one-click unsubscribe) that takes exactly that person off that account's list.
 */
const rows = new Map<string, { settingName: string; settingValue: string }>();
const members = new Map<string, Set<string>>();
jest.mock('../services/settingsService', () => ({
  settingsService: {
    getSettingConsistent: async (name: string) => rows.get(name) ?? null,
    getSetting: async (name: string) => rows.get(name) ?? null,
    setSettingIfAbsent: async (name: string, value: string) => { if (rows.has(name)) return false; rows.set(name, { settingName: name, settingValue: value }); return true; },
    setSettingIfValueMatches: async (name: string, value: string, expected: string) => {
      if (rows.get(name)?.settingValue !== expected) throw Object.assign(new Error('conditional'), { code: 'ConditionalCheckFailedException' });
      rows.set(name, { settingName: name, settingValue: value });
    },
    claimSetMember: async (name: string, member: string) => { const s = members.get(name) ?? new Set(); s.add(member); members.set(name, s); return true; },
    releaseSetMember: async (name: string, member: string) => { members.get(name)?.delete(member); },
  },
}));
jest.mock('../services/db', () => ({ orgDb: {}, userDb: {}, crmDb: {} }));
jest.mock('../middleware/auth', () => ({ authenticateToken: (_req: any, res: any) => res.status(401).json({ error: 'auth' }) }));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import router from '../routes/replyDigest';
import { readStopToken, signStopToken, stopUrl } from '../services/replyDigestStopLink';
import { removeRecipient, settingNameFor, type ReplyDigestConfig } from '../services/replyDigestConfig';

const ORG = { kind: 'org' as const, id: 'org1' };
const config = (over: Partial<ReplyDigestConfig> = {}): ReplyDigestConfig => ({
  v: 1, enabled: true, weekdays: [1, 2, 3, 4, 5], time: '09:00', timeZone: 'UTC', recipientUserIds: ['u1', 'u2', 'u3'], skipWhenEmpty: false, ...over,
});
const store = (c: ReplyDigestConfig) => rows.set(settingNameFor(ORG), { settingName: settingNameFor(ORG), settingValue: JSON.stringify(c) });
const stored = (): ReplyDigestConfig => JSON.parse(rows.get(settingNameFor(ORG))!.settingValue);
const app = () => {
  const a = express();
  a.use(express.urlencoded({ extended: false }));
  a.use(express.json());
  a.use('/api/reply-digest', router);
  return a;
};

beforeEach(() => { rows.clear(); members.clear(); });

describe('the stop token', () => {
  it('reads back the account and person it was signed for', () => {
    expect(readStopToken(signStopToken(ORG, 'u2'))).toEqual({ scope: ORG, userId: 'u2' });
    expect(stopUrl(ORG, 'u2', 'https://api.example/')).toMatch(/^https:\/\/api\.example\/api\/reply-digest\/stop\?token=[\w.-]+$/);
  });
  it('refuses a tampered token, one signed with the login secret, another purpose, and junk', () => {
    const good = signStopToken(ORG, 'u2');
    const [h, , sig] = good.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ purpose: 'reply-digest-stop', scope: 'org:org1', userId: 'u1' })).toString('base64url');
    expect(readStopToken(`${h}.${forgedBody}.${sig}`)).toBeNull();
    expect(readStopToken(jwt.sign({ purpose: 'reply-digest-stop', scope: 'org:org1', userId: 'u2' }, process.env.JWT_SECRET!))).toBeNull();
    expect(readStopToken(jwt.sign({ purpose: 'confirm-subscribe', scope: 'org:org1', userId: 'u2' }, process.env.JWT_SECRET!))).toBeNull();
    for (const junk of ['', 'abc', null, 42, 'x'.repeat(3000)]) expect(readStopToken(junk)).toBeNull();
  });
});

describe('removeRecipient', () => {
  it('takes only that person off, records that they stopped it, keeps everything else; a second time changes nothing', async () => {
    store(config());
    expect(await removeRecipient(ORG, 'u2', '2026-12-22T10:00:00Z')).toBe('removed');
    expect(stored()).toMatchObject({ enabled: true, recipientUserIds: ['u1', 'u3'], optedOutUserIds: ['u2'], time: '09:00', updatedBy: 'recipient:u2' });
    expect(await removeRecipient(ORG, 'u2', '2026-12-22T10:01:00Z')).toBe('not_on_list');
    expect(await removeRecipient({ kind: 'org', id: 'nope' }, 'u2', 'x')).toBe('not_on_list');
  });
});

describe('the stop routes (public)', () => {
  it('GET shows a page with a button and changes nothing (mail scanners open every link)', async () => {
    store(config());
    const token = signStopToken(ORG, 'u2');
    const res = await request(app()).get(`/api/reply-digest/stop?token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.headers['referrer-policy']).toBe('same-origin');
    expect(res.headers['content-security-policy']).toContain("form-action 'self'");
    expect(res.text).toContain('Stop sending me this digest');
    expect(res.text).toContain('action="/api/reply-digest/stop"');
    expect(stored().recipientUserIds).toEqual(['u1', 'u2', 'u3']);
  });

  it('POST from the page (token in the form) removes that person', async () => {
    store(config());
    const res = await request(app()).post('/api/reply-digest/stop').type('form').send({ token: signStopToken(ORG, 'u3') });
    expect(res.status).toBe(200);
    expect(res.text).toContain('You will no longer get this digest');
    expect(stored().recipientUserIds).toEqual(['u1', 'u2']);
  });

  it('a mail program\'s one-click unsubscribe (RFC 8058: token in the URL, List-Unsubscribe=One-Click body) removes that person', async () => {
    store(config());
    const res = await request(app()).post(`/api/reply-digest/stop?token=${encodeURIComponent(signStopToken(ORG, 'u1'))}`).type('form').send('List-Unsubscribe=One-Click');
    expect(res.status).toBe(200);
    expect(stored().recipientUserIds).toEqual(['u2', 'u3']);
  });

  it('an invalid token gets a plain page and changes nothing; the other routes still need a login', async () => {
    store(config());
    expect((await request(app()).get('/api/reply-digest/stop?token=bad')).status).toBe(400);
    expect((await request(app()).post('/api/reply-digest/stop').type('form').send({ token: 'bad' })).status).toBe(400);
    expect(stored().recipientUserIds).toEqual(['u1', 'u2', 'u3']);
    expect((await request(app()).get('/api/reply-digest')).status).toBe(401);
    expect((await request(app()).post('/api/reply-digest/test')).status).toBe(401);
  });
});
