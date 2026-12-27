/**
 * Call list export, the pure rules: status per person, merging copies of a person, plain validation words, send counting, and the CSV itself (formula
 * injection, unicode, quoting). Acceptance criteria of the call list feature; no mocks.
 */
import {
  PeopleBook, buildCsvFiles, combineValidation, countSends, csvCell, decideStatus, leadValidation, summarizeEnrollment, NOTE_NOT_IN_CRM,
  DELETED_SEQUENCE_NAME, CALL_LIST_COLUMNS, DO_NOT_CONTACT_COLUMNS, dayWriter, knownTimeZone, isBounceMark, linkedInKey, phoneKey, emailKey, recipientAddresses,
  TEAMMATE_SEQUENCE_NAME,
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
  it.each(['=HYPERLINK("http://x")', '@SUM(A1)', '\t=1', '\r=1', '   =cmd', '+cmd|"/c calc"!A0', '-1+cmd', '+1 415 555 0100 =x', '\t+1 415 555 0100',
    '+' + '1'.repeat(60), '-HYPERLINK("x")', '+1 ext=2', '+1+x1', '+1+EXT1', '-1+x1', '+(1)x1', '+0x1', '-2+3', '-415 555 0100', '+1 415+555', '+12345 x1', '+12345 ext1', '+1.415.555.0100 x 12', '+1 415 555 0100 ext. 7'])('prefixes %j with an apostrophe', (v) => {
    expect(csvCell(v).startsWith(`"'`)).toBe(true);
  });
  it.each(['+1 415 555 0100', '+44 (20) 7946-0000', '(415) 555-0100', ' +1 415 555 0100 ', '+1-415-555-0100', '(415) 555-0100 x 12', '415 555 0100 ext. 7'])(
    'passes the phone-shaped value %j through unchanged, so a dialer can import it', (v) => {
      expect(csvCell(v)).toBe(`"${v}"`);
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
  it('people with no address, LinkedIn or phone are never merged with each other; with the same phone (one number to call) they are', () => {
    const book = new PeopleBook();
    book.addLead(lead({ email: '', linkedin: '', phone: '', leadId: 'a' }), 'A');
    book.addLead(lead({ email: '', linkedin: '', phone: '', leadId: 'b' }), 'A');
    expect(book.size).toBe(2);
    const same = new PeopleBook();
    same.addLead(lead({ email: '', linkedin: '', leadId: 'a' }), 'A');
    same.addLead(lead({ email: '', linkedin: '', leadId: 'b' }), 'A');
    expect(same.size).toBe(1);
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

  it('emails we have a record of: enrollment sends plus sent-email records by provider id, each counted once; agent-logged engagements are not read', () => {
    const { p } = personOf(lead({ engagements: [
      { eventType: 'custom.email_sent', createdAt: '2026-10-01T10:00:00.000Z' },            // nothing writes these: not a source any more
      { eventType: 'status.changed', eventData: { to: 'contacted' }, createdAt: '2026-11-01T00:00:00.000Z' }, // a pipeline label, not an email
    ] }));
    // m1 and m2 are the sequence's own sends (also in the record); m3 is a direct send; the id-less record cannot be told apart from a sequence send.
    p.ledger.push({ own: true, at: Date.parse('2026-12-10T10:00:00.000Z'), id: 'm2' }, { own: true, at: Date.parse('2026-12-01T10:00:00.000Z'), id: 'm1' },
      { own: true, at: Date.parse('2026-12-12T09:00:00.000Z'), id: 'm3' }, { own: true, at: Date.parse('2026-12-11T09:00:00.000Z') });
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'completed', exitReason: 'completed', emailSends: [{ messageId: 'm1' }, { messageId: 'm2' }], lastEmailSentAt: '2026-12-10T10:00:01.000Z' }, { name: 'Q1', steps: [] }));
    expect(countSends(p)).toEqual({ count: 3, last: Date.parse('2026-12-12T09:00:00.000Z') });
    const s = decideStatus(p);
    expect(s.status).toBe('Emailed – last 2026-12-12, 3 emails');
    expect(s.emailsSent).toBe(3);
  });

  it('two sends minutes apart are two emails (no time window merges them)', () => {
    const { p } = personOf(lead());
    p.ledger.push({ own: true, at: Date.parse('2026-12-10T10:00:00.000Z'), id: 'a' }, { own: true, at: Date.parse('2026-12-10T10:02:00.000Z'), id: 'b' });
    expect(countSends(p).count).toBe(2);
  });

  it('a sequence send older than the record of individual emails: emailed, with the date and no count (never "Not emailed")', () => {
    const { p } = personOf(lead());
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'exited', exitReason: 'manual', lastEmailSentAt: '2026-09-02T08:00:00.000Z' }, null));
    const s = decideStatus(p);
    expect(s.status).toBe('Emailed – last 2026-09-02');
    expect(s.emailsSent).toBe(0);
    expect(buildCsvFiles([p]).callList).toContain('"Emailed – last 2026-09-02","2026-09-02",""');
  });

  it('the column says the count is what we have a record of', () => {
    expect(CALL_LIST_COLUMNS).toContain('Emails we have a record of');
  });

  it('replied, with the classification from the reply stop', () => {
    const { p } = personOf(lead());
    p.stop = { at: Date.parse('2026-12-12T15:00:00.000Z'), kind: 'not_interested' };
    expect(decideStatus(p).status).toBe('Replied – 2026-12-12, Not interested');
  });

  describe('engagement exits: reply or open/click', () => {
    const mixed = { exitConditions: { onEmailEngagement: ['opened', 'replied'] } };
    const replyOnlySeq = { exitConditions: { onEmailEngagement: ['replied'] } };
    const exit = (over: Record<string, any> = {}) => ({ sequenceId: 's1', status: 'exited', exitReason: 'engagement', completedAt: '2026-12-05T00:00:00.000Z', ...over });

    it('an exit that recorded a reply cause is a reply, even in a sequence that also stops on opens', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit({ exitCause: { cause: 'reply', at: '2026-12-04T18:00:00.000Z' } }), mixed));
      expect(decideStatus(p)).toMatchObject({ category: 'replied', status: 'Replied – 2026-12-04, Replied', reply: 'Replied' });
    });
    it('an older exit with no cause is a reply when the sequence stops on replies alone', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit(), replyOnlySeq));
      expect(decideStatus(p)).toMatchObject({ category: 'replied', status: 'Replied – 2026-12-05, Replied' });
    });
    it('otherwise it is "Replied or engaged", never hidden and never called a reply', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit(), mixed));
      const s = decideStatus(p);
      expect(s).toMatchObject({ category: 'replied', status: 'Replied or engaged – 2026-12-05', reply: 'Replied or engaged' });
      expect(s.notes.join(' ')).toContain('a reply, an open or a click');
    });
    it('another cause on an engagement exit (not a reply) is still only "Replied or engaged" in a mixed sequence', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit({ exitCause: { cause: 'reply_check_unavailable', at: '2026-12-05T00:00:00.000Z' } }), mixed));
      expect(decideStatus(p).reply).toBe('Replied or engaged');
    });
    it('a real reply elsewhere wins over "Replied or engaged"', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit({ completedAt: '2026-12-09T00:00:00.000Z' }), mixed));
      p.stop = { at: Date.parse('2026-12-01T00:00:00.000Z'), kind: 'not_interested' };
      expect(decideStatus(p).status).toBe('Replied – 2026-12-01, Not interested');
    });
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

describe('account-wide do-not-contact (the check every send uses)', () => {
  it('opted out in another list: do-not-contact file, with that reason', () => {
    const { book, p } = personOf(lead());
    p.verdict = { optedOut: true, bounced: false, unsure: false };
    expect(decideStatus(p)).toMatchObject({ category: 'opted_out', optOutReason: 'Opted out or marked do not contact in another list' });
    expect(buildCsvFiles(book.all())).toMatchObject({ callListRows: 0, doNotContactRows: 1 });
  });
  it('the reason of a copy read here wins over the account-wide one', () => {
    const { p } = personOf(lead({ contactStatus: 'do-not-contact', contactStatusReason: 'complained', contactStatusUpdatedAt: '2026-12-01T00:00:00.000Z' }));
    p.verdict = { optedOut: true, bounced: false, unsure: false };
    expect(decideStatus(p).optOutReason).toBe('Spam complaint');
  });
  it('bounced in another list: stays on the call list as bounced (the phone may still work)', () => {
    const { book, p } = personOf(lead());
    p.verdict = { optedOut: false, bounced: true, unsure: false };
    expect(decideStatus(p)).toMatchObject({ category: 'bounced', status: 'Bounced – do not email' });
    expect(buildCsvFiles(book.all()).callListRows).toBe(1);
  });
  it('an undeliverable mark here is not turned into a bounce by the account-wide check', () => {
    const { p } = personOf(lead({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusNote: 'Email undeliverable' }));
    p.verdict = { optedOut: false, bounced: true, unsure: false };
    expect(decideStatus(p).status).toBe('Do not email – address undeliverable');
  });
  it('unsure (too many contacts share the address): do-not-contact file, with a note saying why', () => {
    const { p } = personOf(lead());
    p.verdict = { optedOut: false, bounced: false, unsure: true };
    const s = decideStatus(p);
    expect(s).toMatchObject({ category: 'opted_out', optOutReason: 'Could not be checked against your do-not-contact records' });
    expect(s.optOutNote).toContain('kept off the call list to be safe');
  });
});

describe('an email unsubscribe also keeps the person off the call list, and the file says so', () => {
  it('the do-not-contact file has a Notes column explaining it is an email opt-out', () => {
    const { book } = personOf(lead({ contactStatus: 'unsubscribed', contactStatusReason: 'opted-out' }));
    const text = buildCsvFiles(book.all()).doNotContact;
    expect(text.slice(1).split('\r\n')[0]).toBe(DO_NOT_CONTACT_COLUMNS.map((c) => `"${c}"`).join(','));
    expect(text).toContain('Unsubscribed from email. That is not a phone opt-out');
  });
  it('other reasons get no such note', () => {
    const { p } = personOf(lead({ contactStatus: 'do-not-contact', contactStatusReason: 'complained' }));
    expect(decideStatus(p).optOutNote).toBe('');
  });
});

describe('dates in the caller\'s time zone', () => {
  const evening = '2026-12-10T03:30:00.000Z'; // 9 Dec, 19:30 in Los Angeles; 10 Dec, 09:00 in Kolkata
  it('writes dates in the zone given', () => {
    expect(dayWriter({ timeZone: 'America/Los_Angeles' })(Date.parse(evening))).toBe('2026-12-09');
    expect(dayWriter({ timeZone: 'Asia/Kolkata' })(Date.parse(evening))).toBe('2026-12-10');
    expect(dayWriter()(Date.parse(evening))).toBe('2026-12-10');
  });
  it('an unknown zone falls back to UTC', () => {
    expect(knownTimeZone('Mars/Olympus')).toBeUndefined();
    expect(knownTimeZone(42)).toBeUndefined();
    expect(knownTimeZone('America/New_York')).toBe('America/New_York');
    expect(dayWriter({ timeZone: 'Mars/Olympus' })(Date.parse(evening))).toBe('2026-12-10');
  });
  it('every date column of a row follows the zone', () => {
    const { p } = personOf(lead());
    p.enrollments.push(summarizeEnrollment({ sequenceId: 's1', status: 'active', currentStep: 1, nextSendAt: '2026-12-24T04:00:00.000Z', emailSends: [{ messageId: 'm' }], lastEmailSentAt: evening }, { steps: [{ channel: 'email' }, { channel: 'email' }] }));
    const s = decideStatus(p, { timeZone: 'America/Los_Angeles' });
    expect(s).toMatchObject({ status: 'Emailed – last 2026-12-09, 1 email', lastEmailed: '2026-12-09', nextScheduled: '2026-12-23' });
  });
});

describe('review round 1 (model)', () => {
  it('B1: unsubscribed with a stale "bounced" reason is an opt-out; do-not-contact + bounced is a bounce', () => {
    expect(decideStatus(personOf(lead({ contactStatus: 'unsubscribed', contactStatusReason: 'bounced' })).p)).toMatchObject({ category: 'opted_out', optOutReason: 'Unsubscribed' });
    expect(decideStatus(personOf(lead({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' })).p).category).toBe('bounced');
    expect(isBounceMark({ contactStatus: 'unsubscribed', contactStatusReason: 'bounced' })).toBe(false);
  });

  describe('S1: merging copies of a person', () => {
    it('two copies with no email and the same LinkedIn profile (any URL form) are one person', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: '', linkedin: 'https://www.linkedin.com/in/ana-d/' }), 'A');
      book.addLead(lead({ email: '', linkedin: 'http://uk.linkedin.com/in/Ana-D?trk=1' }), 'B');
      expect(book.size).toBe(1);
    });
    it('an email copy and a LinkedIn-only copy merge, in either order, and the opt-out reaches the row', () => {
      for (const order of [0, 1]) {
        const book = new PeopleBook();
        const optedOut = lead({ email: 'ana@acme.io', linkedin: 'linkedin.com/in/ana', contactStatus: 'unsubscribed' });
        const noEmail = lead({ email: '', linkedin: 'https://linkedin.com/in/ana/', phone: '+1 212 555 0100' });
        for (const l of order ? [noEmail, optedOut] : [optedOut, noEmail]) book.addLead(l, 'A');
        expect(book.size).toBe(1);
        expect(decideStatus(book.all()[0]).category).toBe('opted_out');
        expect(book.get('e:ana@acme.io')).toBe(book.all()[0]);
      }
    });
    it('two emails sharing a LinkedIn profile are one person with both addresses', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: 'ana@acme.io', linkedin: 'linkedin.com/in/ana' }), 'A');
      book.addLead(lead({ email: 'ana@home.io', linkedin: 'linkedin.com/in/ana' }), 'B');
      expect(book.all()[0].emails).toEqual(['ana@acme.io', 'ana@home.io']);
    });
    it('a phone-only copy joins the person with that number, in either order (formatting and country code ignored)', () => {
      for (const order of [0, 1]) {
        const book = new PeopleBook();
        const withEmail = lead({ email: 'bo@acme.io', linkedin: '', phone: '+1 (415) 555-0199' });
        const phoneOnly = lead({ email: '', linkedin: '', phone: '415.555.0199', contactStatus: 'unsubscribed' });
        for (const l of order ? [phoneOnly, withEmail] : [withEmail, phoneOnly]) book.addLead(l, 'A');
        expect(book.size).toBe(1);
        expect(decideStatus(book.all()[0]).category).toBe('opted_out');
      }
    });
    it('two people with different addresses sharing a phone (a switchboard) are never merged', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: 'a@acme.io', linkedin: '', phone: '+1 415 555 0100' }), 'A');
      book.addLead(lead({ email: 'b@acme.io', linkedin: '', phone: '+1 415 555 0100' }), 'A');
      expect(book.size).toBe(2);
    });
    it('copies with nothing to match on stay separate', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: '', linkedin: '', phone: '', leadId: 'x' }), 'A');
      book.addLead(lead({ email: '', linkedin: '', phone: '', leadId: 'y' }), 'A');
      expect(book.size).toBe(2);
    });
    it('keys: LinkedIn and phone normal forms, and the stop store\'s address form', () => {
      expect(linkedInKey('https://www.linkedin.com/in/Ana/?x=1')).toBe('in/ana');
      expect(phoneKey('+1 (415) 555-0199 ext. 12')).toBe('4155550199');
      expect(phoneKey('12345')).toBe('');
      expect(emailKey(' <Ana@Acme.io> ')).toBe('ana@acme.io');
      expect(emailKey('Ana <ana@acme.io>')).toBe('');
      expect(recipientAddresses('"Doe, Jane" <J@x.io>, b@y.io; c@z.io')).toEqual(['j@x.io', 'b@y.io', 'c@z.io']);
    });
  });

  describe('S2: exit causes', () => {
    const mixed = { exitConditions: { onEmailEngagement: ['opened', 'replied'] } };
    const opensOnly = { exitConditions: { onEmailEngagement: ['opened', 'clicked'] } };
    const exit = (cause?: Record<string, any>) => ({ sequenceId: 's', status: 'exited', exitReason: 'engagement', completedAt: '2026-12-05T00:00:00.000Z', ...(cause ? { exitCause: cause } : {}) });
    it('reply_rule (on main today) is a reply, labelled from stopKind', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit({ cause: 'reply_rule', at: '2026-12-04T00:00:00.000Z', stopKind: 'not_interested' }), mixed));
      expect(decideStatus(p)).toMatchObject({ category: 'replied', status: 'Replied – 2026-12-04, Not interested' });
    });
    it('a reply cause with stopKind asked_to_stop is an opt-out', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit({ cause: 'reply', at: '2026-12-04T00:00:00.000Z', stopKind: 'asked_to_stop' }), mixed));
      expect(decideStatus(p)).toMatchObject({ category: 'opted_out', optOutReason: 'Asked us to stop' });
    });
    it.each(['open', 'click'])('a recorded %s is not a reply (it stays emailed, with a note)', (cause) => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment({ ...exit({ cause, at: '2026-12-05T00:00:00.000Z' }), emailSends: [{ messageId: 'm' }], lastEmailSentAt: '2026-12-04T00:00:00.000Z' }, mixed));
      const s = decideStatus(p);
      expect(s.category).toBe('emailed');
      expect(s.notes.join(' ')).toContain('opened or clicked');
    });
    it('no cause, and the sequence does not stop on replies at all: not a reply', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit(), opensOnly));
      expect(decideStatus(p).category).not.toBe('replied');
    });
    it('no cause, sequence unknown (deleted): "Replied or engaged"', () => {
      const { p } = personOf(lead());
      p.enrollments.push(summarizeEnrollment(exit(), null));
      expect(decideStatus(p).reply).toBe('Replied or engaged');
    });
  });

  it('S7: a teammate\'s sequence is not named and its sends are not counted, but it still dates the last email', () => {
    const e = summarizeEnrollment({ sequenceId: 's', userId: 'u-mate', status: 'completed', emailSends: [{ messageId: 'm1' }], lastEmailSentAt: '2026-12-03T00:00:00.000Z' }, { name: 'Secret plan' }, 'u-me');
    expect(e.sequenceName).toBe(TEAMMATE_SEQUENCE_NAME);
    const { p } = personOf(lead());
    p.enrollments.push(e);
    expect(decideStatus(p)).toMatchObject({ status: 'Emailed – last 2026-12-03', emailsSent: 0 });
    expect(summarizeEnrollment({ sequenceId: 's', userId: 'u-me' }, { name: 'Mine' }, 'u-me').sequenceName).toBe('Mine');
  });
});

describe('review round 2 (model)', () => {
  it.each(['N/A', 'none', 'https://www.linkedin.com/', 'linkedin.com', 'linkedin.com/in/', 'https://www.linkedin.com/company/acme', 'linkedin.com/school/mit',
    'https://www.linkedin.com/showcase/x', 'https://www.linkedin.com/feed/', 'jane-doe', 'https://example.com/in/jane', '-'])('B1: %j is no LinkedIn identity', (v) => {
    expect(linkedInKey(v)).toBe('');
  });
  it.each([
    ['https://www.linkedin.com/in/Jane-Doe/', 'in/jane-doe'], ['http://uk.linkedin.com/in/jane-doe?trk=x', 'in/jane-doe'], ['linkedin.com/in/jos%C3%A9', 'in/josé'],
    ['https://www.linkedin.com/pub/jane-doe/12/345/678', 'pub/jane-doe/12/345/678'], ['https://www.linkedin.com/sales/lead/ACwAAA123,NAME_SEARCH,abc', 'sales/acwaaa123'],
  ])('B1: %j is the profile %j', (v, key) => { expect(linkedInKey(v)).toBe(key); });
  it('B1: two people with different emails and a company-page LinkedIn are two rows', () => {
    const book = new PeopleBook();
    book.addLead(lead({ email: 'a@acme.io', firstName: 'Alice', linkedin: 'https://www.linkedin.com/company/acme' }), 'A');
    book.addLead(lead({ email: 'b@acme.io', firstName: 'Bob', linkedin: 'https://www.linkedin.com/company/acme' }), 'A');
    expect(book.size).toBe(2);
  });

  it.each([
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'system' }, true],
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }, true],
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'u1', contactStatusNote: 'Email undeliverable' }, true],
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'u1' }, false],
    [{ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'u1', contactStatusNote: 'Hard bounce: mailbox full' }, false],
    [{ contactStatus: 'unsubscribed', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'system' }, false],
  ])('B2: %j is a bounce: %s', (mark, bounce) => {
    expect(isBounceMark(mark)).toBe(bounce);
    expect(decideStatus(personOf(lead(mark)).p).category).toBe(bounce ? 'bounced' : 'opted_out');
  });

  describe('S1: phone-only copies', () => {
    it('join a person with an address only when first and last name match', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: 'carol@x.io', firstName: 'Carol', lastName: 'C', linkedin: '', phone: '+1 800 555 0000' }), 'A');
      book.addLead(lead({ email: '', firstName: 'Dan', lastName: 'D', linkedin: '', phone: '1-800-555-0000' }), 'A');
      book.addLead(lead({ email: '', firstName: 'carol', lastName: 'c', linkedin: '', phone: '800.555.0000' }), 'A');
      expect(book.size).toBe(2);
      expect(book.all().map((p) => p.firstName)).toEqual(['Carol', 'Dan']);
    });
    it('an email copy read later picks up an earlier phone-only copy of the same name, not of another name', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: '', firstName: 'Dan', lastName: 'D', linkedin: '', phone: '1-800-555-0000', contactStatus: 'unsubscribed' }), 'A');
      book.addLead(lead({ email: 'erin@x.io', firstName: 'Erin', lastName: 'E', linkedin: '', phone: '+1 800 555 0000' }), 'A');
      book.addLead(lead({ email: 'dan@x.io', firstName: 'Dan', lastName: 'D', linkedin: '', phone: '+1 800 555 0000' }), 'A');
      expect(book.size).toBe(2);
      const dan = book.get('e:dan@x.io')!;
      expect(decideStatus(dan).category).toBe('opted_out');
      expect(decideStatus(book.get('e:erin@x.io')!).category).not.toBe('opted_out');
    });
    it('two phone-only copies merge when a name is blank or the same, not when the names differ', () => {
      const book = new PeopleBook();
      book.addLead(lead({ email: '', firstName: 'Dan', lastName: 'D', linkedin: '', phone: '1-800-555-0000' }), 'A');
      book.addLead(lead({ email: '', firstName: '', lastName: '', linkedin: '', phone: '1-800-555-0000' }), 'A');
      book.addLead(lead({ email: '', firstName: 'Fay', lastName: 'F', linkedin: '', phone: '1-800-555-0000' }), 'A');
      expect(book.size).toBe(2);
    });
    it('a number shared by many people stays fast (one lookup per copy)', () => {
      const book = new PeopleBook();
      const t = Date.now();
      for (let i = 0; i < 20000; i++) book.addLead(lead({ email: `p${i}@x.io`, firstName: `P${i}`, linkedin: '', phone: '+1 415 555 0100' }), 'A');
      for (let i = 0; i < 2000; i++) book.addLead(lead({ email: '', firstName: `Q${i}`, linkedin: '', phone: '+1 415 555 0100' }), 'A');
      expect(book.size).toBe(22000);
      expect(Date.now() - t).toBeLessThan(5000);
    });
  });
});

describe('review round 3 (model)', () => {
  it.each(['linkedin.com/in/undefined', 'https://www.linkedin.com/in/undefined/', 'linkedin.com/in/null', 'linkedin.com/in/None', 'linkedin.com/in/n-a',
    'linkedin.com/in/na', 'linkedin.com/in/unknown', 'linkedin.com/in/-', 'linkedin.com/in/_', 'linkedin.com/in/%E2%80%8B', 'linkedin.com/in/---', 'linkedin.com/in/%25'])(
    'S2: placeholder slug %j is no LinkedIn identity', (v) => { expect(linkedInKey(v)).toBe(''); });
  it('S2: Alice and Bob with /in/undefined stay two people', () => {
    const book = new PeopleBook();
    book.addLead(lead({ email: 'alice@acme.com', firstName: 'Alice', linkedin: 'https://www.linkedin.com/in/undefined/', contactStatus: 'unsubscribed' }), 'A');
    book.addLead(lead({ email: 'bob@acme.com', firstName: 'Bob', linkedin: 'https://www.linkedin.com/in/undefined/' }), 'A');
    expect(book.size).toBe(2);
    expect(decideStatus(book.get('e:bob@acme.com')!).category).not.toBe('opted_out');
  });
  it('S2: a real slug that contains a placeholder word is still a profile', () => {
    expect(linkedInKey('linkedin.com/in/none-smith')).toBe('in/none-smith');
    expect(linkedInKey('linkedin.com/in/12345')).toBe('in/12345');
  });
  it('S1: a bounce an import copied onto a new copy (the importing user stamped, note "Inherited on import: ...") is still a bounce', () => {
    const mark = { contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'u1',
      contactStatusNote: 'Inherited on import: this email is already marked do-not-contact on another of your leads' };
    expect(isBounceMark(mark)).toBe(true);
    expect(decideStatus(personOf(lead(mark)).p).category).toBe('bounced');
    expect(isBounceMark({ ...mark, contactStatusReason: 'opted-out' })).toBe(false);
  });
  it('N2: the shared-number note checks every phone of an opted-out person', () => {
    const book = new PeopleBook();
    book.addLead(lead({ email: 'z@x.io', firstName: 'Zed', linkedin: '', phone: '555 111 0000', contactStatus: 'unsubscribed' }), 'A');
    book.addLead(lead({ email: 'z@x.io', firstName: 'Zed', linkedin: '', phone: '555 222 0000' }), 'B');
    book.addLead(lead({ email: 'w@x.io', firstName: 'Wes', linkedin: '', phone: '(555) 222-0000' }), 'A');
    const files = buildCsvFiles(book.all());
    expect(files.callListRows).toBe(1);
    expect(files.callList).toContain('also belongs to someone who asked not to be contacted');
  });
});
