/**
 * ENG-3401 (B1-M): the owner email about held leads (draft wording, design v2.4 PR 2 "Owner email"; pending the owner's approval). Pins the texts so a change is
 * deliberate, and checks the label rules (never an opaque account id).
 */
import {
  FALLBACK_MAILBOX_LABEL, LINKEDIN_LABEL, MAILBOX_HOLD_EMAIL_FOOTER, labelFromAccountRecord, mailboxHoldEmail, mailboxHoldLine, mailboxHoldSubject, mailboxLabel, sequenceNameList,
} from '../services/mailboxHoldWording';

const gmail = (cls: any, label = 'owner@acme.com') => ({ cls, provider: 'gmail' as const, label });

describe('labels', () => {
  it('a mailbox is named by the address on its connected-account record, else "your connected mailbox"', () => {
    expect(labelFromAccountRecord({ config: { email: 'owner@acme.com' } })).toBe('owner@acme.com');
    expect(labelFromAccountRecord({ account_name: ' sales@acme.com ' })).toBe('sales@acme.com');
    for (const bad of [null, undefined, {}, { config: { email: 'AAMkAGI2TG93AAA=' } }, { config: { email: 'a b@x.com' } }, { config: { email: `${'a'.repeat(120)}@x.com` } },
      { config: { email: '<evil@x.com>' } }, { config: { email: 42 } }, { account_name: 'Owner Name' }]) {
      expect(labelFromAccountRecord(bad as any)).toBe(FALLBACK_MAILBOX_LABEL);
    }
    expect(FALLBACK_MAILBOX_LABEL).toBe('your connected mailbox');
  });
  it('before the lookup: LinkedIn has its own label; a mailbox the fallback (never the account id)', () => {
    expect(mailboxLabel('linkedin')).toBe(LINKEDIN_LABEL);
    expect(mailboxLabel('outlook')).toBe(FALLBACK_MAILBOX_LABEL);
  });
});

describe('the paragraph per class (no lead count)', () => {
  it.each([
    ['disconnected', gmail('disconnected'),
      'Leads in "Q1" that were emailed from owner@acme.com are on hold because we can\'t read owner@acme.com. It needs reconnecting, it was connected without permission to read mail, or the mailbox can\'t be reached. Nothing is sent to them until we can read it: open Settings > Connected accounts and reconnect owner@acme.com.'],
    ['busy', gmail('busy'),
      'Leads in "Q1" that were emailed from owner@acme.com have been on hold for over a day; the latest problem is that owner@acme.com\'s provider keeps failing when we check for replies. Nothing is sent to them. We keep trying; if it doesn\'t clear, you can end the sequence for them on the sequence page.'],
    ['unknown (same text as busy)', gmail('unknown'),
      'Leads in "Q1" that were emailed from owner@acme.com have been on hold for over a day; the latest problem is that owner@acme.com\'s provider keeps failing when we check for replies. Nothing is sent to them. We keep trying; if it doesn\'t clear, you can end the sequence for them on the sequence page.'],
    ['message', gmail('message'),
      'Some leads in "Q1" have been on hold for over a day because an email we sent them can\'t be checked for a reply (it was deleted, or a delivery notice can\'t be read). Nothing more is sent to them. You can end the sequence for them on the sequence page.'],
    ['LinkedIn account', { cls: 'busy', provider: 'linkedin', label: LINKEDIN_LABEL },
      'Leads in "Q1" have been on hold for over a day because we can\'t read your LinkedIn Outreach account. Nothing is sent to them. Reconnect LinkedIn Outreach in Settings > Connected accounts.'],
    ['LinkedIn conversation', { cls: 'message', provider: 'linkedin', label: LINKEDIN_LABEL },
      'Some leads in "Q1" have been on hold for over a day because we can\'t read your LinkedIn conversation with them. Nothing more is sent to them. You can end the sequence for them on the sequence page.'],
    ['our reply record', { cls: 'reply_record_unavailable', provider: 'none', label: FALLBACK_MAILBOX_LABEL },
      'Leads in "Q1" have been on hold for over a day because of a problem on our side checking our record of replies. Nothing is sent to them. We\'ve been alerted; you don\'t need to do anything.'],
  ])('%s', (_l, hold, text) => {
    expect(mailboxHoldLine('Q1', hold as any)).toBe(text);
    expect(text).not.toMatch(/\d+ leads?/); // no count: a first count is too low
  });

  it('the footer', () => {
    expect(MAILBOX_HOLD_EMAIL_FOOTER).toBe('We email you once about each problem, and at most once a week about the same problem.');
  });
});

describe('subject and email (one paragraph per problem, naming every sequence it holds leads in)', () => {
  const one = (name: string, hold: any) => ({ hold, sequenceNames: [name] });
  it('one sequence naming its mailbox; several sequences on several mailboxes (the design\'s two)', () => {
    expect(mailboxHoldSubject([one('Q1', gmail('disconnected'))])).toBe('Your sequence "Q1" is waiting: we can\'t check owner@acme.com for replies');
    expect(mailboxHoldSubject([one('Q1', gmail('busy')), one('Q2', gmail('disconnected', 'b@acme.com'))]))
      .toBe('2 of your sequences are waiting: we can\'t check your mailboxes for replies');
  });
  it('not in the design (flagged for the owner): no mailbox to name; several mailboxes in one sequence; several sequences on one mailbox, or naming none', () => {
    expect(mailboxHoldSubject([one('Q1', { cls: 'reply_record_unavailable', provider: 'none', label: FALLBACK_MAILBOX_LABEL }), one('Q1', gmail('message'))]))
      .toBe('Your sequence "Q1" is waiting: we can\'t check some leads for replies');
    expect(mailboxHoldSubject([one('Q1', gmail('busy')), one('Q1', gmail('disconnected', 'b@acme.com'))]))
      .toBe('Your sequence "Q1" is waiting: we can\'t check your mailboxes for replies');
    expect(mailboxHoldSubject([{ hold: gmail('disconnected'), sequenceNames: ['Q1', 'Q2', 'Q3'] }]))
      .toBe('3 of your sequences are waiting: we can\'t check owner@acme.com for replies');
    expect(mailboxHoldSubject([one('Q1', gmail('message')), one('Q2', { cls: 'reply_record_unavailable', provider: 'none', label: FALLBACK_MAILBOX_LABEL })]))
      .toBe('2 of your sequences are waiting: we can\'t check some leads for replies');
  });
  // Live test, 2026-12-20: an email about a mailbox problem and a one-message problem on ANOTHER mailbox named only the first mailbox.
  it('a mailbox is named only when it is the only mailbox the email is about', () => {
    expect(mailboxHoldSubject([one('Q1', gmail('busy', 'mbx2@acme.com')), one('Q2', gmail('message', 'mbx3@acme.com'))]))
      .toBe('2 of your sequences are waiting: we can\'t check your mailboxes for replies');
    expect(mailboxHoldSubject([one('Q1', gmail('disconnected', 'mbx2@acme.com')), one('Q1', gmail('message', 'mbx3@acme.com'))]))
      .toBe('Your sequence "Q1" is waiting: we can\'t check your mailboxes for replies');
    // the same mailbox, our reply record, or a send whose mailbox is not known: still the one mailbox
    expect(mailboxHoldSubject([one('Q1', gmail('busy', 'mbx2@acme.com')), one('Q2', gmail('message', 'mbx2@acme.com'))]))
      .toBe('2 of your sequences are waiting: we can\'t check mbx2@acme.com for replies');
    expect(mailboxHoldSubject([
      one('Q1', gmail('disconnected', 'mbx2@acme.com')), one('Q1', { cls: 'reply_record_unavailable', provider: 'none', label: FALLBACK_MAILBOX_LABEL }),
      one('Q1', gmail('message', FALLBACK_MAILBOX_LABEL)),
    ])).toBe('Your sequence "Q1" is waiting: we can\'t check mbx2@acme.com for replies');
    // one-message problems on two mailboxes and nothing else: no mailbox is named, as before
    expect(mailboxHoldSubject([one('Q1', gmail('message', 'mbx2@acme.com')), one('Q2', gmail('message', 'mbx3@acme.com'))]))
      .toBe('2 of your sequences are waiting: we can\'t check some leads for replies');
    // a LinkedIn account and a mailbox are two
    expect(mailboxHoldSubject([one('Q1', gmail('disconnected', 'mbx2@acme.com')), one('Q1', { cls: 'message', provider: 'linkedin', label: LINKEDIN_LABEL })]))
      .toBe('Your sequence "Q1" is waiting: we can\'t check your mailboxes for replies');
  });

  it('one problem in three sequences is one paragraph naming the three; past five, "and N more sequences" (not in the design)', () => {
    const { paragraphs } = mailboxHoldEmail([{ hold: gmail('disconnected'), sequenceNames: ['Q1', 'Q2', 'Q3'] }]);
    expect(paragraphs[0]).toMatch(/^Leads in "Q1", "Q2" and "Q3" that were emailed from owner@acme\.com are on hold/);
    expect(sequenceNameList(['A', 'B'])).toBe('"A" and "B"');
    expect(sequenceNameList(['A', 'A'])).toBe('"A"');
    expect(sequenceNameList(['A', 'B', 'C', 'D', 'E', 'F', 'G'])).toBe('"A", "B", "C", "D", "E" and 2 more sequences');
  });
  it('two problems with one text are said once; the footer ends the email', () => {
    const { paragraphs } = mailboxHoldEmail([one('Q1', gmail('busy')), one('Q1', gmail('unknown')), one('Q1', gmail('message'))]);
    expect(paragraphs).toHaveLength(3);
    expect(paragraphs[2]).toBe(MAILBOX_HOLD_EMAIL_FOOTER);
  });
});
