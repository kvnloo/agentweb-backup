/**
 * ENG-3401 (Keensight): a paused mailbox kept sending. sendAsSender applied only the sender entry it was handed, often a snapshot from before the
 * pause. A mailbox send now reads its limit fresh from the owner's stored settings, on one counter per mailbox shared with direct sends.
 * Real settings parsing, real limit rule, in-memory counter; only the provider and the stored value are faked.
 */

const mockStored: Record<string, any> = {}; // settingName -> the raw stored string, or an Error the read throws
jest.mock('../services/settingsService', () => ({
  settingsService: {
    getSettingConsistent: jest.fn(async (name: string) => {
      const v = mockStored[name];
      if (v instanceof Error) throw v;
      return v === undefined ? null : { settingValue: v };
    }),
  },
}));

const mockProviderSend = jest.fn();
jest.mock('../services/emailProviderService', () => ({
  getEmailProvider: () => ({ sendEmail: (...a: any[]) => mockProviderSend(...a) }),
  bootstrapEmailProviders: jest.fn(async () => undefined),
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(async () => ({ emailDomains: [{ domain: 'acme.example' }] })) }, orgDb: {} })); // ENG-3401: the Resend sender's own domain
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn(async () => ({ id: 're-1' })) } }));
jest.mock('../services/sentMessageShadow', () => ({ recordSuccessfulSend: jest.fn() }));

let mockTracker: any;
jest.mock('../services/senderUsageTrackerFactory', () => ({
  senderUsageTracker: {
    reserveSend: (...a: any[]) => mockTracker.reserveSend(...a),
    releaseSend: (...a: any[]) => mockTracker.releaseSend(...a),
    getUsage: (...a: any[]) => mockTracker.getUsage(...a),
  },
}));

import { sendAsSender } from '../services/sendAsSender';
import { reserveDirectSend } from '../services/directSendCap';
import { InMemorySenderUsageTracker, SenderDailyLimitExceededError, SenderLimitUnverifiedError } from '../services/senderUsageTracker';
import type { CrmSender } from '../services/crmSenderTypes';

const BOX = 'rep@keensight.example';
const entry = (over: Record<string, any> = {}) => ({ id: 's1', email: BOX, fromName: 'Rep', senderType: 'gmail', connectedAccountId: BOX, ...over });
const store = (userId: string, ...senders: any[]) => { mockStored[`crm_sender_emails_${userId}`] = JSON.stringify({ senders }); };
const handed = (over: Partial<CrmSender> = {}): CrmSender => ({ id: 's1', email: BOX, fromName: 'Rep', senderProvider: 'gmail', connectedAccountId: BOX, ...over });
const msg = (to: string | string[] = 'pat@clinic.example', over: Record<string, any> = {}) => ({ to, subject: 's', html: '<p>hi</p>', ...over });
const used = async (userId: string, id: string) => (await mockTracker.getUsage(userId, id)).sentCount;
const failure = (p: Promise<any>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e);

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(mockStored)) delete mockStored[k];
  mockTracker = new InMemorySenderUsageTracker();
  mockProviderSend.mockResolvedValue({ messageId: 'm-1', threadId: 't-1' });
});

describe('sendAsSender: a mailbox limit is read fresh at each send', () => {
  it('paused after the sender was resolved: the next send is refused, says paused, and never suggests another sender', async () => {
    store('u1', entry({ dailyLimit: 30 }));
    const snapshot = handed({ dailyLimit: 30 });
    await sendAsSender('u1', snapshot, msg());
    store('u1', entry({ dailyLimit: 0 }));
    const e = await failure(sendAsSender('u1', snapshot, msg('sam@clinic.example')));
    expect(e).toBeInstanceOf(SenderDailyLimitExceededError);
    expect(e).not.toBeInstanceOf(SenderLimitUnverifiedError);
    expect(e.message).toMatch(/paused/);
    expect(e.message).not.toMatch(/try another/i);
    expect(mockProviderSend).toHaveBeenCalledTimes(1);
  });

  it('two entries for one mailbox: the strictest applies, whichever entry was handed', async () => {
    store('u1', entry(), entry({ id: 's2', dailyLimit: 1 }));
    await sendAsSender('u1', handed(), msg());
    for (const sender of [handed(), handed({ id: 's2', dailyLimit: 1 })]) {
      expect(await failure(sendAsSender('u1', sender, msg()))).toBeInstanceOf(SenderDailyLimitExceededError);
    }
    expect(mockProviderSend).toHaveBeenCalledTimes(1);
  });

  it('is never weaker than the handed entry: a limit raised or removed since does not lift it for that copy', async () => {
    store('u1', entry());
    await sendAsSender('u1', handed({ dailyLimit: 1 }), msg());
    expect(await failure(sendAsSender('u1', handed({ dailyLimit: 1 }), msg()))).toBeInstanceOf(SenderDailyLimitExceededError);
  });

  it('editing limits mid-day does not move the mailbox to an unused counter (no second allowance)', async () => {
    store('u1', entry({ dailyLimit: 2 }), entry({ id: 's2' }));
    await sendAsSender('u1', handed({ dailyLimit: 2 }), msg());
    await sendAsSender('u1', handed({ dailyLimit: 2 }), msg());
    store('u1', entry({ dailyLimit: 5 }), entry({ id: 's2', dailyLimit: 2 })); // the other entry is now the strictest
    expect(await failure(sendAsSender('u1', handed({ id: 's2', dailyLimit: 2 }), msg()))).toBeInstanceOf(SenderDailyLimitExceededError);
  });

  it('direct sends and sequence/group sends draw from one daily total, even when one names the mailbox by address and the other by account id', async () => {
    const acct = { connectedAccountId: 'acct-9' };
    store('u1', entry({ ...acct, id: 's2', dailyLimit: 2 }), entry({ ...acct, id: 's1', email: 'alias@keensight.example' }));
    await sendAsSender('u1', handed({ ...acct, id: 's2', dailyLimit: 2 }), msg());
    expect(await reserveDirectSend('u1', BOX, ['a@x.example'])).toBeNull();
    expect((await reserveDirectSend('u1', BOX, ['b@x.example']))?.status).toBe(429);
    expect(await failure(sendAsSender('u1', handed({ ...acct, id: 's2', dailyLimit: 2 }), msg()))).toBeInstanceOf(SenderDailyLimitExceededError);
  });

  it('costs one slot per distinct recipient (to, cc, bcc), and gives back a partial reservation when refused', async () => {
    store('u1', entry({ dailyLimit: 4 }));
    await sendAsSender('u1', handed(), msg(['a@x.example', 'b@x.example'], { cc: 'c@x.example', bcc: 'A@x.example' }));
    expect(await used('u1', 's1')).toBe(3);
    await failure(sendAsSender('u1', handed(), msg(['d@x.example', 'e@x.example'])));
    expect(await used('u1', 's1')).toBe(3);
  });

  it("an org-shared sender uses its owner's settings and counter, not the same mailbox in someone else's settings", async () => {
    store('owner', entry({ dailyLimit: 1 }));
    store('member', entry({ dailyLimit: 100 }));
    await sendAsSender('owner', handed({ dailyLimit: 1 }), msg());
    expect(await failure(sendAsSender('owner', handed({ dailyLimit: 1 }), msg()))).toBeInstanceOf(SenderDailyLimitExceededError);
    expect([await used('owner', 's1'), await used('member', 's1')]).toEqual([1, 0]);
  });

  it('under the limit it sends; with no limit anywhere it sends without touching a counter', async () => {
    store('u1', entry({ dailyLimit: 5 }));
    await expect(sendAsSender('u1', handed({ dailyLimit: 5 }), msg())).resolves.toEqual(expect.objectContaining({ provider: 'gmail', messageId: 'm-1' }));
    store('u2', entry());
    const reserve = jest.spyOn(mockTracker, 'reserveSend');
    await sendAsSender('u2', handed(), msg());
    expect(reserve).not.toHaveBeenCalled();
  });

  it('a Resend sender is unchanged: its own entry, no settings read', async () => {
    const resend: CrmSender = { id: 'r1', email: 'hi@acme.example', fromName: 'A', senderProvider: 'resend', dailyLimit: 1 };
    mockStored.crm_sender_emails_u1 = '{broken';
    await sendAsSender('u1', resend, msg());
    expect(await failure(sendAsSender('u1', resend, msg()))).toBeInstanceOf(SenderDailyLimitExceededError);
  });
});

describe('sendAsSender: a limit that cannot be checked refuses, and nothing is sent', () => {
  const raw = (v: any) => () => { mockStored.crm_sender_emails_u1 = v; };
  it.each<[string, () => void]>([
    ['a stored text "0"', () => store('u1', entry({ dailyLimit: '0' }))],
    ['a negative limit', () => store('u1', entry({ dailyLimit: -1 }))],
    ['a fractional limit', () => store('u1', entry({ dailyLimit: 1.5 }))],
    ['an object limit', () => store('u1', entry({ dailyLimit: { $gt: 0 } }))],
    ['a text "0" on the mailbox\'s other entry', () => store('u1', entry(), entry({ id: 's2', dailyLimit: '0' }))],
    ['a text "0" hidden behind a later entry with the same id', () => store('u1', entry({ dailyLimit: '0' }), entry())],
    ['corrupt settings', raw('{broken')],
    ['settings of the wrong shape', raw('{"senders":"nope"}')],
    ['a failed read', raw(new Error('throttled'))],
    ['no settings at all', () => {}],
    ['the sender deleted since it was resolved', () => store('u1', entry({ id: 'other', email: 'other@x.example', connectedAccountId: 'other@x.example' }))],
  ])('%s', async (_name, arrange) => {
    arrange();
    const e = await failure(sendAsSender('u1', handed(), msg()));
    expect(e).toBeInstanceOf(SenderLimitUnverifiedError);
    expect(e).toBeInstanceOf(SenderDailyLimitExceededError); // so every caller that stops on the limit stops here too
    expect(e.message).toMatch(/could not check/);
    expect(mockProviderSend).not.toHaveBeenCalled();
  });

  it('a failing counter', async () => {
    store('u1', entry({ dailyLimit: 5 }));
    mockTracker = { reserveSend: jest.fn().mockRejectedValue(new Error('throttled')), releaseSend: jest.fn() };
    expect(await failure(sendAsSender('u1', handed(), msg()))).toBeInstanceOf(SenderLimitUnverifiedError);
    expect(mockProviderSend).not.toHaveBeenCalled();
  });
});

describe('sendAsSender: what the send was for is kept on its record (ENG-3401)', () => {
  const record = () => jest.requireMock('../services/sentMessageShadow').recordSuccessfulSend as jest.Mock;
  it('a mailbox send and a Resend send carry the purpose they were given, and nothing when none was given', async () => {
    store('u1', entry());
    await sendAsSender('u1', handed(), msg('pat@clinic.example', { purpose: 'transactional' }));
    expect(record()).toHaveBeenLastCalledWith(expect.objectContaining({ adapter: 'sendAsSender:gmail', purpose: 'transactional' }));
    await sendAsSender('u1', { id: 'r1', email: 'news@agentweb.example', fromName: 'N', senderProvider: 'resend' } as any, msg('pat@clinic.example', { purpose: 'outreach' }));
    expect(record()).toHaveBeenLastCalledWith(expect.objectContaining({ adapter: 'sendAsSender:resend', purpose: 'outreach' }));
    await sendAsSender('u1', handed(), msg('sam@clinic.example'));
    expect(record().mock.calls.at(-1)[0]).not.toHaveProperty('purpose');
  });
});
