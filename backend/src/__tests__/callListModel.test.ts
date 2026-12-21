/**
 * Call list export, the pure rules: status per person, merging copies of a person, plain validation words, send counting, and the CSV itself (formula
 * injection, unicode, quoting). Acceptance criteria of the call list feature; no mocks.
 */
import {
  PeopleBook, buildCsvFiles, combineValidation, countSends, csvCell, decideStatus, leadValidation, summarizeEnrollment, NOTE_NOT_IN_CRM,
  DELETED_SEQUENCE_NAME, CALL_LIST_COLUMNS,
} from '../services/callListExport/callListModel';

const lead = (over: Record<string, any> = {}) => ({
  listId: 'L1', leadId: `lead-${Math.random().toString(36).slice(2)}`, email: 'ana@acme.io', firstName: 'Ana', lastName: 'Diaz', company: 'Acme',
  title: 'CTO', phone: '+1 415 555 0100', linkedin: 'https://linkedin.com/in/ana', ...over,
});

const personOf = (...leads: any[]) => {
  const book = new PeopleBook();
  let p: any;
  for (const l of leads) p = book.addLead(l, l.__list ?? 'List A');
  return { book, p };
};

describe('csvCell: formula injection is neutralised', () => {
  it.each(['=HYPERLINK("http://x")', '+1 415 555 0100', '-2+3', '@SUM(A1)', '\t=1', '\r=1', '   =cmd'])('prefixes %j with an apostrophe', (v) => {
    expect(csvCell(v).startsWith(`"'`)).toBe(true);
  });
  it('leaves ordinary text, dates and numbers alone, and doubles quotes', () => {
    expect(csvCell('Acme "Labs"')).toBe('"Acme ""Labs"""');
    expect(csvCell('2026-12-10')).toBe('"2026-12-10"');
    expect(csvCell(3)).toBe('"3"');
    expect(csvCell(null)).toBe('""');
  });
  it('keeps commas and newlines inside one quoted cell and drops NUL', () => {
    expect(csvCell('a,b\nc\u0000')).toBe('"a,b\nc"');
  });
});

describe('unicode', () => {
  it('writes UTF-8 text with a byte order mark and keeps accents, CJK and emoji intact', () => {
    const { book } = personOf(lead({ firstName: 'José', lastName: 'Müller', company: '株式会社テスト 🚀' }));
    const files = buildCsvFiles(book.all());
    expect(files.callList.charCodeAt(0)).toBe(0xfeff);
    expect(files.callList).toContain('"José","Müller"');
    expect(files.callList).toContain('株式会社テスト 🚀');
    expect(Buffer.from(files.callList, 'utf-8').toString('utf-8')).toBe(files.callList);
  });
});

describe('merging copies of a person (duplicates across lists)', () => {
  it('one row per address, case-insensitive; first non-blank value wins; list names unioned', () => {
    const book = new PeopleBook();
    book.addLead(lead({ email: 'Ana@Acme.io', phone: '', title: '' }), 'List A');
    book.addLead(lead({ listId: 'L2', email: 'ana@acme.io ', phone: '+44 20 7946 0000', title: 'Chief Technology Officer', firstName: 'Anita' }), 'List B');
    expect(book.size).toBe(1);
    const p = book.all()[0];
    expect(p.phone).toBe('+44 20 7946 0000');
    expect(p.title).toBe('Chief Technology Officer');
    expect(p.firstName).toBe('Ana');
    expect(p.lists).toEqual(['List A', 'List B']);
  });
  it('people with no address are never merged with each other', () => {
    const book = new PeopleBook();
    book.addLead(lead({ email: '', linkedin: '', leadId: 'a' }), 'A');
    book.addLead(lead({ email: '', linkedin: '', leadId: 'b' }), 'A');
    expect(book.size).toBe(2);
  });
  it('a do-not-contact mark on any copy makes the person do-not-contact', () => {
    const { p } = personOf(lead(), lead({ listId: 'L2', contactStatus: 'unsubscribed', contactStatusReason: 'opted-out' }));
    expect(decideStatus(p).category).toBe('opted_out');
  });
  it('a lead with no phone stays on the call list', () => {
    const { book } = personOf(lead({ phone: '' }));
    const files = buildCsvFiles(book.all());
    expect(files.callListRows).toBe(1);
  });
});

describe('outreach status', () => {
  it('not emailed when nothing is recorded', () => {
    const { p } = personOf(lead());
    expect(decideStatus(p).status).toBe('Not emailed');
  });

  it('waiting for first email, with the scheduled date', () => {
    const { p } = personOf(lead());
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'active', currentStep: 0, nextSendAt: '2026-12-22T09:00:00.000Z' }, { name: 'Q1', steps: [{ channel: 'email' }] }));
    const s = decideStatus(p);
    expect(s.category).toBe('waiting');
    expect(s.status).toBe('Waiting for first email – scheduled 2026-12-22');
    expect(s.nextScheduled).toBe('2026-12-22');
  });

  it('waiting, on hold, when the due step is held', () => {
    const { p } = personOf(lead());
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'active', currentStep: 0, nextSendAt: '2026-12-22T09:00:00.000Z', heldReason: 'mailbox_unreadable' }, null));
    expect(decideStatus(p).status).toBe('Waiting for first email – on hold');
  });

  it('emailed: last date and count across the ledger, the enrollment and agent-logged sends, without double counting', () => {
    const { p } = personOf(lead({ engagements: [
      { eventType: 'custom.email_sent', createdAt: '2026-10-01T10:00:00.000Z' },            // an old send only an agent logged
      { eventType: 'custom.email_sent', createdAt: '2026-12-10T10:03:00.000Z' },            // the same send as the ledger row below
      { eventType: 'status.changed', eventData: { to: 'contacted' }, createdAt: '2026-11-01T00:00:00.000Z' }, // a pipeline label, not an email
    ] }));
    p.ledger.push({ at: Date.parse('2026-12-10T10:00:00.000Z'), id: 'm2' }, { at: Date.parse('2026-12-01T10:00:00.000Z'), id: 'm1' });
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'completed', exitReason: 'completed', emailSends: [{ messageId: 'm1' }, { messageId: 'm2' }], lastEmailSentAt: '2026-12-10T10:00:01.000Z' }, { name: 'Q1', steps: [] }));
    expect(countSends(p)).toEqual({ count: 3, last: Date.parse('2026-12-10T10:00:00.000Z') });
    const s = decideStatus(p);
    expect(s.status).toBe('Emailed – last 2026-12-10, 3 emails');
    expect(s.emailsSent).toBe(3);
  });

  it('emailed from an older send that only a sequence or only an engagement records', () => {
    const { p } = personOf(lead());
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'exited', exitReason: 'manual', lastEmailSentAt: '2026-09-02T08:00:00.000Z' }, null));
    expect(decideStatus(p).status).toBe('Emailed – last 2026-09-02, 1 email');
  });

  it('replied, with the classification from the reply stop', () => {
    const { p } = personOf(lead());
    p.stop = { at: Date.parse('2026-12-12T15:00:00.000Z'), kind: 'not_interested' };
    expect(decideStatus(p).status).toBe('Replied – 2026-12-12, Not interested');
  });

  it('an engagement exit is a reply only when the sequence exits on replies alone', () => {
    const replyOnly = personOf(lead()).p;
    replyOnly.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'exited', exitReason: 'engagement', completedAt: '2026-12-05T00:00:00.000Z' }, { exitConditions: { onEmailEngagement: ['replied'] } }));
    expect(decideStatus(replyOnly).category).toBe('replied');
    const opens = personOf(lead()).p;
    opens.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'exited', exitReason: 'engagement', completedAt: '2026-12-05T00:00:00.000Z' }, { exitConditions: { onEmailEngagement: ['opened', 'replied'] } }));
    expect(decideStatus(opens).category).not.toBe('replied');
  });

  it('Lemlist interested label and Smartlead reply engagements count', () => {
    const { p } = personOf(lead({ engagements: [
      { eventType: 'email.received', eventData: { source: 'smartlead' }, createdAt: '2026-12-14T00:00:00.000Z' },
      { eventType: 'lemlist.interested', createdAt: '2026-12-13T00:00:00.000Z' },
    ] }));
    expect(decideStatus(p).status).toBe('Replied – 2026-12-14, Interested');
  });

  it('bounced stays on the call list with "do not email"; a soft bounce does not count', () => {
    const { book, p } = personOf(lead({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusNote: 'Email bounced: mailbox full' }));
    expect(decideStatus(p).status).toBe('Bounced – do not email');
    const files = buildCsvFiles(book.all());
    expect(files.callListRows).toBe(1);
    expect(files.doNotContactRows).toBe(0);
    const soft = personOf(lead({ engagements: [{ eventType: 'email.bounced', eventData: { soft: true }, createdAt: '2026-12-01T00:00:00.000Z' }] })).p;
    expect(decideStatus(soft).category).toBe('not_emailed');
  });

  it('the validation auto-mark is shown as undeliverable, not as a bounce', () => {
    const { p } = personOf(lead({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusNote: 'Email undeliverable' }));
    expect(decideStatus(p).status).toBe('Do not email – address undeliverable');
  });

  it.each([
    [{ contactStatus: 'unsubscribed', contactStatusReason: 'opted-out', contactStatusNote: 'please stop, my private note' }, 'Unsubscribed'],
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'complained' }, 'Spam complaint'],
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'admin-flagged' }, 'Marked do not contact'],
    [{ contactStatus: 'do-not-contact' }, 'Marked do not contact'],
    [{ unsubscribedFromGroupEmail: true }, 'Unsubscribed'],
  ])('opted out / do not contact goes to the separate file with a plain reason (%j)', (over, reason) => {
    const { book, p } = personOf(lead(over));
    const s = decideStatus(p);
    expect(s.category).toBe('opted_out');
    expect(s.optOutReason).toBe(reason);
    const files = buildCsvFiles(book.all());
    expect(files.callListRows).toBe(0);
    expect(files.doNotContactRows).toBe(1);
    expect(files.doNotContact).not.toContain('private note');
  });

  it('asked to stop (reply stop, its lead copy, or a reply-rule exit) is opted out', () => {
    const a = personOf(lead()).p; a.stop = { at: 1, kind: 'asked_to_stop' };
    const b = personOf(lead({ outreachStop: { at: '2026-12-01T00:00:00.000Z', kind: 'asked_to_stop' } })).p;
    const c = personOf(lead()).p;
    c.enrollments.push(summarizeEnrollment({ sequenceId: 's', status: 'exited', exitReason: 'replied', exitCause: { cause: 'reply_rule', at: '2026-12-01T00:00:00.000Z', stopKind: 'asked_to_stop' } }, null));
    for (const p of [a, b, c]) expect(decideStatus(p)).toMatchObject({ category: 'opted_out', optOutReason: 'Asked us to stop' });
  });

  it('an unsubscribed enrollment makes the person opted out even when the lead is not marked', () => {
    const { p } = personOf(lead());
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's', status: 'unsubscribed', exitReason: 'unsubscribed', completedAt: '2026-12-02T00:00:00.000Z' }, null));
    expect(decideStatus(p)).toMatchObject({ category: 'opted_out', optOutSince: '2026-12-02' });
  });

  it('a Smartlead-pushed lead with no AgentWeb sends says so (and stays on the list)', () => {
    const { p } = personOf(lead({ system: { smartlead_123: { state: 'pushed', campaignId: 123 } } }));
    const s = decideStatus(p);
    expect(s.category).toBe('not_emailed');
    expect(s.notes.join(' ')).toContain('In a Smartlead campaign');
  });
});

describe('email check words never leak vendor details', () => {
  it.each([
    [{ status: 'deliverable', isCatchAll: false, provider: 'enrich.so', message: 'SMTP ok' }, 'Valid'],
    [{ status: 'deliverable', isCatchAll: true }, 'Valid (catch-all)'],
    [{ status: 'risky' }, 'Risky'],
    [{ status: 'undeliverable', provider: 'enrich.so', message: '550 no such user' }, 'Invalid'],
    [{ status: 'unknown' }, 'Not checked'],
    [undefined, 'Not checked'],
  ])('%j -> %s', (v, word) => {
    expect(leadValidation(lead({ customFields: v ? { email_validation: { email: 'ana@acme.io', ...v } } : {} })).word).toBe(word);
  });
  it('a result for another address (the lead was edited) is "Not checked"', () => {
    expect(leadValidation(lead({ customFields: { email_validation: { email: 'old@acme.io', status: 'deliverable' } } })).word).toBe('Not checked');
  });
  it('the newest dated result wins across copies', () => {
    expect(combineValidation([{ word: 'Invalid', at: 1 }, { word: 'Valid', at: 2 }])).toBe('Valid');
    expect(combineValidation([{ word: 'Valid' }, { word: 'Risky' }])).toBe('Risky');
  });
  it('the CSV holds only the word', () => {
    const { book } = personOf(lead({ customFields: { email_validation: { email: 'ana@acme.io', status: 'undeliverable', provider: 'enrich.so', message: '550 no such user' } } }));
    const csv = buildCsvFiles(book.all()).callList;
    expect(csv).toContain('"Invalid"');
    expect(csv).not.toMatch(/enrich|550/);
  });
});

describe('deleted leads and sequences', () => {
  it('a lead deleted after enrollment is a row from the enrollment address, with a note', () => {
    const book = new PeopleBook();
    const p = book.addMissingLead({ listId: 'L1', leadId: 'gone', leadEmail: 'Gone@Acme.io' }, '');
    const s = decideStatus(p);
    expect(p.email).toBe('Gone@Acme.io');
    expect(s.notes).toContain(NOTE_NOT_IN_CRM);
  });
  it('an enrollment of a deleted sequence is named as such and still counts its sends', () => {
    const e = summarizeEnrollment({ sequenceId: 'gone', status: 'completed', lastEmailSentAt: '2026-12-01T00:00:00.000Z' }, null);
    expect(e.sequenceName).toBe(DELETED_SEQUENCE_NAME);
    const { p } = personOf(lead());
    p.enrollments.push(e);
    expect(decideStatus(p).category).toBe('emailed');
  });
});

describe('columns', () => {
  it('the call list header is the documented one', () => {
    const files = buildCsvFiles([]);
    expect(files.callList.slice(1).split('\r\n')[0]).toBe(CALL_LIST_COLUMNS.map((c) => `"${c}"`).join(','));
  });
});
