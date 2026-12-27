import { selectEngagementExitTrigger } from '../dripEngagementExit';

const ENROLLED = Date.parse('2026-10-01T00:00:00Z');
const SENT = '2026-10-02 10:00:00.000000+00:00';
const HUMAN_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

function ev(eventType: string, createdAt: string, extra: any = {}) {
  return { eventType, createdAt, data: { created_at: SENT, ...extra } };
}

describe('selectEngagementExitTrigger (ENG-2548)', () => {
  it('human click exits', () => {
    const e = ev('email.clicked', '2026-10-02T10:05:00Z', { click: { userAgent: HUMAN_UA, link: 'https://a' } });
    expect(selectEngagementExitTrigger([e], ENROLLED, ['clicked']).trigger).toBe(e);
  });

  it('scanner sub-2s click does not exit and is reported suppressed', () => {
    const e = ev('email.clicked', '2026-10-02T10:00:01Z', { click: { userAgent: HUMAN_UA, link: 'https://a' } });
    const r = selectEngagementExitTrigger([e], ENROLLED, ['clicked']);
    expect(r.trigger).toBeNull();
    expect(r.suppressed).toEqual([{ event: e, reason: 'too_fast' }]);
  });

  it('SafeLinks scanner click does not exit', () => {
    const e = ev('email.clicked', '2026-10-02T11:00:00Z', { click: { userAgent: 'Microsoft SafeLinks', link: 'https://a' } });
    expect(selectEngagementExitTrigger([e], ENROLLED, ['clicked']).trigger).toBeNull();
  });

  it('Gmail GoogleImageProxy click is a scanner and does not exit (ENG-325)', () => {
    const e = ev('email.clicked', '2026-10-02T10:01:30Z', { click: { userAgent: 'GoogleImageProxy', link: 'https://a' } });
    const r = selectEngagementExitTrigger([e], ENROLLED, ['clicked']);
    expect(r.trigger).toBeNull();
    expect(r.suppressed).toEqual([{ event: e, reason: 'scanner_user_agent' }]);
  });

  it('parses Resend "+00" send times so machine opens are still classified (ENG-325)', () => {
    const apple = { eventType: 'email.opened', createdAt: '2026-10-24T08:00:00.123Z', data: { created_at: '2026-10-24 07:59:00.123456+00', open: { userAgent: 'AppleMailProxy/1.0' } } };
    const gmailFast = { eventType: 'email.opened', createdAt: '2026-10-24T08:22:00.000Z', data: { created_at: '2026-10-24 08:21:58.000456+00', open: { userAgent: 'GoogleImageProxy' } } };
    expect(selectEngagementExitTrigger([apple], ENROLLED, ['opened']).suppressed[0]?.reason).toBe('proxy_open');
    expect(selectEngagementExitTrigger([gmailFast], ENROLLED, ['opened']).suppressed[0]?.reason).toBe('too_fast');
  });

  it('Gmail GoogleImageProxy open is a human open and exits (ENG-325)', () => {
    const e = ev('email.opened', '2026-10-02T11:00:00Z', { open: { userAgent: 'Mozilla/5.0 via ggpht.com GoogleImageProxy' } });
    const r = selectEngagementExitTrigger([e], ENROLLED, ['opened']);
    expect(r.trigger).toBe(e);
    expect(r.suppressed).toEqual([]);
  });

  it('Apple MPP proxy open does not exit', () => {
    const e = ev('email.opened', '2026-10-02T11:00:00Z', { open: { userAgent: 'AppleMailProxy/1.0' } });
    const r = selectEngagementExitTrigger([e], ENROLLED, ['opened']);
    expect(r.trigger).toBeNull();
    expect(r.suppressed[0].reason).toBe('proxy_open');
  });

  it('human open after a suppressed proxy open still exits', () => {
    const proxy = ev('email.opened', '2026-10-02T11:00:00Z', { open: { userAgent: 'AppleMailProxy/1.0' } });
    const human = ev('email.opened', '2026-10-02T12:00:00Z', { open: { userAgent: HUMAN_UA } });
    const r = selectEngagementExitTrigger([proxy, human], ENROLLED, ['opened']);
    expect(r.trigger).toBe(human);
    expect(r.suppressed).toHaveLength(1);
  });

  it('missing/invalid send timestamp falls back to current behaviour (exits)', () => {
    const e = { eventType: 'email.clicked', createdAt: '2026-10-02T10:00:01Z', data: { click: { userAgent: 'Microsoft SafeLinks' } } };
    expect(selectEngagementExitTrigger([e], ENROLLED, ['clicked']).trigger).toBe(e);
  });

  it('reply always exits without classification', () => {
    const e = { eventType: 'email.received', createdAt: '2026-10-02T10:00:01Z', data: {} };
    expect(selectEngagementExitTrigger([e], ENROLLED, ['replied']).trigger).toBe(e);
  });

  it('ignores events before enrollment and unwanted types', () => {
    const old = ev('email.clicked', '2026-09-01T10:00:00Z', { click: { userAgent: HUMAN_UA } });
    const open = ev('email.opened', '2026-10-02T12:00:00Z', { open: { userAgent: HUMAN_UA } });
    expect(selectEngagementExitTrigger([old, open], ENROLLED, ['clicked']).trigger).toBeNull();
  });

  it('open does not exit when the sequence has sent this lead no email (unrelated email)', () => {
    const gmail = ev('email.opened', '2026-10-02T10:02:00Z', { open: { userAgent: 'Mozilla/5.0 (via ggpht.com GoogleImageProxy)' } });
    expect(selectEngagementExitTrigger([gmail], ENROLLED, ['opened'], { emailEverSent: false }).trigger).toBeNull();
  });

  it('open of an email sent before enrollment does not exit', () => {
    const e = { eventType: 'email.opened', createdAt: '2026-10-02T12:00:00Z', data: { created_at: '2026-09-30 10:00:00+00', open: { userAgent: HUMAN_UA } } };
    expect(selectEngagementExitTrigger([e], ENROLLED, ['opened'], { emailEverSent: true }).trigger).toBeNull();
  });

  it('reply still exits even if no email was sent', () => {
    const r = ev('email.received', '2026-10-02T12:00:00Z');
    expect(selectEngagementExitTrigger([r], ENROLLED, ['replied'], { emailEverSent: false }).trigger).toBe(r);
  });

  it('human open of a sequence email still exits when emailEverSent', () => {
    const e = ev('email.opened', '2026-10-02T12:00:00Z', { open: { userAgent: HUMAN_UA } });
    expect(selectEngagementExitTrigger([e], ENROLLED, ['opened'], { emailEverSent: true }).trigger).toBe(e);
  });
});

describe('ENG-3401 AR: a Resend reply the classifier proved a machine wrote does not exit', () => {
  const received = (createdAt: string, extra: Record<string, unknown> = {}) => ({ eventType: 'email.received', createdAt, data: { created_at: SENT }, ...extra });
  it.each(['auto_reply', 'receipt'])('replyClass %s: no exit, reported suppressed (edge case 11)', (replyClass) => {
    const e = received('2026-10-03T10:00:00Z', { replyClass });
    expect(selectEngagementExitTrigger([e], ENROLLED, ['replied'])).toEqual({ trigger: null, suppressed: [{ event: e, reason: replyClass }] });
  });

  // Opslane run 3279 P2: a delivery report about this lead is not a reply, but a dead-address or unreadable one ends the enrollment as bounced.
  const LEAD = 'lead@acme.com';
  const report = (replyBounce?: unknown) => received('2026-10-03T10:00:00Z', { replyClass: 'bounce', leadEmail: LEAD, ...(replyBounce === undefined ? {} : { replyBounce }) });
  it.each([
    ['no detail stored (an older verdict, or Opslane\'s row): read as unknown', undefined],
    ['a dead address naming the lead', { kind: 'hard', recipients: [LEAD] }],
    ['a dead address naming the lead in capitals', { kind: 'hard', recipients: ['LEAD@ACME.COM'] }],
    ['a dead address naming the lead among others', { kind: 'hard', recipients: ['x@y.com', LEAD] }],
    ['a dead address naming no recipient', { kind: 'hard', recipients: [] }],
    ['an unreadable report naming the lead', { kind: 'unknown', recipients: [LEAD] }],
    ['a detail of the wrong shape (read as unknown, no recipients)', { kind: 7, recipients: 'lead@acme.com' }],
  ])('bounce, %s: ends the enrollment as bounced', (_n, detail) => {
    const e = report(detail);
    expect(selectEngagementExitTrigger([e], ENROLLED, ['replied'], { leadEmail: LEAD })).toEqual({ trigger: e, suppressed: [], bounced: true });
  });
  it.each([
    ['a temporary failure', { kind: 'soft', recipients: [LEAD] }],
    ['a policy refusal', { kind: 'policy', recipients: [LEAD] }],
    ['a dead address of another recipient', { kind: 'hard', recipients: ['someone@else.com'] }],
    ['an unreadable report of another recipient', { kind: 'unknown', recipients: ['someone@else.com'] }],
  ])('bounce, %s: no exit, reported suppressed', (_n, detail) => {
    const e = report(detail);
    expect(selectEngagementExitTrigger([e], ENROLLED, ['replied'], { leadEmail: LEAD })).toEqual({ trigger: null, suppressed: [{ event: e, reason: 'bounce' }] });
  });
  it('a bounce ends the enrollment whatever the sequence stops on (even no reply condition)', () => {
    const e = report({ kind: 'hard', recipients: [LEAD] });
    expect(selectEngagementExitTrigger([e], ENROLLED, ['opened'], { leadEmail: LEAD }).bounced).toBe(true);
  });
  it('a bounce before the enrollment does not count', () => {
    const e = { ...report({ kind: 'hard', recipients: [LEAD] }), createdAt: '2026-09-01T00:00:00Z' };
    expect(selectEngagementExitTrigger([e], ENROLLED, ['replied'], { leadEmail: LEAD }).trigger).toBeNull();
  });
  it('without leadEmail passed, the event\'s own leadEmail is used', () => {
    expect(selectEngagementExitTrigger([report({ kind: 'hard', recipients: [LEAD] })], ENROLLED, ['replied']).bounced).toBe(true);
    expect(selectEngagementExitTrigger([report({ kind: 'hard', recipients: ['other@x.com'] })], ENROLLED, ['replied']).trigger).toBeNull();
  });
  it.each([['human', 'human'], ['unknown', 'unknown'], ['no class (not read yet, or the read failed: edge case 10)', undefined], ['a value the classifier never writes', 'maybe']])('%s: exits', (_n, replyClass) => {
    const e = received('2026-10-03T10:00:00Z', replyClass === undefined ? {} : { replyClass });
    expect(selectEngagementExitTrigger([e], ENROLLED, ['replied']).trigger).toBe(e);
  });
  it('a person\'s reply after an automatic one still exits', () => {
    const auto = received('2026-10-03T10:00:00Z', { replyClass: 'auto_reply' });
    const real = received('2026-10-04T10:00:00Z', { replyClass: 'human' });
    expect(selectEngagementExitTrigger([auto, real], ENROLLED, ['replied'])).toEqual({ trigger: real, suppressed: [{ event: auto, reason: 'auto_reply' }] });
  });
});

describe('the cause an exit on a reply records (exitCause reply)', () => {
  const { exitCauseOfTrigger, replyExitCause } = jest.requireActual('../dripEngagementExit') as typeof import('../dripEngagementExit');
  it('an inbound reply (email.received) records { cause: "reply" }; an open or a click records none', () => {
    expect(exitCauseOfTrigger({ eventType: 'email.received' })).toEqual({ cause: 'reply', at: expect.any(String) });
    expect(exitCauseOfTrigger({ eventType: 'email.opened' })).toEqual({ cause: 'open', at: expect.any(String) });
    expect(exitCauseOfTrigger({ eventType: 'email.clicked' })).toEqual({ cause: 'click', at: expect.any(String) });
    expect(exitCauseOfTrigger({ eventType: 'email.delivered' })).toBeUndefined();
    expect(exitCauseOfTrigger(null)).toBeUndefined();
  });
  it('carries the stop the reply wrote, when there is one', () => {
    expect(replyExitCause({ stopKind: 'not_interested', channel: 'gmail' })).toEqual({ cause: 'reply', at: expect.any(String), stopKind: 'not_interested', channel: 'gmail' });
  });
});
