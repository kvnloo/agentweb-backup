/**
 * ENG-3261: what may be saved as a connection-request step, on every way in (create, update, the MCP tool Emma and agents use), the default for a LinkedIn
 * reply, and the activation approvals. The routes and the sequence store run for real; only the table, the accounts and the self-call are fakes.
 */
const table: Record<string, any> = {};
const mockUpdate = jest.fn();
const mockQuery = jest.fn();
const mockGet = jest.fn();
jest.mock('aws-sdk', () => {
  const done = (v: any) => ({ promise: async () => v });
  const client = () => ({
    put: (p: any) => {
      const key = p.Item.sequenceId ?? p.Item.enrollmentId;
      if (p.Item.enrollmentId && table[key]) return { promise: () => Promise.reject(Object.assign(new Error('held'), { code: 'ConditionalCheckFailedException' })) };
      table[key] = p.Item;
      return done({});
    },
    get: (p: any) => { mockGet(p); return done({ Item: table[p.Key.sequenceId ?? p.Key.enrollmentId] }); },
    query: (p: any) => ({ promise: async () => mockQuery(p) }),
    update: (p: any) => {
      mockUpdate(p);
      const row = table[p.Key.sequenceId];
      for (const [name, field] of Object.entries(p.ExpressionAttributeNames ?? {})) {
        const value = p.ExpressionAttributeValues?.[(name as string).replace('#f', ':v')];
        if (row && value !== undefined) row[field as string] = value;
      }
      return done({ Attributes: row });
    },
    delete: (p: any) => {
      const row = table[p.Key.enrollmentId];
      if (p.ConditionExpression && (!row || row.token !== p.ExpressionAttributeValues[':t'])) return { promise: () => Promise.reject(Object.assign(new Error('not ours'), { code: 'ConditionalCheckFailedException' })) };
      delete table[p.Key.enrollmentId];
      return done({});
    },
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
import { dripSequenceDb, linkedInInviteClaimKey } from '../services/dripSequenceDb';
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

  it('a LinkedIn message longer than LinkedIn takes, in a sequence with a request: refused with a sentence; merge fields not counted; at the limit saved', async () => {
    const res = await create([invite, { ...dm, messageText: `{{firstName}} ${'a'.repeat(8001)}` }]);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Step 2: the LinkedIn message is too long. It has 8001 characters, not counting merge fields, and LinkedIn takes at most 8000. Please shorten it.');
    expect((await create([invite, { ...dm, messageText: `{{firstName}}${'a'.repeat(8000)}` }])).status).toBe(201);
    // A sequence without a request is saved as before (nothing changes for it).
    expect((await create([email, { ...dm, messageText: 'a'.repeat(9000) }])).status).toBe(201);
  });

  it('steps without the new fields are never judged', async () => {
    expect((await create([email, { ...dm, messageText: 'a'.repeat(5000) }, null as any])).status).not.toBe(400);
  });

  it.each([
    ['an email step that still carries a request', { ...email, linkedInAction: 'invite' }, 'Step 2: only a LinkedIn step can send a LinkedIn message or a connection request. Make it a LinkedIn step again, or set it up anew as an email.'],
    ['an action nobody knows', { ...invite, linkedInAction: 'follow' }, 'Step 2: the LinkedIn action is not known. Choose a LinkedIn message or a connection request.'],
    ['a message that still carries the refused-note choice', { ...dm, onNoteRefused: 'skip' }, 'Step 2: only a connection request has a choice for a refused note. Make it a connection request again, or set the step up anew.'],
    ['a refused-note choice nobody knows', { ...invite, onNoteRefused: 'drop' }, 'Step 2: the choice for a refused note is not known. Choose to skip the request or to send it without the note.'],
  ])('%s: the sentence a person in the portal can act on', async (_n, step, sentence) => {
    expect((await create([email, step])).body.error).toBe(sentence);
  });
});

describe('a LinkedIn choice sent as null or blank is not set: the default, never a 400, never stored', () => {
  const unset = [null, '', '   '];
  const kept = (step: any) => { expect('linkedInAction' in step).toBe(false); expect('onNoteRefused' in step).toBe(false); };
  it.each(unset)('an email step with both choices %p: saved as an email, on create and on update', async (v) => {
    const step = { ...email, linkedInAction: v, onNoteRefused: v };
    const res = await create([step]);
    expect(res.status).toBe(201);
    const id = res.body.sequence.sequenceId;
    kept(table[id].steps[0]);
    expect((await update(id, { steps: [step, step] })).status).toBe(200);
    table[id].steps.forEach(kept);
  });
  it.each(unset)('a LinkedIn step with the action %p: a message', async (v) => {
    const res = await create([email, { ...dm, linkedInAction: v }]);
    expect(res.status).toBe(201);
    kept(table[res.body.sequence.sequenceId].steps[1]);
    expect(table[res.body.sequence.sequenceId].exitConditions.onLinkedInReply).toBeUndefined();
  });
  it.each(unset)('a connection request with the refused-note choice %p: a request with the default', async (v) => {
    const res = await create([email, { ...invite, onNoteRefused: v }]);
    expect(res.status).toBe(201);
    const step = table[res.body.sequence.sequenceId].steps[1];
    expect(step.linkedInAction).toBe('invite');
    expect('onNoteRefused' in step).toBe(false);
  });
  it.each(unset)('stopping at a LinkedIn reply sent as %p: the default on create, and a stored choice is kept on update', async (v) => {
    const res = await create([email, invite], { exitConditions: { onLinkedInReply: v } });
    expect(res.status).toBe(201);
    const id = res.body.sequence.sequenceId;
    expect(table[id].exitConditions.onLinkedInReply).toBe(true);
    table[id].exitConditions.onLinkedInReply = false;
    expect((await update(id, { steps: [email, invite], exitConditions: { onLinkedInReply: v } })).status).toBe(200);
    expect(table[id].exitConditions.onLinkedInReply).toBe(false);
  });
  it('a real unknown value is still refused', async () => {
    expect((await create([{ ...email, linkedInAction: 'follow' }])).status).toBe(400);
    expect((await create([{ ...invite, onNoteRefused: 'maybe' }])).status).toBe(400);
  });
  it('through the MCP tool: nulls and blanks for unused options are left out, and the route saves the sequence (201)', async () => {
    (mcpFetch as jest.Mock).mockReset().mockImplementation(async (o: any) => {
      const r = await request(app).post('/').send(o.body);
      if (r.status >= 400) throw new Error(`API error (${r.status}): ${r.body.error}`);
      return r.body;
    });
    const out: any = await mcpToolRegistry.execute('manage_crm_sequence', {
      action: 'create', name: 'S', exit_conditions: null, steps: [
        { channel: 'email', subject: 'Hi', body_html: '<p>Hi</p>', linkedin_action: null, on_note_refused: null, message_text: null, sender_id: '' },
        { channel: 'linkedin', linkedin_action: 'invite', on_note_refused: null, message_text: '', delay_days: 2 },
        { channel: 'linkedin', linkedin_action: '', on_note_refused: '', message_text: 'Hello', delay_days: 1 },
      ],
    }, { userId: 'user-1', agentUserId: 'user-1', sessionId: 'x' } as any);
    const result = Array.isArray(out?.content) ? JSON.parse(out.content[0].text) : out;
    expect(result.success).not.toBe(false);
    const [saved] = Object.values(table) as any[];
    expect(saved.steps.map((s: any) => [s.channel, s.linkedInAction, s.onNoteRefused, s.messageText])).toEqual([['email', undefined, undefined, undefined], ['linkedin', 'invite', undefined, undefined], ['linkedin', undefined, undefined, 'Hello']]);
    expect(saved.steps.some((s: any) => Object.values(s).some((v) => v === null || v === ''))).toBe(false);
    expect(saved.exitConditions.onLinkedInReply).toBe(true);
  });
});

describe('a LinkedIn reply stops the sequence unless the caller says otherwise', () => {
  const exits = (id: string) => table[id].exitConditions.onLinkedInReply;
  it.each([
    ['email only', [email], undefined, undefined],
    ['with a message step (sequences with messages only are not touched)', [email, dm], undefined, undefined],
    ['with a request step', [email, invite], undefined, true],
    ['said false', [email, invite], { onLinkedInReply: false }, false],
    ['other conditions given', [invite], { onEmailEngagement: ['replied'] }, true],
  ])('create, %s', async (_n, steps, exitConditions, expected) => {
    const res = await create(steps as any[], exitConditions ? { exitConditions } : {});
    expect(exits(res.body.sequence.sequenceId)).toBe(expected);
  });

  const stored = (over = {}) => { table.old = { sequenceId: 'old', userId: 'user-1', name: 'S', status: 'paused', exitConditions: { onUnsubscribe: true }, steps: [email], ...over }; };
  it.each([
    ['adding a message step changes nothing', {}, { steps: [email, dm] }, undefined],
    ['adding the first request turns it on', {}, { steps: [email, invite] }, true],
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

  it('an explicit false (the person unticked the box) is stored and stays, through every later save', async () => {
    const id = (await create([email, invite], { exitConditions: { onLinkedInReply: false } })).body.sequence.sequenceId;
    expect(exits(id)).toBe(false);
    for (const body of [{ steps: [email, invite, invite] }, { steps: [invite] }, { name: 'New' }, { exitConditions: { onEmailEngagement: ['replied'] } }]) {
      expect((await update(id, body)).status).toBe(200);
      expect(exits(id)).toBe(false);
    }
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

  it('it says so when more people wait than the account can invite in 3 days', async () => {
    const { inviteBacklogWarning } = await import('../services/dripLinkedInInvite');
    const gate = await import('../services/agentMode/linkedInDailyVolumeGate');
    (gate.resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue({ ownerUserId: 'user-1', configuredDailyInviteCap: 10, connectedAt: null });
    process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30';
    try {
      const waiting = (n: number) => jest.spyOn(dripSequenceDb, 'countActiveEnrollmentsUpToStep').mockResolvedValue(n);
      const sequence = { sequenceId: 's', userId: 'user-1', steps: [email, invite] } as any;
      waiting(30);
      expect(await inviteBacklogWarning(sequence)).toBeNull();
      expect(dripSequenceDb.countActiveEnrollmentsUpToStep).toHaveBeenCalledWith('s', 1); // only people the request (the second step) is still ahead of
      waiting(120);
      const warning = await inviteBacklogWarning(sequence);
      expect(warning).toBe('Your LinkedIn account sends at most 10 connection requests a day, and a request waits at most 3 days, so about 90 of the 120 contacts will not get one: that step is passed over for them and the sequence goes on.');
      expect(buildActivationQuestion(seq(invite), 't', 'l', warning).question).toMatch(/will be sent\. Your LinkedIn account sends at most 10 .* goes on\.$/);
      expect(await inviteBacklogWarning({ ...sequence, steps: [email, dm] })).toBeNull();
    } finally {
      delete process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX;
    }
  });
});

describe('final review: the store', () => {
  beforeEach(() => jest.restoreAllMocks());

  it('the people a request is still ahead of are counted over every page', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ Count: 700, LastEvaluatedKey: { k: 1 } }).mockResolvedValueOnce({ Count: 450, LastEvaluatedKey: { k: 2 } }).mockResolvedValueOnce({ Count: 3 });
    expect(await dripSequenceDb.countActiveEnrollmentsUpToStep('s', 1)).toBe(1153);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[1][0]).toMatchObject({ ExclusiveStartKey: { k: 1 }, ExpressionAttributeValues: { ':sid': 's', ':active': 'active', ':step': 1 }, Select: 'COUNT' });
  });

  it('who wrote to the lead: a member id that could not be looked up leaves the stored one; the watch counts from now', async () => {
    mockUpdate.mockClear();
    await dripSequenceDb.setEnrollmentLinkedInSender('e1', { accountId: 'own-1', providerId: 'prov-ada', senderMemberId: null });
    const call = mockUpdate.mock.calls[0][0];
    expect(call.UpdateExpression).not.toMatch(/linkedInSenderMemberId|REMOVE/);
    expect(call.UpdateExpression).toContain('linkedInWatchFrom = :linkedInWatchFrom');
    await dripSequenceDb.setEnrollmentLinkedInSender('e1', { accountId: 'own-1', senderMemberId: 'ACoAAme' });
    expect(mockUpdate.mock.calls[1][0].ExpressionAttributeValues).toMatchObject({ ':linkedInSenderMemberId': 'ACoAAme', ':linkedInAccountId': 'own-1' });
  });

  it('a member id that could not be looked up, with another account than the stored one: the stored member id is removed', async () => {
    mockUpdate.mockClear();
    mockUpdate.mockImplementationOnce((p: any) => { if (p.ConditionExpression) throw Object.assign(new Error('another account'), { code: 'ConditionalCheckFailedException' }); });
    await dripSequenceDb.setEnrollmentLinkedInSender('e1', { accountId: 'own-2', senderMemberId: null });
    expect(mockUpdate.mock.calls[0][0].ConditionExpression).toBe('linkedInAccountId = :linkedInAccountId');
    expect(mockUpdate.mock.calls[1][0].UpdateExpression).toMatch(/ REMOVE linkedInSenderMemberId$/);
  });

  it('a claim read back as void is never taken for a request: the write is tried once more, then it fails', async () => {
    const key = linkedInInviteClaimKey.byProfile('user-1', 'https://www.linkedin.com/in/ada/');
    table[key] = { enrollmentId: key, claimedEnrollmentId: 'e9', claimedStep: 0, accountId: 'own-1', providerId: 'p', senderMemberId: 'm', token: 'old', voided: true };
    await expect(dripSequenceDb.claimLinkedInInvite(key, { claimedEnrollmentId: 'e1', claimedStep: 0, accountId: 'own-1', providerId: 'p', senderMemberId: 'm', token: 'new' }))
      .rejects.toThrow('the connection request claim changed while it was read');
  });

  it('a claim is taken only while the row is still at the caller\'s step and still due (a copy read before another server sent it is not acted on)', async () => {
    table.c1 = { enrollmentId: 'c1', currentStep: 2, nextSendAt: '2026-12-20T10:00:00.000Z' };
    mockUpdate.mockClear();
    await dripSequenceDb.claimEnrollment('c1', 'server-b', undefined, 1);
    const call = mockUpdate.mock.calls.at(-1)[0];
    expect(call.ConditionExpression).toBe('(attribute_not_exists(claimedAt) OR claimedAt <= :staleThreshold) AND currentStep = :atStep AND nextSendAt <= :now');
    expect(call.ExpressionAttributeValues[':atStep']).toBe(1);
    await dripSequenceDb.claimEnrollment('c1', 'server-b');
    expect(mockUpdate.mock.calls.at(-1)[0].ConditionExpression).toBe('attribute_not_exists(claimedAt) OR claimedAt <= :staleThreshold');
  });

  describe('the time a sequence did not run', () => {
    let clock: number;
    const set = (status: string) => dripSequenceDb.updateSequence('p', 'user-1', { status } as any);
    const last = () => mockUpdate.mock.calls.at(-1)[0];
    beforeEach(() => {
      table.p = { sequenceId: 'p', userId: 'user-1', name: 'S', status: 'active', exitConditions: { onUnsubscribe: true }, steps: [invite] };
      clock = Date.parse('2026-12-20T10:00:00Z');
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
      mockUpdate.mockClear();
    });
    afterEach(() => jest.restoreAllMocks());

    it('the status the bookkeeping is decided on is read consistently', async () => {
      mockGet.mockClear();
      await set('paused');
      expect(mockGet.mock.calls.find(([p]) => p.Key.sequenceId === 'p')?.[0]).toMatchObject({ ConsistentRead: true });
    });

    it('is added up, for every pause', async () => {
      await set('paused');
      expect(last().UpdateExpression).toContain('#pausedAt = if_not_exists(#pausedAt, :pausedAtNow)');
      expect(last().ExpressionAttributeValues[':pausedAtNow']).toBe(new Date(clock).toISOString());
      table.p.pausedAt = new Date(clock).toISOString(); // what the write does in the table
      clock += 2 * 3600 * 1000;
      await set('active');
      expect(table.p.pausedMs).toBe(2 * 3600 * 1000);
      expect(last().UpdateExpression).toMatch(/REMOVE/); // pausedAt goes
      expect(last().ConditionExpression).toContain('#gPrevStatus = :gPrevStatus AND #gPausedAt = :gPausedAt');
      delete table.p.pausedAt;
      await set('active'); // saved again, still running: nothing added
      expect(table.p.pausedMs).toBe(2 * 3600 * 1000);
      await set('draft');
      table.p.pausedAt = new Date(clock).toISOString();
      clock += 30 * 60 * 1000;
      await set('active');
      expect(table.p.pausedMs).toBe(2.5 * 3600 * 1000);
    });

    it('saved as paused again while it is paused: when it stopped is kept, or set if a resume cleared it a moment ago', async () => {
      table.p.status = 'paused';
      await set('paused');
      expect(last().UpdateExpression).toContain('#pausedAt = if_not_exists(#pausedAt, :pausedAtNow)');
    });

    it('a resume whose status or stop changed under it is decided again on what is there now, once', async () => {
      table.p = { ...table.p, status: 'paused', pausedAt: new Date(clock - 3600 * 1000).toISOString() };
      mockUpdate.mockImplementationOnce(() => {
        Object.assign(table.p, { status: 'active', pausedMs: 3600 * 1000 }); // another save resumed it first
        delete table.p.pausedAt;
        throw Object.assign(new Error('changed'), { code: 'ConditionalCheckFailedException' });
      });
      await set('active');
      expect(mockUpdate).toHaveBeenCalledTimes(2);
      expect(table.p.pausedMs).toBe(3600 * 1000); // the stop counted once
      expect(last().ConditionExpression).not.toContain('gPrevStatus');
    });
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
  const claim = { claimedEnrollmentId: 'e1', claimedStep: 2, accountId: 'own-1', providerId: 'p', senderMemberId: 'm', token: 't1' };
  const key = linkedInInviteClaimKey.byProfile('user-1', 'https://x/in/a/');
  it('the first one holds, the next one is told who holds it, ours is ours even when the answer was lost, and only our token frees it', async () => {
    expect(await dripSequenceDb.claimLinkedInInvite(key, claim)).toBeNull();
    expect(await dripSequenceDb.claimLinkedInInvite(key, { ...claim, claimedEnrollmentId: 'e2', token: 't2' })).toMatchObject(claim);
    expect(await dripSequenceDb.claimLinkedInInvite(key, claim)).toBeNull(); // our write went through before
    expect(await dripSequenceDb.claimLinkedInInvite(linkedInInviteClaimKey.byProfile('user-2', 'https://x/in/a/'), claim)).toBeNull();
    await dripSequenceDb.releaseLinkedInInviteClaim(key, 't2');
    expect(await dripSequenceDb.getLinkedInInviteClaim(key)).toMatchObject(claim);
    await dripSequenceDb.releaseLinkedInInviteClaim(key, 't1');
    expect(await dripSequenceDb.getLinkedInInviteClaim(key)).toBeNull();
  });

  it('keys are hashes: no address in the table, the same person under another spelling is the same key, the member claim is not per owner', () => {
    expect(key).toMatch(/^claim#invite#user-1#[0-9a-f]{64}$/);
    expect(key).not.toContain('x/in/a');
    expect(linkedInInviteClaimKey.byProfile('user-1', ' HTTPS://X/in/A/ ')).toBe(key);
    expect(linkedInInviteClaimKey.byMember('m', 'p')).toMatch(/^claim#invite-member#[0-9a-f]{64}$/);
    expect(linkedInInviteClaimKey.byMember('m', 'p')).not.toBe(linkedInInviteClaimKey.byMember('m', 'q'));
  });

  it('has none of the attributes the table\'s queries look for', async () => {
    await dripSequenceDb.claimLinkedInInvite(key, claim);
    const row = Object.values(table)[0];
    for (const k of ['sequenceId', 'leadEmail', 'status', 'nextSendAt', 'userId']) expect(row).not.toHaveProperty(k);
  });

  it('the start of a wait is kept over retries and cleared when the step is done', async () => {
    await dripSequenceDb.waitForLinkedIn('e1', '2026-12-21T00:00:00Z', '2026-12-20T00:00:00Z', 3, 7000, 'the daily limit of your LinkedIn account was used up');
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({
      UpdateExpression: 'SET nextSendAt = :next, linkedInWaitSince = :since, linkedInWaitStep = :step, linkedInWaitPausedMs = :paused, linkedInWaitReason = :why'
        + ' REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount', // any other snooze ends a sender hold; a wait ends the profile streak too (ENG-3401) B2 (intended): a hold's send and busy count end with it
      ExpressionAttributeValues: { ':step': 3, ':paused': 7000, ':why': 'the daily limit of your LinkedIn account was used up' },
    });
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-21T00:00:00Z', 'linkedin', false);
    expect(mockUpdate.mock.calls[1][0].UpdateExpression).toMatch(/REMOVE .*linkedInWaitSince, linkedInWaitStep, linkedInDeferredSince, linkedInDeferredAt, linkedInWaitReason$/);
  });

  // Opslane run 3187: why a step waits is kept on the enrollment, and goes when the step is done with, whichever way.
  it.each([
    ['sent and moved on', () => dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-21T00:00:00Z', 'linkedin', true)],
    ['passed over and moved on', () => dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-21T00:00:00Z', 'linkedin', false)],
    ['sent as the last step', () => dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true)],
    ['passed over as the last step', () => dripSequenceDb.completeEnrollment('e1', 'completed_no_sends', 'completed', 'linkedin', false)],
    ['stopped (a reply, an opt-out)', () => dripSequenceDb.exitEnrollment('e1', 'engagement')],
  ])('the reason a step waited is removed when it is %s', async (_n, done) => {
    await done();
    expect(mockUpdate.mock.calls[0][0].UpdateExpression).toMatch(/ REMOVE [^=]*\blinkedInWaitReason\b/);
  });

  it('an unreadable LinkedIn conversation keeps its own streak; the mailbox\'s is over then', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-21T00:00:00Z', 'continue', undefined, 'linkedIn');
    expect(mockUpdate.mock.calls[0][0].UpdateExpression).toBe('SET nextSendAt = :next, linkedInDeferredAt = :now, linkedInDeferredSince = if_not_exists(linkedInDeferredSince, :now) REMOVE claimedAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount, mailDeferredSince, mailDeferredAt'); // B2 (intended): a hold's send and busy count end with it
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-21T00:00:00Z', 'restart');
    expect(mockUpdate.mock.calls[1][0].UpdateExpression).toBe('SET nextSendAt = :next, mailDeferredAt = :now, mailDeferredSince = :now REMOVE claimedAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount'); // B2 (intended): a hold's send and busy count end with it
  });
});
