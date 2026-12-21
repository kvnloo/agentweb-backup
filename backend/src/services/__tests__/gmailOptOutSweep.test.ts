/** ENG-3401: which reply in a Gmail mailbox may mark a person do-not-contact. */
jest.mock('../bounceSuppression', () => ({ suppressAddress: jest.fn() }));
jest.mock('../outreachStop', () => ({ markOutreachStop: jest.fn() }));
const mockNotifyHubSpot = jest.fn();
jest.mock('../hubspotActivitySync', () => ({ notifyHubSpotActivity: (...a: unknown[]) => mockNotifyHubSpot(...a) }));
let outreachIds: Set<string>;
const mockIsOutreach = jest.fn();
jest.mock('../outreachStopStore', () => ({ isOutreachSent: (...a: any[]) => mockIsOutreach(...a) }));
import { suppressAddress } from '../bounceSuppression';
import { sweepGmailOptOuts } from '../gmailOptOutSweep';
import { markOutreachStop } from '../outreachStop';

const suppress = suppressAddress as jest.Mock;
const PAT = 'pat@acme.com';
const AUTH = 'mx.google.com; dkim=pass header.i=@acme.com header.s=s header.b=b; spf=pass (google.com: domain of pat@acme.com) smtp.mailfrom=pat@acme.com; dmarc=pass (p=NONE) header.from=acme.com';
const reply = (over: Record<string, unknown> = {}) => ({
  id: 'r1', isCorrelatedSend: false, fromMailbox: false, from: `Pat <${PAT}>`, fromHeaders: [`Pat <${PAT}>`], subject: 'Re: Idea', labelIds: ['INBOX'], authenticationResults: AUTH,
  headers: { 'in-reply-to': '<out-1@mail.gmail.com>' }, bodyText: 'Unsubscribe', receivedAt: '2026-12-17T01:00:00Z', ...over,
}) as any;
const SENT = { 'out-1@mail.gmail.com': { recipients: [PAT], subject: 'Idea', from: 'me@gmail.com', id: 'g-out-1' } } as Record<string, any>;
/** `outreach: true` on a sent email: it was recorded as outreach (outreachStopStore), by its Gmail id. */
const provider = (mails: any[], sent = SENT) => (Object.values(sent).forEach((m: any) => m.outreach && outreachIds.add(m.id)), {
  listInboundHeaders: jest.fn().mockImplementation(async (_u: string, _a: string, q: any) => mails.filter((m) => !q.skip(m.id)).map((m) => ({ ...m, bodyText: '' }))),
  getInboundMessage: jest.fn().mockImplementation(async (_u: string, _a: string, id: string) => mails.find((m) => m.id === id)),
  getSentRecipients: jest.fn().mockImplementation(async (_u: string, _a: string, id: string) => sent[id] ?? null),
});
const run = (p: any, mode: 'detect' | 'mark' = 'mark', seen = new Set<string>(), deadline?: number) => sweepGmailOptOuts('u1', 'me@gmail.com', p, { after: new Date('2026-12-17T00:00:00Z'), mode, seen, deadline });
let logged: string[];

beforeEach(() => {
  jest.resetAllMocks();
  suppress.mockResolvedValue({ flagged: 2, failed: 0 });
  outreachIds = new Set();
  mockIsOutreach.mockImplementation(async (account: string, id: string) => account === 'me@gmail.com' && outreachIds.has(id));
  logged = [];
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation((...a: any[]) => { logged.push(a.map(String).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());

describe('sweepGmailOptOuts', () => {
  it('marks the person who answered an email this mailbox sent with a request to stop', async () => {
    expect(await run(provider([reply()]))).toEqual({ scanned: 1, replies: 1, optOuts: 1, unclear: 0, flagged: 2, failed: 0 });
    expect(suppress).toHaveBeenCalledWith({ userId: 'u1' }, PAT, { reason: 'opted-out', note: expect.stringContaining('r1'), askedAt: '2026-12-17T01:00:00Z' });
  });

  it.each([
    ["Out of office? Your phones are not", "Re: Out of office? Your phones are not"],
    ["Automated reply tools that sound human", "Re: Automated reply tools that sound human"],
    ["Auto-reply templates for sales", "RE: Auto-reply templates for sales"],
    ["Autoreply that books meetings", "Re: Autoreply that books meetings"],
    ["Out of the office this summer?", "Re: Out of the office this summer?"],
  ])('ENG-3401 AR R4-M1: an unsubscribe reply to outreach titled %j (reply subject %j) is read and marked', async (ours, subject) => {
    const sent = { 'out-1@mail.gmail.com': { ...SENT['out-1@mail.gmail.com'], subject: ours } };
    expect(await run(provider([reply({ subject })], sent))).toMatchObject({ replies: 1, optOuts: 1 });
    expect(suppress).toHaveBeenCalledTimes(1);
  });

  it('in detect mode counts the same reply and marks nobody; after a switch to mark it is handled', async () => {
    const seen = new Set<string>();
    const p = provider([reply()]);
    expect(await run(p, 'detect', seen)).toEqual({ scanned: 1, replies: 1, optOuts: 1, unclear: 0, flagged: 0, failed: 0 });
    expect(await run(p, 'detect', seen)).toMatchObject({ scanned: 0, optOuts: 0 }); // counted once
    expect(suppress).not.toHaveBeenCalled();
    expect(await run(p, 'mark', seen)).toMatchObject({ optOuts: 1, flagged: 2 });
  });

  it.each([
    ['cites nothing', { headers: {} }], ['cites an email this mailbox did not send', { headers: { 'in-reply-to': '<other@x>' } }], ['is not from a recipient of that email', { from: 'eve@acme.com', fromHeaders: ['eve@acme.com'] }],
    ['has a forged From (no authentication for the domain)', { authenticationResults: AUTH.replace('dmarc=pass', 'dmarc=fail') }], ['has no authentication result', { authenticationResults: undefined }],
    ['has two From headers', { fromHeaders: [`Pat <${PAT}>`, 'eve@evil.example'] }], ['hides the address in a quoted local part', { fromHeaders: [`"x<${PAT}>"@evil.example`] }],
  ])('a mail that %s marks nobody and its body is never fetched', async (_why, over) => {
    const p = provider([reply(over)]);
    expect(await run(p)).toMatchObject({ replies: 0, optOuts: 0, flagged: 0, failed: 0 });
    expect(p.getInboundMessage).not.toHaveBeenCalled();
    expect(suppress).not.toHaveBeenCalled();
  });

  it.each([['Spam', { labelIds: ['SPAM'] }], ['Trash', { labelIds: ['TRASH'] }], ['an automatic reply', { headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'auto-submitted': 'auto-replied' } }]])('a reply in or from %s marks nobody', async (_why, over) => {
    expect(await run(provider([reply(over)]))).toMatchObject({ replies: 0, flagged: 0 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it.each([['an automatic reply', { 'auto-submitted': 'auto-replied' }], ['list mail', { 'list-id': '<news.acme.com>' }], ['Google Group mail', { precedence: 'list' }]])('%s costs no lookup and its body is never fetched', async (_why, extra) => {
    const p = provider([reply({ headers: { 'in-reply-to': '<out-1@mail.gmail.com>', ...extra } })]);
    expect(await run(p)).toMatchObject({ scanned: 1, replies: 0 });
    expect(p.getSentRecipients).not.toHaveBeenCalled();
    expect(p.getInboundMessage).not.toHaveBeenCalled();
  });

  it('an unclear request is only counted', async () => {
    expect(await run(provider([reply({ bodyText: 'How do I unsubscribe my patients?' })]))).toMatchObject({ replies: 1, optOuts: 0, unclear: 1, flagged: 0 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('finds the sent email through References as well, and looks up at most five ids', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `<a${i}@x>`).join(' ');
    const p = provider([reply({ headers: { references: ids } }), reply({ id: 'r2', headers: { references: '<old@x> <out-1@mail.gmail.com>' } })]);
    expect(await run(p)).toMatchObject({ optOuts: 1 });
    expect(p.getSentRecipients).toHaveBeenCalledTimes(7);
  });

  it('a young reply whose email is not found yet is looked at again; an old one is not', async () => {
    for (const [receivedAt, again] of [[new Date().toISOString(), 1], ['2026-12-16T00:00:00Z', 0]] as const) {
      const seen = new Set<string>();
      const p = provider([reply({ receivedAt })], {});
      await run(p, 'mark', seen);
      expect(await run(p, 'mark', seen)).toMatchObject({ scanned: again });
    }
  });

  it('a marking that failed in part is tried again by the next run; one failing mail does not stop the others', async () => {
    const seen = new Set<string>();
    const p = provider([reply()]);
    suppress.mockResolvedValueOnce({ flagged: 1, failed: 1 });
    expect(await run(p, 'mark', seen)).toMatchObject({ flagged: 1, failed: 1 });
    expect(await run(p, 'mark', seen)).toMatchObject({ scanned: 1, flagged: 2, failed: 0 });
    expect(await run(p, 'mark', seen)).toMatchObject({ scanned: 0 });

    const q = provider([reply({ id: 'bad' }), reply({ id: 'good' })]);
    q.getInboundMessage.mockRejectedValueOnce(new Error(`no access to ${PAT}`));
    expect(await run(q)).toMatchObject({ scanned: 2, failed: 1, optOuts: 1 });
    expect(logged.join('\n')).not.toMatch(/acme|@|Unsubscribe/i); // neither an address nor text in the log
  });

  it('begins no new message after the deadline, and does nothing with a provider that cannot read replies', async () => {
    expect(await run(provider([reply()]), 'mark', new Set(), Date.now() - 1)).toMatchObject({ scanned: 0 });
    expect(await run({ getSentRecipients: jest.fn() })).toMatchObject({ scanned: 0, failed: 0 });
  });
});

describe('replies to outreach (setting reply_stops_outreach_mode)', () => {
  const stop = markOutreachStop as jest.Mock;
  const OURS = { 'out-1@mail.gmail.com': { ...SENT['out-1@mail.gmail.com'], outreach: true } } as Record<string, any>;
  const sweep = (p: any, stopMode: 'off' | 'detect' | 'mark' = 'mark', mode: 'off' | 'detect' | 'mark' = 'mark', seen = new Set<string>(), extra = {}) =>
    sweepGmailOptOuts('u1', 'me@gmail.com', p, { after: new Date('2026-12-17T00:00:00Z'), mode, stopMode, seen, ...extra });
  const AT = '2026-12-17T01:00:00Z';
  beforeEach(() => stop.mockResolvedValue({ stopped: 1, failed: 0 }));

  it.each([
    ['anything', 'Call me Friday', 'replied'], ['an empty body', '', 'replied'], ['only an attachment or an emoji', '\u{1F44D}', 'replied'], ['only quoted text', 'On Dec 17, 2026 Sam <s@x.com> wrote:\n> unsubscribe here', 'replied'],
    ['a question', 'Who are you?', 'replied'], ['a later time', 'Not interested right now, ask me in March', 'replied'], ['a clear no', 'No thanks', 'not_interested'],
  ])('%s stops automated outreach', async (_n, bodyText, kind) => {
    expect(await sweep(provider([reply({ bodyText })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1, flagged: 0, complete: true });
    // B1-S: the row also keeps where the reply came in (the mailbox, by Gmail) and the classifier that let it count
    expect(stop).toHaveBeenCalledWith('u1', PAT, { receivedAt: AT, kind, replyId: 'r1', channel: 'gmail', viaAccount: 'me@gmail.com', classifierVersion: 'v2-2026-12' });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a clear request and a bare "stop" are do-not-contact, and also kept as a request to stop (r1 A1: do-not-contact marks the owner\'s rows only); while that reader does not mark, the person is kept out as a request to stop (B1-S test 1)', async () => {
    for (const bodyText of ['Unsubscribe', 'Stop']) {
      jest.clearAllMocks();
      expect(await sweep(provider([reply({ bodyText })], OURS))).toMatchObject({ stops: 1, flagged: 2, stopped: 1, failed: 0 });
      expect(suppress).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith('u1', PAT, { receivedAt: AT, kind: 'asked_to_stop', replyId: 'r1', channel: 'gmail', viaAccount: 'me@gmail.com', classifierVersion: 'v2-2026-12' });
    }
    for (const mode of ['off', 'detect'] as const) {
      jest.clearAllMocks();
      await sweep(provider([reply({ bodyText: 'Stop' })], OURS), 'mark', mode);
      expect(suppress).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledWith('u1', PAT, expect.objectContaining({ receivedAt: AT, kind: 'asked_to_stop', replyId: 'r1' })); // was not_interested before B1-S
    }
  });

  it('r1 A1: with the stop setting off or at detect, a request that is do-not-contact writes no stop row (no change outside mark)', async () => {
    for (const stopMode of ['off', 'detect'] as const) for (const bodyText of ['Unsubscribe', 'Stop']) {
      jest.clearAllMocks();
      const clear = bodyText === 'Unsubscribe'; // a bare "stop" is read only with the stop setting at mark
      expect(await sweep(provider([reply({ bodyText })], OURS), stopMode)).toMatchObject({ optOuts: clear ? 1 : 0, flagged: clear ? 2 : 0, failed: 0 });
      expect(suppress).toHaveBeenCalledTimes(clear ? 1 : 0);
      expect(stop).not.toHaveBeenCalled();
    }
  });

  it('r1 A1: the stop row of a request is written only once do-not-contact was; when it cannot be written, or do-not-contact could not, the reply is read again', async () => {
    for (const bodyText of ['Unsubscribe', 'Stop']) {
      jest.clearAllMocks();
      const seen = new Set<string>();
      suppress.mockResolvedValueOnce({ flagged: 0, failed: 1 }); // do-not-contact not written: no stop row either (as before)
      expect(await sweep(provider([reply({ bodyText })], OURS), 'mark', 'mark', seen)).toMatchObject({ failed: 1, complete: false });
      expect(stop).not.toHaveBeenCalled();
      expect(seen.size).toBe(0);
      stop.mockResolvedValueOnce({ stopped: 0, failed: 1 }); // do-not-contact written, the stop row not: the reply is read again
      expect(await sweep(provider([reply({ bodyText })], OURS), 'mark', 'mark', seen)).toMatchObject({ failed: 1, complete: false, stopped: 0 });
      expect(seen.size).toBe(0);
      expect(await sweep(provider([reply({ bodyText })], OURS), 'mark', 'mark', seen)).toMatchObject({ failed: 0, stopped: 1, complete: true });
      expect(seen.size).toBe(1);
    }
  });

  it('ordinary correspondence (an email not recorded as outreach: written by hand, a group email, sent before this shipped) never stops anybody, whatever they answer', async () => {
    for (const bodyText of ['Call me Friday', 'No thanks', 'Stop']) expect(await sweep(provider([reply({ bodyText })]))).toMatchObject({ replies: 1, outreachReplies: 0, stopped: 0, flagged: 0 });
    expect(stop).not.toHaveBeenCalled();
    expect(suppress).not.toHaveBeenCalled();
  });

  it('only the email actually answered counts: a reply to a hand-written email is not made outreach by an older outreach email of the conversation', async () => {
    const hand = { recipients: [PAT], subject: 'Re: Idea', from: 'me@gmail.com', id: 'g-hand' };
    const mail = reply({ headers: { 'in-reply-to': '<hand@x>', references: '<out-1@mail.gmail.com> <hand@x>' }, bodyText: 'ok' });
    expect(await sweep(provider([mail], { ...OURS, 'hand@x': hand }))).toMatchObject({ replies: 1, outreachReplies: 0 });
    expect(stop).not.toHaveBeenCalled();
    expect(mockIsOutreach).toHaveBeenCalledWith('me@gmail.com', 'g-hand', PAT);
    expect(mockIsOutreach).not.toHaveBeenCalledWith('me@gmail.com', 'g-out-1', PAT);
  });

  it('a reply citing more than five ids, the email answered last: off and detect read and skip exactly as before (no sixth Gmail read, nothing counted); mark reads it and stops', async () => {
    const refs = '<h1@x> <h2@x> <h3@x> <h4@x> <h5@x> <out-1@mail.gmail.com>';
    const long = () => reply({ headers: { references: refs }, bodyText: 'Unsubscribe' });
    for (const stopMode of ['off', 'detect'] as const) {
      jest.clearAllMocks();
      const p = provider([long()], OURS);
      const seen = new Set<string>();
      const r = await sweep(p, stopMode, 'mark', seen);
      expect(p.getSentRecipients.mock.calls.map((c: any[]) => c[2])).toEqual(['h1@x', 'h2@x', 'h3@x', 'h4@x', 'h5@x']);
      expect(p.getInboundMessage).not.toHaveBeenCalled();
      expect(r).toMatchObject({ replies: 0, optOuts: 0, flagged: 0 });
      expect(suppress).not.toHaveBeenCalled();
      expect(mockIsOutreach).not.toHaveBeenCalled();
      expect(seen.size).toBe(1); // no sent email found and not young: skipped for good, as before
    }
    jest.clearAllMocks();
    const p = provider([long()], OURS);
    expect(await sweep(p, 'mark', 'mark')).toMatchObject({ replies: 1, optOuts: 0, outreachReplies: 1, stops: 1 });
    expect(p.getSentRecipients).toHaveBeenCalledWith('u1', 'me@gmail.com', 'out-1@mail.gmail.com');
    expect(suppress).toHaveBeenCalledTimes(1); // the outreach reader's "stop": do-not-contact through that path, not the opt-out reader's
  });

  it('no In-Reply-To: the last id of References is the email answered', async () => {
    const hand = { recipients: [PAT], subject: 'Re: Idea', from: 'me@gmail.com', id: 'g-hand' };
    const answersOutreach = reply({ headers: { references: '<hand@x> <out-1@mail.gmail.com>' }, bodyText: 'ok' });
    expect(await sweep(provider([answersOutreach], { ...OURS, 'hand@x': hand }))).toMatchObject({ outreachReplies: 1 });
    const answersHand = reply({ headers: { references: '<out-1@mail.gmail.com> <hand@x>' }, bodyText: 'ok' });
    expect(await sweep(provider([answersHand], { ...OURS, 'hand@x': hand }))).toMatchObject({ outreachReplies: 0 });
  });

  it('an outreach email sent to somebody else is not theirs to answer', async () => {
    expect(await sweep(provider([reply({ bodyText: 'ok' })], { 'out-1@mail.gmail.com': { ...OURS['out-1@mail.gmail.com'], recipients: ['bob@acme.com'] } }))).toMatchObject({ outreachReplies: 0 });
    expect(stop).not.toHaveBeenCalled();
  });

  it('whether the email was outreach cannot be read: the reply is read again next run, nobody is marked', async () => {
    const seen = new Set<string>();
    mockIsOutreach.mockRejectedValueOnce(new Error('down'));
    expect(await sweep(provider([reply({ bodyText: 'ok' })], OURS), 'mark', 'mark', seen)).toMatchObject({ failed: 1, complete: false });
    expect(stop).not.toHaveBeenCalled();
    expect(await sweep(provider([reply({ bodyText: 'ok' })], OURS), 'mark', 'mark', seen)).toMatchObject({ failed: 0, stopped: 1 });
  });

  it('a request to stop is marked do-not-contact first, even when whether it answered outreach cannot be read; with the stop setting at mark that reply is read again', async () => {
    const seen = new Set<string>();
    mockIsOutreach.mockRejectedValueOnce(new Error('down'));
    expect(await sweep(provider([reply({ bodyText: 'Unsubscribe' })], OURS), 'mark', 'mark', seen)).toMatchObject({ optOuts: 1, flagged: 2, failed: 1, complete: false });
    expect(suppress).toHaveBeenCalledTimes(1);
    expect(seen.size).toBe(0);
  });

  it('with the stop setting at detect, a lookup that fails only goes uncounted: the reply is not read again', async () => {
    const seen = new Set<string>();
    mockIsOutreach.mockRejectedValueOnce(new Error('down'));
    expect(await sweep(provider([reply({ bodyText: 'ok' })], OURS), 'detect', 'mark', seen)).toMatchObject({ failed: 0, outreachReplies: 0 });
    expect(seen.size).toBe(1);
  });

  it.each([
    ['an English automatic reply', 'Automatic reply: I am out of the office until Monday.'],
    ['a German one', 'Abwesenheitsnotiz\nIch bin bis Montag nicht im Büro.'],
    ['"this is an automated"', 'This is an automated message: I am away until Monday.'],
  ])('ENG-3401 AR R3: an absence notice known only by its text (%s, plain "Re:" subject, no header) counts and stops: the agreed safe failure', async (_n, bodyText) => {
    expect(await sweep(provider([reply({ bodyText, subject: 'Re: Idea' })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1 });
  });

  it.each([
    ["Out of office? Your phones are not", "Re: Out of office? Your phones are not"],
    ["Automated reply tools that sound human", "Re: Automated reply tools that sound human"],
    ["Auto-reply templates for sales", "RE: Auto-reply templates for sales"],
    ["Autoreply that books meetings", "Re: Autoreply that books meetings"],
    ["Out of the office this summer?", "Re: Out of the office this summer?"],
  ])('ENG-3401 AR R4-M1: a reply to outreach titled %j (reply subject %j) counts and the stop is recorded', async (ours, subject) => {
    const sent = { 'out-1@mail.gmail.com': { ...OURS['out-1@mail.gmail.com'], subject: ours } };
    expect(await sweep(provider([reply({ bodyText: 'Not interested', subject })], sent))).toMatchObject({ outreachReplies: 1, stopped: 1 });
  });

  it.each([
    ['a Gmail vacation reply (Auto-Submitted, plain "Re:" subject)', { subject: 'Re: Idea', headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'auto-submitted': 'auto-replied' } }],
    ['an Outlook automatic reply (subject and Auto-Submitted)', { subject: 'Automatic reply: Idea', headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'auto-submitted': 'auto-generated', 'x-auto-response-suppress': 'All' } }],
    ['an Outlook automatic reply known only by its subject', { subject: 'Automatic reply: Idea' }],
  ])('ENG-3401 AR R3: %s stops nobody, whatever its text says', async (_n, over) => {
    expect(await sweep(provider([reply({ bodyText: 'I am away. Not interested, please stop.', ...over })], OURS))).toMatchObject({ outreachReplies: 0, stopped: 0 });
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([
    ["R3", "Auto-reply: I'm not interested."],
    ["R3", "Automatic reply. Please remove me."],
    ["R3", "Auto reply: Please take me off your list"],
    ["R3", "This is an automated email. Please stop."],
    ["R3", "Auto-response: don't email me again"],
    ["R3", "Autoreply - Not today."],
    ["R3", "Automatic reply: Interested! Call me"],
    ["R3", "Auto-reply: Hi Ana, sounds good"],
    ["R3", "Automatic reply: who is this"],
    ["R3", "Is this an auto-reply bot?"],
    ["R3", "Not interested. Is this an auto-reply bot?"],
    ["R3", "Please stop these auto-response emails"],
    ["R3", "This is an automated email, right? Remove me."],
    ["R3", "Auto-response: no thanks"],
    ["R3", "Autoreply.\nJust kidding, call me Monday."],
    ["R3", "Auto reply - nope, I am a human. Not interested."],
    ["R3", "This is an automated message?? not interested"],
  ])('ENG-3401 AR R3: a person\'s reply that types the label words counts and the stop is recorded (%s: %j)', async (_n, bodyText) => {
    expect(await sweep(provider([reply({ bodyText, subject: 'Re: Idea' })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1 });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ENG-3401 AR: "not interested" that asks about auto-reply bots', 'Not interested. Is this an auto-reply bot?'],
    ['ENG-3401 AR: a person complaining about auto-responses', 'Please stop these auto-response emails'],
    ['ENG-3401 AR R2-m1: an opening line that asks', 'This is an automated email, right? Remove me.'],
    ['ENG-3401 AR R2-m1: a label followed by a person\'s answer', 'Auto-response: no thanks'],
    ['ENG-3401 AR R2-m1: "nope, I am a human"', 'Auto reply - nope, I am a human. Not interested.'],
    ['ENG-3401 AR: Precedence: bulk alone (a ticket system or list tool on mail a person sent) is no proof', 'ok', { precedence: 'bulk' }],
    ['ENG-3401 AR: X-Auto-Response-Suppress: All alone is no proof', 'ok', { 'x-auto-response-suppress': 'All' }],
  ])('a person\'s reply counts and the stop is recorded: %s', async (_n, bodyText, headers: Record<string, string> = {}) => {
    expect(await sweep(provider([reply({ bodyText, subject: 'Re: Idea', headers: { 'in-reply-to': '<out-1@mail.gmail.com>', ...headers } })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1 });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a person\'s own absence line with an answer (ENG-3401 AR edge 7)', "I'm out of the office until Jan 5, but yes, interested."],
    ['the same sentence alone: no machine label and no header, so a person wrote it', "Hi, I'm out of the office this week with limited access to email."],
  ])('a first-person "out of the office" in the text is a reply, and the stop rule records it (%s)', async (_n, bodyText) => {
    expect(await sweep(provider([reply({ bodyText, subject: 'Re: Idea' })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1 });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('absence words only in the quoted history do not make a real reply an absence notice', async () => {
    expect(await sweep(provider([reply({ bodyText: 'Sounds good\n\nOn Dec 17, 2026 Sam <s@x.com> wrote:\n> Automatic reply: out of the office' })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1 });
  });

  it.each([
    ['a colleague or assistant from another address', { from: 'asst@acme.com', fromHeaders: ['asst@acme.com'] }], ['a plus or alias address', { from: 'pat+x@acme.com', fromHeaders: ['pat+x@acme.com'] }],
    ['a stranger who got it forwarded', { from: 'eve@evil.example', fromHeaders: ['eve@evil.example'] }], ['a forged sender', { authenticationResults: AUTH.replace('dmarc=pass', 'dmarc=fail') }],
    ['an out of office with headers', { headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'auto-submitted': 'auto-replied' } }], ['an out of office known only by its subject', { subject: 'Abwesenheitsnotiz: Idea' }],
    ['a read receipt', { headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'content-type': 'multipart/report; report-type=disposition-notification' } }],
    ['a bounce', { from: 'mailer-daemon@googlemail.com', fromHeaders: ['mailer-daemon@googlemail.com'] }], ['a spam-filter challenge from the filter', { from: 'verify@filter.example', fromHeaders: ['verify@filter.example'] }],
    ['list mail', { headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'list-id': '<x>' } }], ['a calendar answer to an invitation of ours', { subject: 'Accepted: Call', headers: { 'in-reply-to': '<invite@x>' } }], ['mail in Spam', { labelIds: ['SPAM'] }],
  ])('%s stops nobody', async (_n, over) => {
    expect(await sweep(provider([reply({ bodyText: 'ok', ...over })], OURS))).toMatchObject({ outreachReplies: 0, stopped: 0, flagged: 0 });
    expect(stop).not.toHaveBeenCalled();
  });

  it('detect counts and marks nobody; after a switch to mark the same reply is read again; off does not even look for the mark', async () => {
    const seen = new Set<string>();
    const p = provider([reply({ bodyText: 'No thanks' })], OURS);
    expect(await sweep(p, 'detect', 'detect', seen)).toMatchObject({ outreachReplies: 1, notInterested: 1, stopped: 0 });
    expect(stop).not.toHaveBeenCalled();
    expect(await sweep(p, 'mark', 'detect', seen)).toMatchObject({ stopped: 1 });
    jest.clearAllMocks();
    expect(await sweep(provider([reply({ bodyText: 'No thanks' })], OURS), 'off')).toEqual({ scanned: 1, replies: 1, optOuts: 0, unclear: 0, flagged: 0, failed: 0 });
    expect(stop).not.toHaveBeenCalled();
    expect(mockIsOutreach).not.toHaveBeenCalled();
  });

  it('a mark that fails or half-fails is tried again by the next run, and the window is not called complete', async () => {
    const seen = new Set<string>();
    const p = provider([reply({ bodyText: 'ok' })], OURS);
    stop.mockResolvedValueOnce({ stopped: 1, failed: 1 });
    expect(await sweep(p, 'mark', 'mark', seen)).toMatchObject({ failed: 1, complete: false });
    stop.mockRejectedValueOnce(new Error('down'));
    expect(await sweep(p, 'mark', 'mark', seen)).toMatchObject({ failed: 1, complete: false });
    expect(await sweep(p, 'mark', 'mark', seen)).toMatchObject({ failed: 0, complete: true });
    expect(await sweep(p, 'mark', 'mark', seen)).toMatchObject({ scanned: 0 });
  });

  it('a reply that is there before the sent email can be found is looked at again; more mail than one run reads is not complete', async () => {
    const seen = new Set<string>();
    const young = [reply({ bodyText: 'ok', receivedAt: new Date().toISOString() })];
    expect(await sweep(provider(young, {}), 'mark', 'mark', seen)).toMatchObject({ outreachReplies: 0 });
    expect(await sweep(provider(young, OURS), 'mark', 'mark', seen)).toMatchObject({ outreachReplies: 1 });
    expect(await sweep(provider([reply({ bodyText: 'ok' })], OURS), 'mark', 'mark', new Set(), { max: 1 })).toMatchObject({ complete: false });
  });

  it('a listing the mailbox cut short (fewer messages than the cap, but pages left unread) is not complete', async () => {
    const p = provider([reply({ bodyText: 'ok' })], OURS);
    p.listInboundHeaders.mockImplementation(async (_u: string, _a: string, q: any) => { q.cut.value = true; return [reply({ bodyText: '' })]; });
    expect(await sweep(p, 'mark', 'mark', new Set())).toMatchObject({ outreachReplies: 1, complete: false });
  });

  it('logs no address and no text', async () => {
    stop.mockRejectedValue(new Error(`boom ${PAT}`));
    await sweep(provider([reply({ bodyText: 'secret words' })], OURS));
    expect(logged.join(' ')).not.toMatch(/pat@|secret/);
  });
});

describe('HubSpot activity sync hook (a reply to recorded outreach is reported, fire-and-forget)', () => {
  const OURS = { 'out-1@mail.gmail.com': { ...SENT['out-1@mail.gmail.com'], outreach: true } } as Record<string, any>;
  const sweep = (p: any, stopMode: 'off' | 'detect' | 'mark' = 'mark') => sweepGmailOptOuts('u1', 'me@gmail.com', p, { after: new Date('2026-12-17T00:00:00Z'), mode: 'mark', stopMode, seen: new Set<string>() });
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  beforeEach(() => (markOutreachStop as jest.Mock).mockResolvedValue({ stopped: 1, failed: 0 }));

  it('an outreach reply is reported once: the authenticated sender, reply:gmail:<id>, its text and time', async () => {
    await sweep(provider([reply({ bodyText: 'Call me Friday' })], OURS));
    await flush();
    expect(mockNotifyHubSpot).toHaveBeenCalledTimes(1);
    expect(mockNotifyHubSpot).toHaveBeenCalledWith(expect.objectContaining({ kind: 'replied', userId: 'u1', addresses: [PAT], dedupeKey: 'reply:gmail:r1', text: 'Call me Friday', at: '2026-12-17T01:00:00Z', mailbox: 'me@gmail.com' }));
    expect(mockNotifyHubSpot.mock.calls[0][0].askedToStop).toBeUndefined();
  });

  it.each([['Unsubscribe'], ['Please remove me from your list.'], ['Stop']])('S3: %j is reported as asked to stop', async (bodyText) => {
    await sweep(provider([reply({ bodyText })], OURS));
    await flush();
    expect(mockNotifyHubSpot).toHaveBeenCalledWith(expect.objectContaining({ askedToStop: true }));
  });

  it('"No thanks" (not interested) is a reply, not a request to stop', async () => {
    await sweep(provider([reply({ bodyText: 'No thanks' })], OURS));
    await flush();
    expect(mockNotifyHubSpot.mock.calls[0][0].askedToStop).toBeUndefined();
  });

  it('not reported: a reply to an email not recorded as outreach; a forged From; any reply while the stop setting is off (outreach is not identified then)', async () => {
    await sweep(provider([reply({ bodyText: 'Call me' })]));
    await sweep(provider([reply({ authenticationResults: undefined })], OURS));
    await sweep(provider([reply({ bodyText: 'Call me' })], OURS), 'off');
    await flush();
    expect(mockNotifyHubSpot).not.toHaveBeenCalled();
  });

  it('a hook that throws changes nothing in the sweep', async () => {
    mockNotifyHubSpot.mockImplementation(() => { throw new Error('boom'); });
    expect(await sweep(provider([reply({ bodyText: 'Call me Friday' })], OURS))).toMatchObject({ outreachReplies: 1, stopped: 1 });
    await flush();
  });
});
