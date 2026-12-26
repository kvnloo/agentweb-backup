import { ACTIVITY_SHOWN_MAX, ATTENTION_SHOWN_MAX, buildDigestEmail, COPY } from '../services/replyDigestEmail';
import type { DigestCategory, DigestItem } from '../services/replyDigestCollect';

/** The AgentWeb daily reply digest email: its three parts, escaping of everything a contact or user controls, caps, the empty digest, the stop link. */
const START = Date.parse('2026-12-20T03:30:00Z');
const END = Date.parse('2026-12-21T03:30:00Z');
const item = (over: Partial<DigestItem> = {}, category: DigestCategory = 'replied'): DigestItem => ({
  category, at: '2026-12-20T10:00:00Z', ownerUserId: 'u1', listId: 'L1', leadId: 'D1', listOwnerId: 'u1', leadName: 'Jane Doe', leadEmail: 'jane@acme.com',
  company: 'Acme', sequences: ['Q1 outreach'], mailbox: 'me@agency.com', channel: 'email', snippet: 'Sounds good, call me Tuesday.',
  source: { kind: 'enrollment', enrollment: { enrollmentId: 'e', sequenceId: 's', userId: 'u1', listId: 'L1', leadId: 'D1' } }, ...over,
});
const STOP = 'https://api.agentweb.pro/api/reply-digest/stop?token=abc.def';
const build = (items: DigestItem[], extra: Record<string, unknown> = {}) =>
  buildDigestEmail({ items, periodStart: START, periodEnd: END, timeZone: 'Asia/Kolkata', portalUrl: 'https://app.agentweb.pro', stopUrl: STOP, ...extra });

describe('buildDigestEmail', () => {
  it('has the three parts in order (needs your attention, activity, status) and links each contact', () => {
    const email = build([item(), item({ leadId: 'D2', leadName: 'Bo Bounce' }, 'bounced'), item({ leadId: 'D3', leadName: 'Stan Stop' }, 'asked_to_stop')]);
    expect(email.subject).toBe('AgentWeb daily reply digest: 1 reply needs your attention');
    const t = email.text;
    expect(t.startsWith('AgentWeb daily reply digest\n')).toBe(true);
    expect(t.indexOf('NEEDS YOUR ATTENTION')).toBeLessThan(t.indexOf('ACTIVITY'));
    expect(t.indexOf('ACTIVITY')).toBeLessThan(t.indexOf('STATUS'));
    expect(t).toContain('Jane Doe (Acme): Replied');
    expect(t).toContain('Sequence: Q1 outreach · Mailbox: me@agency.com');
    expect(t).toContain('Bounced (1)');
    expect(t).toContain('Asked to stop (1)');
    expect(t.indexOf('Stan Stop')).toBeGreaterThan(t.indexOf('ACTIVITY'));
    expect(t).toContain('Period: Dec 20, 9:00 AM to Dec 21, 9:00 AM (Asia/Kolkata).');
    expect(t).toContain(COPY.coverage);
    expect(email.html).toContain('href="https://app.agentweb.pro/crm?listId=L1&amp;leadId=D1&amp;openEngagement=1"');
    for (const h of ['Needs your attention', 'Activity', 'Status']) expect(email.html).toContain(`>${h}</h2>`);
  });

  it('a sequence stopped by an open or a click is activity, never counted as a reply needing attention', () => {
    const email = build([item({ leadId: 'D9', leadName: 'Olly Open', snippet: undefined }, 'engaged')]);
    expect(email.subject).toBe('AgentWeb daily reply digest: nothing needs your attention');
    expect(email.text).toContain('Sequence stopped after an open or click (1)');
    expect(email.text.indexOf('Olly Open')).toBeGreaterThan(email.text.indexOf('ACTIVITY'));
  });

  it('no count of emails sent, no internal names', () => {
    const email = build([item()]);
    expect(email.text).not.toMatch(/emails? sent|AgentWeb sent \d|Emma|ENG-|Smartlead push/i);
  });

  it('"replied or engaged" sits under needs your attention, with a line saying it may be either', () => {
    const email = build([item({ snippet: undefined }, 'replied_or_engaged')]);
    expect(email.subject).toBe('AgentWeb daily reply digest: 1 reply needs your attention');
    expect(email.text).toContain('Jane Doe (Acme): Replied or engaged');
    expect(email.text).toContain(COPY.repliedOrEngaged);
    expect(email.text.indexOf('Replied or engaged')).toBeLessThan(email.text.indexOf('ACTIVITY'));
  });

  it('a recipient who may not read the reply text gets the name, tag and link, and a line saying why', () => {
    const email = build([item({ snippet: undefined, snippetHidden: true })]);
    expect(email.text).not.toContain('Sounds good');
    expect(email.text).toContain(COPY.snippetHidden);
    expect(email.text).toContain('Open contact: https://app.agentweb.pro/crm?listId=L1&leadId=D1&openEngagement=1');
  });

  it('escapes HTML in names, companies, sequence names, mailboxes and the reply snippet; the subject carries counts only', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const email = build([item({ leadName: `${evil}"Jane"`, company: `<b>Acme</b>`, sequences: ['<script>x</script>'], mailbox: `a@b.com"><a href=//evil>`, snippet: `Click <a href="hxxps://evil[.]example">here</a> & win` })]);
    expect(email.html).not.toMatch(/<img|<script|<b>Acme|<a href="hxxps|<a href=\/\/evil/);
    expect(email.html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;Jane&quot;');
    expect(email.html).toContain('Click &lt;a href=&quot;hxxps://evil[.]example&quot;&gt;here&lt;/a&gt; &amp; win');
    expect(email.subject).toBe('AgentWeb daily reply digest: 1 reply needs your attention');
    expect(email.subject).not.toContain('Jane');
  });

  it('a name or company that looks like a link is defanged (mail programs would make it one)', () => {
    const email = build([item({ leadName: 'Claim at https://pay.evil.example', company: 'www.evil.example' })]);
    expect(email.text).toContain('Claim at hxxps://pay[.]evil[.]example (www[.]evil[.]example)');
    expect(email.html).not.toContain('https://pay.evil');
  });

  it('a sequence name that looks like a link is defanged too (members and agents type them)', () => {
    const email = build([item({ sequences: ['Promo at evil.example/login'] })]);
    expect(email.text).toContain('Sequence: Promo at evil[.]example/login');
    expect(email.html).not.toContain('evil.example');
  });

  it('a name cannot add lines or reorder text (control, bidi and zero-width characters removed)', () => {
    const email = build([item({ leadName: 'Jane\r\nBcc: x@y.com\u202Egnp.exe\u200B' })]);
    expect(email.text).not.toMatch(/\r|\u202E|\u200B/);
    expect(email.text).toContain('Jane Bcc: x@y[.]com');
  });

  it('a huge day is capped with "and N more" and a link', () => {
    const replies = Array.from({ length: ATTENTION_SHOWN_MAX + 7 }, (_, i) => item({ leadId: `R${i}`, leadName: `Person ${i}` }));
    const bounces = Array.from({ length: ACTIVITY_SHOWN_MAX + 3 }, (_, i) => item({ leadId: `B${i}`, leadName: `Bounce ${i}` }, 'bounced'));
    const email = build([...replies, ...bounces]);
    expect(email.subject).toBe(`AgentWeb daily reply digest: ${ATTENTION_SHOWN_MAX + 7} replies need your attention`);
    expect(email.text).toContain('And 7 more. See them in AgentWeb: https://app.agentweb.pro/crm');
    expect(email.text).toContain('- And 3 more: https://app.agentweb.pro/crm');
    expect(email.text).not.toContain(`Person ${ATTENTION_SHOWN_MAX}`);
    expect((email.html.match(/Open contact in AgentWeb/g) ?? []).length).toBe(ATTENTION_SHOWN_MAX);
  });

  it('an empty period is a short "nothing needs your attention" digest', () => {
    const email = build([]);
    expect(email.subject).toBe('AgentWeb daily reply digest: nothing needs your attention');
    expect(email.text).toContain(COPY.nothingNeedsAttention);
    expect(email.text).toContain(COPY.noActivity);
  });

  it('says when it is late, incomplete, or a test; an unnamed person gets a fixed phrase', () => {
    const email = build([item({ leadName: '', leadEmail: undefined, company: undefined, sequences: [], mailbox: undefined })], { lateFor: START, truncated: true, test: true, stopUrl: undefined });
    expect(email.subject.startsWith('[Test] AgentWeb daily reply digest')).toBe(true);
    expect(email.text).toContain('This digest was due at Dec 20, 9:00 AM (Asia/Kolkata)');
    expect(email.text).toContain(COPY.incomplete);
    expect(email.text).toContain(COPY.test);
    expect(email.text).toContain('A person you emailed: Replied');
    expect(email.text).not.toContain(COPY.stop); // a test digest has no stop link
  });

  it('says when the period will be read again, and when a test copy went to staff (without reply text)', () => {
    const again = build([item()], { truncated: true, readAgain: true });
    expect(again.text).toContain(COPY.incomplete);
    expect(again.text).toContain(COPY.readAgain);
    const staff = build([item({ snippet: undefined })], { test: true, staffCopy: true });
    expect(staff.text).toContain(COPY.staffCopy);
    expect(build([item()]).text).not.toContain(COPY.readAgain);
  });

  it('carries the recipient\'s own stop link, escaped in the HTML', () => {
    const email = build([]);
    expect(email.text).toContain(`${COPY.stop}: ${STOP}`);
    expect(email.html).toContain(`href="${STOP}"`);
  });
});
