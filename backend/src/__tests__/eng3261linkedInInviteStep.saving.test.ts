/**
 * ENG-3261: what may be saved as a connection-request step, on every way in (create, update, the MCP tool Emma and agents use), the default for a LinkedIn
 * reply, and the activation approvals. The routes and the sequence store run for real; only the table, the accounts and the self-call are fakes.
 */
const table: Record<string, any> = {};
const mockUpdate = jest.fn();
jest.mock('aws-sdk', () => {
  const done = (v: any) => ({ promise: async () => v });
  const client = () => ({
    put: (p: any) => {
      const key = p.Item.sequenceId ?? p.Item.enrollmentId;
      if (p.Item.enrollmentId && table[key]) return { promise: () => Promise.reject(Object.assign(new Error('held'), { code: 'ConditionalCheckFailedException' })) };
      table[key] = p.Item;
      return done({});
    },
    get: (p: any) => done({ Item: table[p.Key.sequenceId ?? p.Key.enrollmentId] }),
    update: (p: any) => {
      mockUpdate(p);
      const row = table[p.Key.sequenceId];
      for (const [name, field] of Object.entries(p.ExpressionAttributeNames ?? {})) {
        const value = p.ExpressionAttributeValues?.[(name as string).replace('#f', ':v')];
        if (row && value !== undefined) row[field as string] = value;
      }
      return done({ Attributes: row });
    },
    delete: (p: any) => { delete table[p.Key.enrollmentId]; return done({}); },
  });
  const known: any = { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
  const sdk = new Proxy(known, { get: (t, k) => t[k] ?? class {}, has: () => true });
  return { __esModule: true, ...known, default: sdk };
});
jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-1', email: 't@acme.io' }; next(); } }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(async () => null), setSetting: jest.fn() } }));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({ resolveLinkedInAccountForWrite: jest.fn(async () => ({ ownerUserId: 'user-1' })) }));
jest.mock('../services/linkedInOutreachService', () => ({ linkedInOutreachService: { resolveAccountId: jest.fn(), getInviteCharLimitForAccount: jest.fn() } }));
jest.mock('../services/db', () => ({ crmDb: {}, userDb: {} }));
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn(), generateSelfCallToken: jest.fn(), clearUserCache: jest.fn() }));
jest.mock('../services/chatbotService', () => ({ chatbotDb: { getChatSession: jest.fn(), getMessagesFromMessagesTable: jest.fn() } }));
jest.mock('../services/skillService', () => ({ skillService: { getPublishedSkills: jest.fn(async () => []) } }));
jest.mock('../services/subscriptionService', () => ({ getAllowedSkills: jest.fn(async () => ['*']) }));
jest.mock('../services/agentModeService', () => ({ agentModeService: { getUnassociatedToolNames: jest.fn(() => []) } }));

import request from 'supertest';
import express from 'express';
import sequenceRoutes from '../routes/sequences';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { computeSequencePreviewToken, buildActivationQuestion } from '../services/crmSequenceActivationGate';
import { computeExternalVersionHash } from '../services/externalActivationPreview';
import { mcpToolRegistry } from '../mcp/server/registry';
import { mcpFetch } from '../mcp/server/httpClient';
import '../mcp/server/apiTools';

const li = linkedInOutreachService as any;
const app = express();
app.use(express.json());
app.use('/', sequenceRoutes);

const email = { name: 'E', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>Hi</p>' };
const dm = { name: 'DM', delayDays: 0, channel: 'linkedin', messageText: 'Hello' };
const invite = { name: 'I', delayDays: 2, channel: 'linkedin', linkedInAction: 'invite', messageText: 'Hi {{firstName}}' };
const create = (steps: any[], over = {}) => request(app).post('/').send({ name: 'S', steps, ...over });
const update = (id: string, body: any) => request(app).put(`/${id}`).send(body);

beforeEach(() => {
  for (const k of Object.keys(table)) delete table[k];
  mockUpdate.mockClear();
  li.resolveAccountId.mockResolvedValue('own-1');
  li.getInviteCharLimitForAccount.mockResolvedValue(200);
});

describe('what may be saved', () => {
  it.each([
    ['with a note', invite],
    ['without a note', { ...invite, messageText: undefined }],
    ['with the setting for a refused note', { ...invite, onNoteRefused: 'send_without_note' }],
    ['a message that says so', { ...dm, linkedInAction: 'message' }],
    ['a note of exactly the limit, merge fields not counted', { ...invite, messageText: `{{firstName}}${'a'.repeat(200)}` }],
  ])('%s: saved as sent, on create and on update', async (_n, step) => {
    const res = await create([email, step]);
    expect(res.status).toBe(201);
    const saved = JSON.parse(JSON.stringify(step));
    expect(res.body.sequence.steps[1]).toMatchObject(saved);
    const again = await update(res.body.sequence.sequenceId, { steps: [step] });
    expect(again.status).toBe(200);
    expect(again.body.sequence.steps[0]).toMatchObject(saved);
  });

  it.each([
    ['an unknown action', { ...invite, linkedInAction: 'follow' }],
    ['another spelling', { ...invite, linkedInAction: 'Invite' }],
    ['a null action', { ...invite, linkedInAction: null }],
    ['an object as the action', { ...invite, linkedInAction: { $eq: 'invite' } }],
    ['a request on an email step', { ...email, linkedInAction: 'invite' }],
    ['an unknown setting for a refused note', { ...invite, onNoteRefused: 'drop' }],
    ['that setting on a message', { ...dm, onNoteRefused: 'skip' }],
    ['a note that is not text', { ...invite, messageText: ['hi'] }],
    ['a note over the account\'s limit', { ...invite, messageText: 'a'.repeat(201) }],
    ['a huge note', { ...invite, messageText: '{{firstName}}'.repeat(5_000) }],
    ['a huge run of braces', { ...invite, messageText: '{'.repeat(60_000) }],
  ])('%s: 400 with a sentence, nothing written, on create and on update', async (_n, step) => {
    const res = await create([email, step]);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^Step 2: .+\.$/);
    expect(Object.keys(table)).toHaveLength(0);
    const id = (await create([email])).body.sequence.sequenceId;
    expect((await update(id, { steps: [email, step] })).status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('the limit is the account\'s own: 300 with Premium, and LinkedIn\'s maximum while no account is connected', async () => {
    const long = { ...invite, messageText: 'a'.repeat(300) };
    li.getInviteCharLimitForAccount.mockResolvedValue(300);
    expect((await create([long])).status).toBe(201);
    li.resolveAccountId.mockResolvedValue(null);
    expect((await create([long])).status).toBe(201);
    expect((await create([{ ...invite, messageText: 'a'.repeat(301) }])).status).toBe(400);
    expect(li.resolveAccountId).toHaveBeenCalledWith('user-1', { ownOnly: true });
  });

  it('a merge field the note cannot fill is refused when the sequence goes live', async () => {
    const res = await create([{ ...invite, messageText: 'Hi {{companyName}}' }], { status: 'active' });
    expect(res.status).toBe(422);
    expect(res.body.unsupported).toEqual(['{{companyName}}']);
  });

  it('steps without the new fields are never judged', async () => {
    expect((await create([email, { ...dm, messageText: 'a'.repeat(5000) }, null as any])).status).not.toBe(400);
  });
});

describe('a LinkedIn reply stops the sequence unless the caller says otherwise', () => {
  const exits = (id: string) => table[id].exitConditions.onLinkedInReply;
  it.each([
    ['email only', [email], undefined, undefined],
    ['with a message step', [email, dm], undefined, true],
    ['with a request step', [email, invite], undefined, true],
    ['said false', [email, invite], { onLinkedInReply: false }, false],
    ['other conditions given', [invite], { onEmailEngagement: ['replied'] }, true],
  ])('create, %s', async (_n, steps, exitConditions, expected) => {
    const res = await create(steps as any[], exitConditions ? { exitConditions } : {});
    expect(exits(res.body.sequence.sequenceId)).toBe(expected);
  });

  const stored = (over = {}) => { table.old = { sequenceId: 'old', userId: 'user-1', name: 'S', status: 'paused', exitConditions: { onUnsubscribe: true }, steps: [email], ...over }; };
  it.each([
    ['adding the first LinkedIn step turns it on', {}, { steps: [email, dm] }, true],
    ['adding the first request to a sequence with messages turns it on', { steps: [dm] }, { steps: [dm, invite] }, true],
    ['saving a sequence that had messages already changes nothing', { steps: [dm] }, { steps: [dm, email] }, undefined],
    ['renaming changes nothing', { steps: [dm] }, { name: 'New' }, undefined],
    ['a stored false is kept', { exitConditions: { onUnsubscribe: true, onLinkedInReply: false } }, { steps: [invite] }, false],
    ['false in the same save is kept', {}, { steps: [invite], exitConditions: { onLinkedInReply: false } }, false],
  ])('update: %s', async (_n, before, body, expected) => {
    stored(before);
    expect((await update('old', body)).status).toBe(200);
    expect(exits('old')).toBe(expected);
  });
});

describe('the activation approvals cover what the step does', () => {
  const seq = (step: any) => ({ sequenceId: 's', name: 'S', steps: [email, step], autoEnrollListIds: ['l'], exitConditions: { onUnsubscribe: true } });
  it.each([['preview token', computeSequencePreviewToken], ['external version', computeExternalVersionHash]])('%s changes when a message becomes a request, or the note setting changes', (_n, hash) => {
    const values = [dm, invite, { ...dm, linkedInAction: 'invite' }, { ...dm, linkedInAction: 'invite', onNoteRefused: 'send_without_note' }].map((s) => (hash as any)(seq(s)));
    expect(new Set(values).size).toBe(4);
  });

  it('the question names connection requests only when there are any', () => {
    expect(buildActivationQuestion(seq(dm), 't', 'l').question).toMatch(/\. Real emails will be sent\.$/);
    expect(buildActivationQuestion(seq(invite), 't', 'l').question).toMatch(/\. Real emails and LinkedIn connection requests will be sent\.$/);
  });
});

describe('the MCP tool', () => {
  const run = async (steps: any[]) => {
    (mcpFetch as jest.Mock).mockImplementation(async (o: any) => ({ sequence: { sequenceId: 'n', ...o.body } }));
    const r: any = await mcpToolRegistry.execute('manage_crm_sequence', { action: 'create', name: 'S', steps }, { userId: 'user-1', agentUserId: 'user-1', sessionId: 'x' } as any);
    return Array.isArray(r?.content) ? JSON.parse(r.content[0].text) : r;
  };
  beforeEach(() => (mcpFetch as jest.Mock).mockReset());

  it('passes the request and its setting on to the route, which judges them', async () => {
    await run([{ channel: 'linkedin', linkedin_action: 'invite', on_note_refused: 'send_without_note', delay_days: 2 }]);
    const body = (mcpFetch as jest.Mock).mock.calls.find(([o]) => o.method === 'POST')[0].body;
    expect(body.steps[0]).toMatchObject({ channel: 'linkedin', linkedInAction: 'invite', onNoteRefused: 'send_without_note', delayDays: 2 });
  });

  it('a message still needs its text', async () => {
    expect(await run([{ channel: 'linkedin' }])).toMatchObject({ success: false });
    expect(mcpFetch).not.toHaveBeenCalled();
  });
});

describe('the request claim in the enrollments table', () => {
  const claim = { claimedEnrollmentId: 'e1', claimedStep: 2, accountId: 'own-1', providerId: 'p', senderMemberId: 'm' };
  it('the first one holds, the next one is told who holds it, and a refused request frees it', async () => {
    expect(await dripSequenceDb.claimLinkedInInvite('user-1', 'https://x/in/a/', claim)).toBeNull();
    expect(await dripSequenceDb.claimLinkedInInvite('user-1', 'https://x/in/a/', { ...claim, claimedEnrollmentId: 'e2' })).toMatchObject(claim);
    expect(await dripSequenceDb.claimLinkedInInvite('user-2', 'https://x/in/a/', claim)).toBeNull();
    await dripSequenceDb.releaseLinkedInInviteClaim('user-1', 'https://x/in/a/', 'e1');
    expect(await dripSequenceDb.getLinkedInInviteClaim('user-1', 'https://x/in/a/')).toBeNull();
  });

  it('has none of the attributes the table\'s queries look for', async () => {
    await dripSequenceDb.claimLinkedInInvite('user-1', 'u', claim);
    const row = Object.values(table)[0];
    for (const k of ['sequenceId', 'leadEmail', 'status', 'nextSendAt', 'userId']) expect(row).not.toHaveProperty(k);
  });

  it('the start of a wait is kept over retries and cleared when the step is done', async () => {
    await dripSequenceDb.waitForLinkedIn('e1', '2026-12-21T00:00:00Z', '2026-12-20T00:00:00Z');
    expect(mockUpdate.mock.calls[0][0].UpdateExpression).toBe('SET nextSendAt = :next, linkedInWaitSince = :since REMOVE claimedAt, mailDeferredSince, mailDeferredAt');
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-21T00:00:00Z', 'linkedin', false);
    expect(mockUpdate.mock.calls[1][0].UpdateExpression).toMatch(/REMOVE .*linkedInWaitSince/);
  });
});
