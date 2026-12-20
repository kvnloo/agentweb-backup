import { classifyReply, CLASSIFIER_VERSION, MACHINE_OOO_PATTERNS, NOT_A_REPLY, ownText, stripQuotedText, calendarReplySignals } from '../dripInboundReplyClassifier';

/**
 * ENG-3401 AR: the one reply classifier. Rule: drop a message only on machine evidence; when unsure it counts as a reply.
 * Subjects below are the prefixes mail programs put on automatic replies in each language (Outlook's "Automatic reply:" localised, Gmail's
 * user-written vacation subjects); headers are the ones RFC 3834 and the vendors define. The signals marked "AR new signal" in the classifier still need
 * one real captured message each before merge (design v2.3, PR 4).
 */
const human = { from: 'Lead <lead@acme.com>', subject: 'Re: Quick question', bodyText: 'Yes, let us talk Tuesday.' };
const cls = (m: Parameters<typeof classifyReply>[0]) => classifyReply(m).cls;

describe('classifyReply: the verdict', () => {
  it('a plain human reply is human, with the classifier version', () => {
    expect(classifyReply(human)).toEqual({ cls: 'human', signals: ['human_body'], classifierVersion: CLASSIFIER_VERSION });
    expect(CLASSIFIER_VERSION).toBe('v2-2026-12');
  });

  it('only bounce, auto_reply and receipt are dropped; human and unknown count', () => {
    expect([...NOT_A_REPLY].sort()).toEqual(['auto_reply', 'bounce', 'receipt']);
  });

  it('empty and quoted-only bodies are unknown (they count: an image-only or bottom-posted answer has no text)', () => {
    expect(classifyReply({ ...human, bodyText: '   ' }).signals).toEqual(['empty_body']);
    expect(classifyReply({ ...human, bodyText: 'On Mon, Oct 5, 2026 Emma wrote:\n> hi there' })).toMatchObject({ cls: 'unknown', signals: ['quoted_only'] });
    expect(cls({})).toBe('unknown');
  });
});

describe('1. bounce comes first (edge case 4: bounce vs out-of-office)', () => {
  it('a delivery-status report is a bounce', () => {
    expect(classifyReply({ ...human, headers: { 'Content-Type': 'multipart/report; report-type=delivery-status; boundary="x"' } }).signals).toEqual(['content_type_delivery_status']);
  });
  it.each(['MAILER-DAEMON@mx.google.com', 'Mail Delivery System <postmaster@acme.com>', 'MicrosoftExchange329e71ec88ae4615bbc36ab6ce41109e@acme.onmicrosoft.com'])('daemon sender %s', (from) => {
    expect(cls({ ...human, from })).toBe('bounce');
  });
  it('a bounce that also reads like an out-of-office, or carries Auto-Submitted, is a bounce', () => {
    expect(cls({ from: 'MAILER-DAEMON@mx.example', subject: 'Automatic reply: Out of office', headers: { 'Auto-Submitted': 'auto-replied' }, bodyText: 'Delivery failed' })).toBe('bounce');
  });
});

describe('2. calendar answers count (owner decision D7), before any rule that could drop them', () => {
  it.each([
    ['Google Calendar', 'Accepted: Intro call @ Tue Dec 22, 2026 10am - 10:30am (EST) (ana@acme.com)'],
    ['Outlook', 'Accepted: Intro call'],
    ['Outlook decline', 'Declined: Intro call'],
    ['Outlook tentative', 'Tentative: Intro call'],
    ['Google tentative', 'Tentatively accepted: Intro call'],
    ['German Outlook', 'Zugesagt: Intro call'],
    ['French Outlook', 'Accepté: Intro call'],
    ['Spanish Outlook', 'Rechazado: Intro call'],
    ['behind a gateway tag', '[EXTERNAL] Accepted: Intro call'],
  ])('%s: "%s" is human even with automatic-reply headers (edge case 8)', (_n, subject) => {
    const r = classifyReply({ ...human, subject, bodyText: 'Ana has accepted this invitation.', headers: { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' } });
    expect(r).toMatchObject({ cls: 'human', signals: ['calendar_subject'] });
  });
  it('text/calendar; method=REPLY counts, whatever the subject', () => {
    expect(classifyReply({ ...human, subject: 'Intro call', headers: { 'Content-Type': 'text/calendar; charset="utf-8"; method=REPLY', 'Auto-Submitted': 'auto-generated' } }).signals).toEqual(['calendar_method_reply']);
    expect(classifyReply({ ...human, subject: 'x', bodyText: 'BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR', headers: { Precedence: 'bulk' } }).cls).toBe('human');
  });
  it('a reply to our subject that happens to start with those words is not a calendar answer (no "Re:" on a calendar answer)', () => {
    expect(calendarReplySignals({ subject: 'Re: Accepted payment methods' })).toEqual([]);
    expect(cls({ ...human, subject: 'Re: Declined invoices', headers: { 'Auto-Submitted': 'auto-replied' } })).toBe('auto_reply');
  });
  it('a calendar answer from a mail daemon is still a bounce', () => {
    expect(cls({ ...human, from: 'postmaster@acme.com', subject: 'Declined: Intro call' })).toBe('bounce');
  });
});

describe('3. receipts (edge case 9)', () => {
  it('a read report (disposition-notification) is a receipt, whatever text it has', () => {
    expect(classifyReply({ ...human, headers: { 'content-type': 'multipart/report; report-type=disposition-notification; boundary=b' } })).toMatchObject({ cls: 'receipt', signals: ['read_receipt'] });
  });
  it.each([
    ['"Read:" with no text', 'Read: Quick question', ''],
    ['"Read:" with only the quoted email', 'Read: Quick question', '> Hi Ana,\n> quick question'],
    ['Outlook plain-text read receipt', 'Read: Quick question', 'Your message\n\n  To: Ana\n  Subject: Quick question\n  Sent: Saturday, December 19, 2026 9:00 AM\n\nwas read on Saturday, December 19, 2026 9:05 AM.'],
    ['Outlook "Not read:"', 'Not read: Quick question', 'Your message\n\n  To: Ana\n  Subject: Quick question\n\nwas deleted without being read on 12/19/2026 9:05 AM.'],
    ['Exchange delivery receipt', 'Delivered: Quick question', 'Your message has been delivered to the following recipients:\n\nana@acme.com'],
  ])('%s is a receipt', (_n, subject, bodyText) => {
    expect(classifyReply({ ...human, subject, bodyText })).toMatchObject({ cls: 'receipt', signals: ['receipt_subject'] });
  });
  it('a "Read:" subject with the person\'s own words counts', () => {
    expect(cls({ ...human, subject: 'Read: your proposal', bodyText: 'Thanks, I read it. It was read on Monday by our team too, call me.' })).toBe('human');
  });
});

describe('4. automatic-reply headers: a header beats the text', () => {
  it.each(['auto-replied', 'auto-generated', 'Auto-Notified'])('Auto-Submitted: %s', (v) => {
    expect(classifyReply({ ...human, headers: { 'Auto-Submitted': v } })).toMatchObject({ cls: 'auto_reply', signals: ['auto_submitted'] });
  });
  it('Auto-Submitted: no is a person', () => {
    expect(cls({ ...human, headers: { 'auto-submitted': 'no' } })).toBe('human');
  });
  it.each([
    ['X-Autoreply', { 'X-Autoreply': 'yes' }, 'x_autoreply'],
    ['X-Autorespond', { 'X-Autorespond': 'Vacation' }, 'x_autoreply'],
    ['Precedence: bulk', { Precedence: 'bulk' }, 'precedence'],
    ['Precedence: auto_reply', { Precedence: 'auto_reply' }, 'precedence'],
    ['X-Auto-Response-Suppress: All (Exchange automatic reply)', { 'X-Auto-Response-Suppress': 'All' }, 'x_auto_response_suppress'],
    ['Return-Path: <> (RFC 3834 null sender; AR new signal)', { 'Return-Path': '<>' }, 'return_path_null'],
    ['Return-Path: < >', { 'return-path': '< >' }, 'return_path_null'],
    ['X-Autogenerated: Reply (AR new signal)', { 'X-Autogenerated': 'Reply' }, 'x_autogenerated_reply'],
    ['X-AutoReply-From (AR new signal)', { 'X-AutoReply-From': 'lead@acme.com' }, 'x_autoreply_from'],
    ['X-Mail-Autoreply (AR new signal)', { 'X-Mail-Autoreply': 'yes' }, 'x_mail_autoreply'],
  ])('%s', (_n, headers, signal) => {
    expect(classifyReply({ ...human, headers })).toMatchObject({ cls: 'auto_reply', signals: [signal] });
  });
  it.each([
    ['Precedence: list (a Google Group adds it to a person\'s reply)', { Precedence: 'list' }],
    ['Precedence: first-class', { Precedence: 'first-class' }],
    ['X-Auto-Response-Suppress without All (ordinary Outlook mail)', { 'X-Auto-Response-Suppress': 'DR, RN, NRN, OOF, AutoReply' }],
    ['a normal Return-Path', { 'Return-Path': '<lead@acme.com>' }],
    ['X-Autogenerated without Reply', { 'X-Autogenerated': 'Forward' }],
  ])('%s is not evidence', (_n, headers) => {
    expect(cls({ ...human, headers })).toBe('human');
  });
  it('edge case 3: an automatic reply with a line typed above it is dropped: the header wins', () => {
    expect(cls({ ...human, subject: 'Re: Quick question', bodyText: 'Yes, interested, call me Monday.\n\nI am out of the office until Jan 5.', headers: { 'Auto-Submitted': 'auto-replied' } })).toBe('auto_reply');
  });
  it('edge case 1: an out-of-office in a language on no list, with Auto-Submitted, is dropped by the header', () => {
    expect(cls({ ...human, subject: 'Automatikus válasz: Quick question', bodyText: 'Január 5-ig szabadságon vagyok.', headers: { 'Auto-Submitted': 'auto-replied' } })).toBe('auto_reply');
  });
  it('edge case 2: the same with no header counts', () => {
    expect(cls({ ...human, subject: 'Automatikus válasz: Quick question', bodyText: 'Január 5-ig szabadságon vagyok.' })).toBe('human');
  });
  it('the same header under two spellings is read whole; array values are read', () => {
    expect(cls({ ...human, headers: { 'auto-submitted': 'no', 'Auto-Submitted': 'auto-replied' } })).toBe('auto_reply');
    expect(cls({ ...human, headers: { 'Auto-Submitted': ['auto-replied'] } })).toBe('auto_reply');
  });
});

describe('5. out-of-office subjects', () => {
  // Outlook's automatic-reply prefix in each language, then a Gmail vacation subject typed by the person.
  it.each([
    ['en', 'Automatic reply: Quick question'],
    ['en', 'Out of Office: Quick question'],
    ['en', 'Out of office until Jan 5'],
    ['en', 'Autoreply: Quick question'],
    ['de', 'Automatische Antwort: Quick question'],
    ['de', 'Abwesenheitsnotiz: Quick question'],
    ['fr', 'Réponse automatique : Quick question'],
    ['es', 'Respuesta automática: Quick question'],
    ['es', 'Fuera de la oficina'],
    ['it', 'Risposta automatica: Quick question'],
    ['pt', 'Resposta automática: Quick question'],
    ['nl', 'Automatisch antwoord: Quick question'],
    ['zh', '自动回复: Quick question'],
    ['ja', '自動返信: Quick question'],
    ['sv (AR new signal)', 'Automatiskt svar: Quick question'],
    ['sv (AR new signal)', 'Frånvarande: Quick question'],
    ['da (AR new signal)', 'Automatisk svar: Quick question'],
    ['no (AR new signal)', 'Autosvar: Quick question'],
    ['no (AR new signal)', 'Fraværende: Quick question'],
    ['fi (AR new signal)', 'Automaattinen vastaus: Quick question'],
    ['fi (AR new signal)', 'Poissa toimistolta: Quick question'],
    ['pl (AR new signal)', 'Odpowiedź automatyczna: Quick question'],
    ['pl (AR new signal)', 'Poza biurem: Quick question'],
    ['cs (AR new signal)', 'Automatická odpověď: Quick question'],
    ['cs (AR new signal)', 'Mimo kancelář: Quick question'],
    ['ru (AR new signal)', 'Автоматический ответ: Quick question'],
    ['ru (AR new signal)', 'Вне офиса: Quick question'],
    ['tr (AR new signal)', 'Otomatik yanıt: Quick question'],
    ['tr (AR new signal)', 'Ofis dışında: Quick question'],
    ['ko (AR new signal)', '자동 회신: Quick question'],
    ['ko (AR new signal)', '부재중: Quick question'],
  ])('%s: "%s" is an automatic reply, with or without our subject known', (_lang, subject) => {
    expect(classifyReply({ ...human, subject, subjectScope: 'own' })).toMatchObject({ cls: 'auto_reply', signals: ['ooo_subject'] });
    expect(classifyReply({ ...human, subject })).toMatchObject({ cls: 'auto_reply', signals: ['ooo_subject'] });
  });

  it('with our subject not known, a reply that repeats it is never read as an absence notice (edge case 5)', () => {
    for (const subject of ["Re: Never miss a call when you're out of the office", 'AW: Abwesenheitsnotiz-Vorlagen für Ihr Team', 'Re: Auto-reply templates that convert', 'RE: [EXTERNAL] Out of office coverage']) {
      expect([subject, cls({ ...human, subject })]).toEqual([subject, 'human']);
    }
    // A fresh subject the person wrote that only mentions the words is not a label either.
    expect(cls({ ...human, subject: 'Out of office plans for your team' })).toBe('human');
    expect(cls({ ...human, subject: '[EXTERNAL] Automatic reply: Quick question' })).toBe('auto_reply');
  });

  it("'own': the caller removed our words, so the whole subject is read", () => {
    expect(cls({ ...human, subject: 'Re: Quick question (out of office)', subjectScope: 'own' })).toBe('auto_reply');
    expect(cls({ ...human, subject: 'Re: Quick question (out of office)' })).toBe('human');
  });
});

describe('the body alone never drops a message', () => {
  it.each([
    ["edge case 7: a person's absence line with an answer", "I'm out of the office until Jan 5, but yes, interested."],
    ['a body-only automatic reply under a plain "Re:" subject (counts in the sequence exit; the stop rule reads it separately)', 'This is an automatic reply. I am out of the office until Monday.'],
    ['a person asking about bots', 'Remove me. Is this an auto-reply bot?'],
    ['a strong marker in Chinese', '这是自动回复'],
  ])('%s: human, with the ooo_body signal', (_n, bodyText) => {
    expect(classifyReply({ ...human, bodyText })).toMatchObject({ cls: 'human', signals: ['human_body', 'ooo_body'] });
  });
  it.each(['I was on vacation last week, but yes let us talk Tuesday.', '我不在意价格，我们谈谈吧'])('%s: human, no signal', (bodyText) => {
    expect(classifyReply({ ...human, bodyText }).signals).toEqual(['human_body']);
  });
  it('out-of-office words only in the quoted history are not read', () => {
    expect(classifyReply({ ...human, bodyText: 'Sounds good.\n\n> I am out of the office next week' }).signals).toEqual(['human_body']);
  });
  it('the machine list holds no first-person sentence (the stop rule reads only machine labels in a body)', () => {
    expect(MACHINE_OOO_PATTERNS.some((p) => p.test("I'm out of the office"))).toBe(false);
    expect(MACHINE_OOO_PATTERNS.some((p) => p.test('I am currently out of the office'))).toBe(false);
    expect(MACHINE_OOO_PATTERNS.some((p) => p.test('This is an automated message'))).toBe(true);
  });
});

describe('Lemlist mode: its own wording filter decides, unchanged, except for D7', () => {
  it('the wording filter\'s verdict, then the sender', () => {
    expect(classifyReply({ subject: 'Re: x', bodyText: 'OOO', source: 'lemlist', vendorAutoReply: true }).cls).toBe('auto_reply');
    expect(classifyReply({ subject: 'Re: x', bodyText: 'OOO', source: 'lemlist', vendorAutoReply: false }).cls).toBe('human');
    expect(classifyReply({ from: 'mailer-daemon@x.com', source: 'lemlist', vendorAutoReply: false }).cls).toBe('bounce');
    // Lemlist's order: its wording first, then the sender.
    expect(classifyReply({ from: 'mailer-daemon@x.com', source: 'lemlist', vendorAutoReply: true }).cls).toBe('auto_reply');
  });
  it('the shared header and subject rules are not used (Lemlist sends no headers)', () => {
    expect(classifyReply({ subject: 'Automatic reply: x', headers: { 'Auto-Submitted': 'auto-replied' }, source: 'lemlist', vendorAutoReply: false }).cls).toBe('human');
  });
  it('a calendar answer is never dropped for its wording', () => {
    expect(classifyReply({ subject: 'Accepted: Meeting', bodyText: 'Jane has accepted this invitation.', source: 'lemlist', vendorAutoReply: true })).toMatchObject({ cls: 'human', signals: ['calendar_subject'] });
  });
});

describe('hostile input: every field is written by a stranger', () => {
  const fast = (f: () => void, ms = 1500) => { const t = Date.now(); f(); expect(Date.now() - t).toBeLessThan(ms); };

  it('giant header values, many headers and giant subjects stay fast', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 100_000; i++) many[`x-h-${i}`] = 'v';
    fast(() => expect(cls({ ...human, headers: many })).toBe('human'));
    fast(() => expect(cls({ ...human, headers: { 'Auto-Submitted': 'auto-replied' + ' '.repeat(5_000_000) + 'x' } })).toBe('auto_reply'));
    // Past the cap a value is cut: 'no' followed by megabytes of blanks reads as 'no', and a Return-Path cut before its '>' is not a null sender.
    fast(() => expect(cls({ ...human, headers: { 'Auto-Submitted': 'no' + ' '.repeat(5_000_000) + 'x', 'Return-Path': '<' + ' '.repeat(1_000_000) + '>' } })).toBe('human'));
    fast(() => cls({ ...human, subject: '[' .repeat(500_000) + 'Automatic reply: x' }));
    fast(() => cls({ ...human, subject: '[a]'.repeat(300_000) + 'Read: x', bodyText: 'Your message ' + 'x '.repeat(500_000) }));
    fast(() => cls({ ...human, subject: 'Out of office' + ' '.repeat(1_000_000) + 'until', bodyText: 'On ' + 'x'.repeat(1_000_000) }));
    fast(() => cls({ ...human, bodyText: '>\n'.repeat(500_000) + 'BEGIN:VCALENDAR\n' + 'METHOD:REPLY '.repeat(100_000) }));
  });

  it('a header past the 500th is not read (a sender cannot hide a verdict in a flood, nor make the read slow)', () => {
    const flood: Record<string, string> = {};
    for (let i = 0; i < 600; i++) flood[`x-h-${i}`] = 'v';
    flood['Auto-Submitted'] = 'auto-replied';
    expect(cls({ ...human, headers: flood })).toBe('human');
  });

  it('values that are not strings are ignored, and odd keys do nothing', () => {
    const headers: Record<string, unknown> = { 'Auto-Submitted': { toString: () => 'auto-replied' }, Precedence: 42, 'X-Autoreply': null, 'Return-Path': ['<>', 7, {}] };
    Object.defineProperty(headers, '__proto__', { value: 'auto-replied', enumerable: true });
    headers['constructor'] = 'x';
    expect(classifyReply({ ...human, headers })).toMatchObject({ cls: 'auto_reply', signals: ['return_path_null'] });
    expect(cls({ ...human, headers: { 'Auto-Submitted': [[['auto-replied']]] } as any })).toBe('human');
    expect(cls({ ...human, headers: 'Auto-Submitted: auto-replied' as any })).toBe('human');
    expect(cls({ from: 5 as any, subject: {} as any, bodyText: ['x'] as any })).toBe('unknown');
  });

  it('odd encodings: an undecoded encoded-word subject, zero-width characters and control characters never make a reply automatic (they count)', () => {
    expect(cls({ ...human, subject: '=?UTF-8?B?QXV0b21hdGljIHJlcGx5OiBRdWljayBxdWVzdGlvbg==?=' })).toBe('human');
    expect(cls({ ...human, subject: 'Auto\u200bmatic reply: Quick question' })).toBe('human');
    expect(cls({ ...human, subject: '\u0000Read:\u0000 x', bodyText: '' })).toBe('unknown');
    expect(cls({ ...human, subject: 'Automatic reply: \ud800 lone surrogate' })).toBe('auto_reply');
    expect(cls({ ...human, bodyText: '\ufeff\u202eYes, call me.' })).toBe('human');
  });

  it('only the first part of a huge body is read', () => {
    expect(ownText('ok\n' + 'x\n'.repeat(10_000))).toHaveLength(2 + 2 * 4999);
  });
});

it('stripQuotedText drops an Original Message tail', () => {
  expect(stripQuotedText('ok\n-----Original Message-----\nFrom: x')).toBe('ok');
});
