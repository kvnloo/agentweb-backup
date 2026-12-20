/** ENG-3401: what counts as a person's own, provable request to stop. Every input here is written by a stranger. */
import { isAbsenceNotice, isAbsenceSubject, isPersonalMail, isSenderAuthenticated, readOptOut, readOutreachReply, senderOf } from '../optOutReply';

const FROM = 'Pat Smith <pat@acme.com>';
const FOOTER = 'You can unsubscribe here: https://x.example/u';
const quoted = `On Wed, Dec 17, 2026 at 3:04 PM Sam <sam@gmail.com> wrote:\n> Hi Pat,\n> a quick idea.\n> ${FOOTER}`;

describe('readOptOut: requests', () => {
  it.each([
    'Unsubscribe', 'UNSUBSCRIBE!!', 'unsubscribe please', '"Unsubscribe"', 'Please unsubscribe me.', 'Unsubscribe me from your mailing list, thanks', 'please remove me', 'Remove me from your list.',
    'Take me off your email list.', 'Take us off this list', 'Please remove my email address from your database.', 'stop emailing me', 'STOP EMAILING ME.', 'Please stop contacting us', 'Do not email me again.',
    "Don't contact me", 'Don’t email me anymore', 'Stop sending me emails', 'Opt out', 'Opt-out please', 'I would like to unsubscribe', "I'd like to be removed from your list", 'No more emails please',
    'Can you please take me off your list?', 'Could you remove me from this mailing list?', 'Not interested. Please remove me.', 'No thanks, unsubscribe', 'I never signed up for this. Remove me from your list.',
    'Hi Sam,\n\nPlease remove me from your list.\n\nThanks,\nPat', 'Hello, please unsubscribe me', 'Please unsubscribe.\n\nThank you!', 'I want you to stop emailing me',
    'Please remove me from your list and do not contact me again.', 'unsubscribe and stop emailing me', "We're all set, please remove me",
  ])('%j', (text) => { expect(readOptOut(text, FROM)).toBe('opt_out'); });

  it.each([
    ['quoted history marked with >', `Unsubscribe\n\n${quoted}`],
    ['an attribution wrapped over two lines', `Unsubscribe\n\nOn Wed, Dec 17, 2026 at 3:04 PM Sam Longname <\nsam.longname@gmail.com> wrote:\n\n> Hi Pat`],
    ['history after the attribution that is not marked line by line', `Please remove me\n\nOn Dec 17, 2026, at 3:04 PM, Sam <sam@gmail.com> wrote:\n\nHi Pat, shall we talk?\n${FOOTER}`],
    ['an Outlook header block', `Please remove me.\r\n\r\n________________________________\r\nFrom: Sam <sam@gmail.com>\r\nSent: Wednesday, December 17, 2026 3:04 PM\r\nTo: Pat <pat@acme.com>\r\nSubject: Idea\r\n\r\nHi Pat, shall we talk?`],
    ['a spaced signature of many lines and a HIPAA notice', `Unsubscribe\n\nThank you,\n\nPat Smith\n\n${Array.from({ length: 25 }, (_, i) => `Suite ${i} Main Street\n`).join('\n')}\nHIPAA Notice: This message may contain protected health information.\n\nIf you are not the intended recipient, please delete it and call us.`],
    ['an iPhone Outlook reply (the shape of a real one)', `Unsubscribe\r\n\r\nGet Outlook for iOS<https://aka.ms/o0ukef>\r\n________________________________\r\nFrom: Sam Lee <sam@gmail.com>\r\nSent: Wednesday, December 16, 2026 5:04:11 PM\r\nTo: Pat Smith <pat@acme.com>\r\nSubject: Idea\r\n\r\nHi Pat,\r\n\r\nshall we talk?`],
    ['a German attribution', `Unsubscribe\n\nAm Mi., 17. Dez. 2026 um 15:04 Uhr schrieb Sam <sam@gmail.com>:\n> Hi`.replace('schrieb Sam <sam@gmail.com>:', 'Sam <sam@gmail.com> schrieb:')],
    ['a signature after a sign-off', 'Please remove me from your list.\n\nBest regards,\n\nPat Smith\nDirector of Operations | Acme Health\n(555) 123-4567\nwww.acme.com'],
    ['a signature that starts with the name', 'Unsubscribe\n\nPat Smith\nAcme Roofing LLC\n12 Main St, Austin TX'],
    ['a lower-case name', 'please remove me\n\nthanks\npat'],
    ['a signature delimiter', 'Unsubscribe\n-- \nPat Smith, "the roofer"'],
    ['a phone line', 'Unsubscribe\n\nSent from my iPhone'],
    ['a confidentiality notice', 'Please unsubscribe me.\n\nPat Smith\n\nCONFIDENTIALITY NOTICE: This email may contain protected health information. If you are not the intended recipient, delete it.'],
  ])('reads past %s', (_why, text) => { expect(readOptOut(text, FROM)).toBe('opt_out'); });
});

describe('readOptOut: anything else is only counted', () => {
  it.each([
    'How do I unsubscribe my patients from our newsletter?', 'how do I unsubscribe', 'Unsubscribe?', 'Can you unsubscribe?', 'Do you want me to unsubscribe?',
    'Do not unsubscribe me', "Please don't remove me from your list", "I can't unsubscribe", 'Unsubscribe my patients', 'Unsubscribe John instead', 'Please remove me from the CC and call me on Friday',
    'Remove me from your list if you cannot do it for under 5k', "Don't email me, call me", 'Please remove me. Actually, wait, tell me more', 'Unsubscribe - just kidding, call me', 'Unsubscribe\n\nOn second thought, call me',
    'Remove me and my wife from your list', "Don't email me and call me instead", 'Please remove me from your list and add my colleague', 'unsubscribe and', 'We are all set',
    'Unsubscribe\nThanks\nMaybe Next Quarter',
    'Stop the emails', 'Stop', 'Remove', 'Remove from the list', 'Do not contact', 'Remove this contact from the list', 'Remove her from your list', 'Remove my name from the slide',
    'Not interested', 'No thanks', 'We already unsubscribed our list, what else can you do?', 'Your unsubscribe link is broken', 'Unsubscribe https://x.example/u', 'Please add an unsubscribe option to the page', 'Stop by on Friday', '', '   ',
    "Please don't email me before Friday", 'Take me off hold', 'Opt out of what', 'You said to reply "unsubscribe" to opt out', 'unsubscribe 👍 great product',
  ])('%j', (text) => { expect(readOptOut(text, FROM)).not.toBe('opt_out'); });

  it('our own words in the quoted mail never count', () => {
    for (const text of [quoted, `Sounds good, call me.\n\n${quoted}`, `\n\n${quoted}`, '> Unsubscribe', `From: Sam <s@gmail.com>\nSent: today\nTo: Pat\nSubject: x\n\nUnsubscribe`]) expect(readOptOut(text, FROM)).not.toBe('opt_out');
  });
  it('what the person wrote below or between the quoted lines counts', () => {
    expect(readOptOut(`Unsubscribe\n\n${quoted}\n\nOnly joking, call me tomorrow.`, FROM)).toBe('unclear');
    expect(readOptOut(`${quoted}\n\nPlease remove me.`, FROM)).toBe('opt_out');
  });
  it('a sentence after a sign-off or a name is not taken for a signature', () => {
    for (const text of ['Please remove me.\nThanks\nbut do call me on Friday', 'Remove me\nPat\nIs there a discount?', 'Unsubscribe\nThanks,\nJust Kidding Call Me']) expect(readOptOut(text, FROM)).toBe('unclear');
  });
  it('a long message that has the word in it is unclear, one without it is nothing', () => {
    expect(readOptOut(`${'We run a clinic and like the idea. '.repeat(30)} Please unsubscribe me.`, FROM)).toBe('unclear');
    expect(readOptOut('Sounds good, Friday works.', FROM)).toBe('none');
  });
});

describe('hostile length', () => {
  it.each([
    ['one long line', 'unsubscribe '.repeat(20_000)], ['spaces', `unsubscribe${' '.repeat(190_000)}x`], ['line breaks', '\n'.repeat(190_000)], ['attribution starts', 'On 1 @\n'.repeat(4_900)], ['header starts', 'From: a\n'.repeat(4_900)],
    ['quote marks', '>'.repeat(190_000)], ['commas', `please remove me${','.repeat(350)}x`], ['please', 'please '.repeat(57)], ['rules', '_'.repeat(190_000)], ['sign-offs', 'thanks\n'.repeat(4_900)], ['beyond the cap', 'unsubscribe\n'.repeat(60_000)],
    ['notice start', `this message ${'a '.repeat(90_000)}`], ['can you', `can you ${'me '.repeat(130)}`],
  ])('%s is handled quickly and marks nobody', (_why, text) => {
    const t0 = Date.now();
    expect(readOptOut(text, FROM)).not.toBe('opt_out');
    expect(readOptOut('Unsubscribe', text)).toBe('opt_out'); // the From header is hostile too
    expect(isSenderAuthenticated(`mx.google.com; ${text}`, 'pat@acme.com')).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('senderOf', () => {
  it('needs exactly one From header with one plain address', () => {
    expect(senderOf({ fromHeaders: ['Pat <Pat@Acme.com>'] })).toBe('pat@acme.com');
    for (const fromHeaders of [undefined, [], ['pat@acme.com', 'x@evil.example'], ['"x<pat@acme.com>"@evil.example'], ['pat@acme.com, x@evil.example'], ['(pat@acme.com) x@evil.example <y@evil.example>']]) expect(senderOf({ fromHeaders })).toBeNull();
  });
});

describe('isSenderAuthenticated', () => {
  const DKIM = 'dkim=pass header.i=@acme.com header.s=s1 header.b=AbC/12+3';
  const SPF = 'spf=pass (google.com: domain of pat@acme.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=pat@acme.com';
  const DMARC = 'dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=acme.com';
  const ok = (h: string | undefined, address = 'pat@acme.com') => isSenderAuthenticated(h, address);

  it('accepts what Google writes for a genuine mail', () => {
    expect(ok(`mx.google.com;\r\n       ${DKIM};\r\n       ${SPF};\r\n       ${DMARC}`)).toBe(true);
    expect(ok(`mx.google.com; ${SPF}; ${DMARC}`)).toBe(true);
    expect(ok(`mx.google.com; dkim=pass header.i=@gmail.com header.s=20230601 header.b=x; spf=pass smtp.mailfrom=p@gmail.com; dmarc=pass (p=NONE) header.from=gmail.com; dara=pass header.i=@gmail.com`, 'p@gmail.com')).toBe(true);
    expect(ok(`mx.google.com; dkim=pass header.i=@acme.onmicrosoft.com header.s=s header.b=x; arc=pass (i=1 spf=pass spfdomain=acme.com); ${SPF}; ${DMARC}`)).toBe(true);
    expect(ok(`mx.google.com; ${DKIM}; ${SPF}`)).toBe(true); // no DMARC policy: the aligned DKIM signature
    // the start of the signature in quotes, as RFC 8601 wants it when it holds "/" or "="
    for (const b of ['"Ab/cD1+="', '"x"']) {
      expect(ok(`mx.google.com; dkim=pass header.i=@acme.com header.s=s1 header.b=${b}; ${SPF}; ${DMARC}`)).toBe(true);
      expect(ok(`mx.google.com; dkim=pass header.i=@acme.com header.s=s1 header.b=${b}; ${SPF}`)).toBe(true);
    }
    expect(ok(`mx.google.com; ${DKIM}; ${SPF}`, 'pat@mail.acme.com')).toBe(true); // signed by the parent domain
    // no DMARC policy and no DKIM of the customer's own (Microsoft 365 and Google Workspace sign with their own domain): the SPF pass for exactly the From domain
    expect(ok(`mx.google.com; ${SPF}`)).toBe(true);
    expect(ok(`mx.google.com; dkim=pass header.i=@acme.onmicrosoft.com header.s=s header.b=x; arc=pass (i=1 spf=pass spfdomain=acme.com); ${SPF}`)).toBe(true);
    expect(ok(`mx.google.com;\r\n       dkim=pass header.i=@acme-com.20230601.gappssmtp.com header.s=20230601 header.b=x;\r\n       ${SPF};\r\n       dara=pass header.i=@acme.com`)).toBe(true);
  });

  it.each([
    ['no header', undefined], ['another server first', `attacker.example; ${DKIM}; ${DMARC}`], ['a server that only starts like Google', `mx.google.com.evil.example; ${DMARC}`],
    ['SPF pass of another domain (a forwarder)', 'mx.google.com; spf=pass smtp.mailfrom=pat@forwarder.example'], ['SPF pass of a longer domain', 'mx.google.com; spf=pass smtp.mailfrom=pat@acme.com.evil.example'],
    ['SPF pass of a subdomain', 'mx.google.com; spf=pass smtp.mailfrom=pat@mail.acme.com'], ['an envelope address with two domains', 'mx.google.com; spf=pass smtp.mailfrom=pat@acme.com@evil.example'], ['an envelope that is only a host (HELO)', 'mx.google.com; spf=pass smtp.helo=acme.com'],
    ['an empty envelope', 'mx.google.com; spf=pass smtp.mailfrom=@acme.com'], ['SPF softfail', `mx.google.com; ${SPF.replace('pass', 'softfail')}`], ['SPF neutral', `mx.google.com; ${SPF.replace('pass', 'neutral')}`], ['SPF with one more property', `mx.google.com; ${SPF} smtp.helo=evil.example`],
    ['two SPF results', `mx.google.com; ${SPF}; spf=pass smtp.mailfrom=x@evil.example`], ['an SPF result written by a DKIM identity, then the real one', 'mx.google.com; dkim=pass header.i=x; spf=pass smtp.mailfrom=pat@acme.com; spf=fail smtp.mailfrom=x@evil.example'],
    ['an SPF result that is not the last one', `mx.google.com; ${SPF}; dkim=pass header.i=@evil.example header.s=a header.b=b`], ['SPF pass but a failed signature', `mx.google.com; dkim=fail header.i=@evil.example; ${SPF}`],
    ['DMARC fail with an SPF pass', `mx.google.com; ${SPF}; dmarc=fail (p=NONE) header.from=acme.com`], ['DMARC fail with a DKIM pass', `mx.google.com; ${DKIM}; ${SPF}; dmarc=fail (p=NONE) header.from=acme.com`], ['DMARC pass for another domain', `mx.google.com; ${DKIM}; dmarc=pass header.from=evil.example`],
    ['DMARC pass for a longer domain', 'mx.google.com; dmarc=pass header.from=acme.com.evil.example'], ['DKIM fail', `mx.google.com; ${DKIM.replace('pass', 'fail')}; ${SPF}`], ['DKIM of another domain', 'mx.google.com; dkim=pass header.i=@evil.example header.s=a header.b=b'],
    ['DKIM of a subdomain', 'mx.google.com; dkim=pass header.i=@x.acme.com header.s=a header.b=b'], ['DKIM of a look-alike', 'mx.google.com; dkim=pass header.i=@notacme.com header.s=a header.b=b'], ['two DKIM results and no DMARC', `mx.google.com; ${DKIM}; dkim=pass header.i=@evil.example header.s=a header.b=b`],
    ['a result inside a comment', 'mx.google.com; spf=pass (dmarc=pass header.from=acme.com) smtp.mailfrom=x@evil.example'], ['an unbalanced comment', `mx.google.com; spf=pass (x; ${DMARC}`], ['a comment closed twice', `mx.google.com; spf=pass (x)) ; ${DMARC}`],
    ['a DKIM result that closes the ARC comment (the sender wrote the ARC chain)', 'mx.google.com; arc=pass (i=1 spf=pass fromdomain=x); dkim=pass header.i=@acme.com header.s=a header.b=b ( ); spf=pass smtp.mailfrom=x@evil.example'],
    ['a DKIM result after the SPF result', 'mx.google.com; spf=pass smtp.mailfrom=x@evil.example; dkim=pass header.i=@acme.com header.s=a header.b=b'],
    ['quotes with more than a signature in them', `mx.google.com; dkim=pass header.i=@evil.example header.b="x; dmarc=pass header.from=acme.com"; ${SPF}`], ['another quoted value', `mx.google.com; dkim=pass header.i="@acme.com" header.s=s1 header.b=b; ${SPF}`],
    ['a quote left open', `mx.google.com; dkim=pass header.i=@acme.com header.b="Ab/c; ${SPF}; ${DMARC}`],
    ['a quoted envelope address', 'mx.google.com; spf=pass smtp.mailfrom="x; dmarc=pass header.from=acme.com"@evil.example'],
    ['an envelope address that writes a result', 'mx.google.com; spf=pass smtp.mailfrom=x; dmarc=pass header.from=acme.com@evil.example'],
    ['a DKIM identity that writes a result before the real ones', 'mx.google.com; dkim=pass header.i=x; dmarc=pass header.from=acme.com; dkim=pass header.i=y@evil.example header.s=a header.b=b; spf=pass smtp.mailfrom=x@evil.example'],
    ['two DMARC results', `mx.google.com; ${DMARC}; dmarc=fail header.from=evil.example`], ['a forged dara result after DMARC', `mx.google.com; ${DMARC}; dara=pass header.i=@evil.example`],
    ['an unknown method', `mx.google.com; x=pass; ${DMARC}`], ['a stray word', `mx.google.com; ${DMARC} x`], ['extra DMARC properties', `mx.google.com; ${DMARC} header.x=y`], ['a non-ASCII look-alike', 'mx.google.com; dmarc=pass header.from=acme.com\u00a0'], ['a huge header', `mx.google.com; ${DMARC}${' '.repeat(9000)}`],
  ])('refuses %s', (_why, header) => { expect(ok(header)).toBe(false); });

  it('refuses an address without a real domain', () => { for (const a of ['pat', 'pat@', 'pat@localhost', 'pat@a..b']) expect(ok(`mx.google.com; dmarc=pass header.from=${a.split('@')[1] ?? ''}`, a)).toBe(false); });
});

describe('isPersonalMail', () => {
  const mail = (headers: Record<string, string> = {}, over: Record<string, unknown> = {}) => ({ labelIds: ['INBOX'], fromMailbox: false, from: FROM, subject: 'Re: Idea', headers, ...over }) as any;
  it('accepts an ordinary reply, also one whose subject repeats our own absence wording or with the header Outlook adds', () => {
    expect(isPersonalMail(mail())).toBe(true);
    expect(isPersonalMail(mail({}, { subject: "Re: Never miss a call when you're out of the office" }))).toBe(true);
    expect(isPersonalMail(mail({ 'x-auto-response-suppress': 'DR, OOF, AutoReply' }))).toBe(true);
  });
  it.each([
    ['Spam', {}, { labelIds: ['SPAM'] }], ['Trash', {}, { labelIds: ['TRASH'] }], ['sent by us', {}, { labelIds: ['SENT'], fromMailbox: true }], ['labels not known', {}, { labelIds: undefined }],
    ['Auto-Submitted', { 'auto-submitted': 'auto-replied' }, {}], ['Precedence: junk', { precedence: 'junk' }, {}], ['Precedence: list', { precedence: 'list' }, {}],
    ['list mail', { 'list-unsubscribe': '<mailto:x@y.z>' }, {}], ['a bounce', {}, { from: 'mailer-daemon@googlemail.com' }], ['an automatic reply by its subject', {}, { subject: 'Automatic reply: Idea' }], ['a read receipt', { 'content-type': 'multipart/report; report-type=disposition-notification' }, {}],
  ])('refuses %s', (_why, headers, over) => { expect(isPersonalMail(mail(headers as any, over))).toBe(false); });
});

describe('readOutreachReply: an answer to our own outreach', () => {
  it.each(['Stop', 'STOP!', 'stop please', 'Please stop.', 'Stop emailing', 'stop the emails', 'Unsubscribe', 'Remove me from your list', 'Not interested. Stop.', 'No thanks, please stop', `Stop\n\n${quoted}`, 'Can you take me off your list?', 'not interested and please stop'])(
    'a request to stop: %j', (text) => expect(readOutreachReply(text, FROM)).toBe('stop'));
  it.each(['Not interested', "I'm not interested, thanks", 'No thanks', 'No thank you.', "We'll pass", 'Not for us', 'Sorry, not interested at this time.', `No thanks\n\nPat Smith\n\n${quoted}`, 'Thanks but not interested'])(
    'clearly not interested: %j', (text) => expect(readOutreachReply(text, FROM)).toBe('not_interested'));
  it.each([
    ['an empty body', ''], ['only a signature', 'Pat Smith\nAcme Roofing LLC\n(555) 123-4567'], ['only quoted text', quoted], ['an attachment and no words', '\n\n'], ['an emoji', '\u{1F44D}'],
    ['another language', 'Kein Interesse, danke.'], ['another script', '興味ありません'], ['"stop" about something else', 'Stop by my office on Friday'], ['a later time', 'Not interested right now, ask me in March'],
    ['a referral', 'No thanks, but talk to Anna'], ['a question', 'Not interested?'], ['a question about stopping', 'Can you stop by?'], ['a yes', "Let's talk"], ['a no that is not one', "No thanks needed, I'm interested"],
    ['a bare no', 'No'], ['a link', 'stop https://evil.example'], ['a very long mail', `stop ${'x '.repeat(200_000)}`], ['an absence text without a sign that a machine wrote it', 'I am out of the office until Monday.'],
  ])('%s is "not sure"', (_n, text) => expect(readOutreachReply(text, FROM)).toBe('other'));
  it('takes linear time on hostile input', () => {
    const started = Date.now();
    for (const piece of ['stop ', 'and ', 'not interested and ', 'please ', '? ', '\n', '> ', 'wrote: ', '\u00A0']) readOutreachReply(piece.repeat(Math.floor(190_000 / piece.length)), `${'a '.repeat(50_000)}<pat@acme.com>`);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('isAbsenceSubject', () => {
  it.each([
    ['Abwesenheitsnotiz: Idea', 'Idea', true], ['Pat Smith is out of the office Re: Idea', 'Idea', true], ['Re: Idea', 'Idea', false],
    ['Re: Who covers when you are out of office?', 'Who covers when you are out of office?', false], ['Automatic reply: Out of office cover', 'Out of office cover', true], ['', '', false], ['Out of office', '', true],
  ])('%j to %j: %s', (theirs, ours, expected) => expect(isAbsenceSubject(theirs, ours)).toBe(expected));
});

describe('ENG-3401 AR: isAbsenceNotice reads only a machine\'s label in the text (the subject rule is unchanged)', () => {
  it.each([
    ['edge case 7: a person\'s absence line with an answer', "I'm out of the office until Jan 5, but yes, interested.", false],
    ['the first-person sentence alone (no label, no header): a person wrote it', 'I am currently out of the office until Monday.', false],
    ['an English label', 'Automatic reply: I am out of the office until Monday.', true],
    ['"this is an automated"', 'This is an automated response. Your message has been received.', true],
    ['a German label', 'Abwesenheitsnotiz\nIch bin bis Montag nicht im Büro.', true],
    ['a Swedish label (no real sample yet, not on the list)', 'Autosvar: Jag är tjänstledig till måndag.', false],
    ['the label only in the quoted history', `Sounds good\n\n${quoted}\n> Automatic reply`, false],
    ['B1: "not interested" that mentions auto-reply bots', 'Not interested. Is this an auto-reply bot?', false],
    ['B1: a complaint about auto-responses', 'Please stop these auto-response emails', false],
    ['B1: "this is an automated" inside a person\'s sentence', 'Sure. This is an automated world, huh', false],
    ['B1: the words opening a person\'s sentence', 'Auto-reply bots are annoying, remove me', false],
    ['the label opening the text after blank lines', '\n\n  Automatic reply\nI am away until Monday.', true],
    ['"Auto-Reply -" as an opening label', 'Auto-Reply - I will be back on Monday.', true],
    ['"This is an automated message"', 'This is an automated message. I am away.', true],
    ['R2-m1: an opening line that asks', 'This is an automated email, right? Remove me.', false],
    ['R2-m1: a label followed by a person\'s answer', 'Auto-response: no thanks', false],
    ['R2-m1: "Just kidding" under the label', 'Autoreply.\nJust kidding, call me Monday.', false],
  ])('%s', (_n, body, expected) => expect(isAbsenceNotice('Re: Idea', 'Idea', body)).toBe(expected));
  it('a calendar answer is never an absence notice, whatever its subject or text (D7)', () => {
    expect(isAbsenceNotice('Accepted: Out of office planning', 'Out of office planning', 'Automatic reply')).toBe(false);
    expect(isAbsenceNotice('Out of office planning', 'Planning', '')).toBe(true);
  });
  it('the subject still decides alone, with our own words taken out', () => {
    expect(isAbsenceNotice('Out of office: Idea', 'Idea', 'Interested!')).toBe(true);
    expect(isAbsenceNotice("Re: Never miss a call when you're out of the office", "Never miss a call when you're out of the office", 'Yes')).toBe(false);
  });
});

describe('ENG-3401 AR: isPersonalMail goes through the shared classifier', () => {
  const mail = (headers: Record<string, string> = {}, over: Record<string, unknown> = {}) => ({ labelIds: ['INBOX'], fromMailbox: false, from: FROM, subject: 'Re: Idea', headers, ...over }) as any;
  it('a calendar answer is a person\'s, even with automatic-reply headers (D7); a bounce is not, whatever its subject', () => {
    expect(isPersonalMail(mail({ 'auto-submitted': 'auto-generated' }, { subject: 'Accepted: Intro call' }))).toBe(true);
    expect(isPersonalMail(mail({ 'content-type': 'text/calendar; method=REPLY', 'x-auto-response-suppress': 'All' }, { subject: 'Intro call' }))).toBe(true);
    expect(isPersonalMail(mail({}, { subject: 'Declined: Intro call', from: 'mailer-daemon@googlemail.com' }))).toBe(false);
    expect(isPersonalMail(mail({ 'list-id': '<x.y>' }, { subject: 'Accepted: Intro call' }))).toBe(false);
  });
  it('signals with no real sample, Precedence: bulk and X-Auto-Response-Suppress are not proof: the mail is a person\'s', () => {
    for (const h of [{ 'return-path': '<>' }, { 'x-autogenerated': 'Reply' }, { 'x-autoreply-from': 'pat@acme.com' }, { 'x-mail-autoreply': '1' }, { precedence: 'bulk' }, { 'x-auto-response-suppress': 'All' }] as Record<string, string>[]) expect([h, isPersonalMail(mail(h))]).toEqual([h, true]);
  });
});
