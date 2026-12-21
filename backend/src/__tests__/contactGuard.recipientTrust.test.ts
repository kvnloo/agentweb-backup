/** ENG-3401 — what the CRM knows about whether each recipient can receive mail, for addresses that are leads of ours only. */
const mockFind = jest.fn();
const mockListById = jest.fn();
const mockOwners = jest.fn();
jest.mock('../services/db', () => ({
  crmDb: {
    findAllLeadsByEmail: (...a: any[]) => mockFind(...a), getLeadListById: (...a: any[]) => mockListById(...a),
    // One batch per call; the fixtures say who owns each list through mockListById.
    getLeadListOwners: (...a: any[]) => mockOwners(...a),
  },
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'u1' }) },
  orgDb: { getOrgMembers: jest.fn().mockResolvedValue([]) },
}));

import { blockedRecipients, recipientTrust } from '../services/contactGuard';

const lead = (over: Record<string, unknown>) => ({ leadId: 'l', listId: 'list-1', userId: 'u1', ...over });
const valid = (status: string) => ({ customFields: { email_validation: { status } } });

beforeEach(() => {
  mockFind.mockReset();
  // Whose a lead is comes from its list (ENG-3401: never the row's own userId).
  mockListById.mockReset().mockImplementation(async (listId: string) => ({ listId, userId: listId === 'theirs' ? 'someone-else' : 'u1' }));
  mockOwners.mockReset().mockImplementation(async (ids: string[]) => new Map(await Promise.all(ids.map(async (id) => [id, (await mockListById(id))?.userId || undefined] as const))));
});

describe('recipientTrust', () => {
  it('ENG-3401: the lists are read in batches, and a list read once in a call is not read again', async () => {
    mockFind.mockImplementation(async (a: string) => [lead({ listId: `list-${a}` }), lead({ listId: 'shared' })]);
    await recipientTrust(['u1'], 'a@x.com, b@x.com, c@x.com');
    expect(mockOwners.mock.calls.map((c) => [...c[0]].sort())).toEqual([['list-a@x.com', 'shared'], ['list-b@x.com'], ['list-c@x.com']]); // one batch per address
    // The index read hands each page to the filter: one batch per page, whatever the number of rows.
    mockOwners.mockClear();
    mockFind.mockImplementation(async (_a: string, _cap: number, keep: (l: any, page: any[]) => Promise<boolean>) => {
      const page = Array.from({ length: 60 }, (_, i) => lead({ listId: `p${i % 30}` }));
      const kept: any[] = [];
      for (const l of page) if (await keep(l, page)) kept.push(l);
      return kept;
    });
    expect(await recipientTrust(['u1'], 'd@x.com')).toHaveLength(1);
    expect(mockOwners).toHaveBeenCalledTimes(1);
    expect(mockOwners.mock.calls[0][0]).toHaveLength(30);
  });

  it('reports each address that is a lead of ours, by what validation found', async () => {
    mockFind.mockImplementation(async (a: string) => ({
      'a@x.com': [lead(valid('deliverable'))], 'b@x.com': [lead({})], 'c@x.com': [lead(valid('undeliverable'))], 'd@x.com': [lead(valid('risky'))],
    } as any)[a] ?? []);
    expect(await recipientTrust(['u1'], 'a@x.com, b@x.com', 'c@x.com', ['d@x.com'] as any, 'stranger@x.com')).toEqual([
      { address: 'a@x.com', trust: 'deliverable' }, { address: 'b@x.com', trust: 'unvalidated' },
      { address: 'c@x.com', trust: 'undeliverable' }, { address: 'd@x.com', trust: 'risky' },
    ]);
  });

  it('leaves out an address that is only another customer\'s lead', async () => {
    mockFind.mockResolvedValue([lead({ listId: 'theirs', userId: 'someone-else', ...valid('undeliverable') })]);
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([]);
    mockFind.mockResolvedValue([lead({ listId: 'theirs', userId: 'u1', ...valid('undeliverable') })]); // a row claiming to be ours on another customer's list
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([]);
  });

  it('a lead with no owner recorded is resolved through its list', async () => {
    mockFind.mockResolvedValue([{ leadId: 'l', listId: 'list-9', ...valid('deliverable') }]);
    mockListById.mockResolvedValue({ userId: 'u1' });
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([{ address: 'a@x.com', trust: 'deliverable' }]);
  });

  it('one undeliverable copy of an address holds for the address', async () => {
    mockFind.mockResolvedValue([lead(valid('deliverable')), lead({ listId: 'list-2', ...valid('undeliverable') })]);
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([{ address: 'a@x.com', trust: 'undeliverable' }]);
  });

  it('does not guess: an address shared by so many contacts that ours may be missing throws', async () => {
    mockFind.mockResolvedValue(new Array(200).fill(lead({})));
    await expect(recipientTrust(['u1'], 'a@x.com')).rejects.toThrow('too many contacts share this address');
  });

  it("counts only our own contacts: any number of another customer's does not stop us", async () => {
    mockFind.mockResolvedValue([...new Array(500).fill(lead({ listId: 'theirs', userId: 'someone-else', contactStatus: 'unsubscribed' })), lead(valid('deliverable'))]);
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([{ address: 'a@x.com', trust: 'deliverable' }]);
    expect(await blockedRecipients(['u1'], 'a@x.com')).toEqual([]);
    const keep = mockFind.mock.calls[0][2]; // the table read leaves them out before its own row limit applies
    expect([await keep(lead({})), await keep(lead({ listId: 'theirs' }))]).toEqual([true, false]); // whose a row is comes from its list
  });

  it('names no address in what it throws (it is logged)', async () => {
    mockFind.mockResolvedValue(new Array(200).fill(lead({})));
    await expect(recipientTrust(['u1'], 'pat@x.com')).rejects.toThrow(/^(?!.*pat@).*too many contacts/);
  });

  it('does not guess: a recipient too long to read throws', async () => {
    await expect(recipientTrust(['u1'], 'x'.repeat(700))).rejects.toThrow('too long');
  });

  it('names nothing when there is no recipient', async () => {
    expect(await recipientTrust(['u1'], undefined, '')).toEqual([]);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('refuses a recipient with a line break in it (it would add headers the check never sees)', async () => {
    await expect(recipientTrust(['u1'], 'Me <me@ours.com>\r\nBcc: dead@lead.com')).rejects.toThrow('could not be read');
    await expect(recipientTrust(['u1'], ['ok@x.com', 'a@b.com\nBcc: c@d.com'])).rejects.toThrow('could not be read');
  });

  it('refuses a piece that yields no address (a quoted local part the parser cannot read)', async () => {
    await expect(recipientTrust(['u1'], '"dead"@lead.com')).rejects.toThrow('could not be read');
    await expect(recipientTrust(['u1'], 'just a name')).rejects.toThrow('could not be read');
  });

  it('reads a quoted display name with a comma as ONE recipient (it was cut at the comma and refused)', async () => {
    mockFind.mockImplementation(async (a: string) => (a === 'john@acme.com' ? [lead(valid('deliverable'))] : []));
    expect(await recipientTrust(['u1'], '"Doe, John" <john@acme.com>')).toEqual([{ address: 'john@acme.com', trust: 'deliverable' }]);
    expect(await recipientTrust(['u1'], 'Acme, Inc. <john@acme.com>, other@x.com')).toEqual([{ address: 'john@acme.com', trust: 'deliverable' }]);
    expect(await recipientTrust(['u1'], '"A; B" <john@acme.com>; third@x.com')).toEqual([{ address: 'john@acme.com', trust: 'deliverable' }]);
  });

  it('refuses an address with an RFC 5322 comment inside it (it is delivered to the address without the comment)', async () => {
    await expect(recipientTrust(['u1'], 'dead(x)@lead.com')).rejects.toThrow('could not be read');
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], 'john@acme.com (John)')).resolves.toEqual([]); // a comment AFTER the address is fine
  });

  // The structure-aware reading may only ADD addresses and flag what cannot be read: it must never hide one the plain reading finds.
  it.each([
    ['a@x.com ("), dead@lead.com, (") <ok@y.com>', ['a@x.com', 'dead@lead.com', 'ok@y.com']],
    ['a@x.com (<), dead@lead.com, (>) <ok@y.com>', ['a@x.com', 'dead@lead.com', 'ok@y.com']],
    ['Bob <bob@x.com, dead@lead.com, Al <al@y.com>', ['bob@x.com', 'dead@lead.com', 'al@y.com']],
    ['<ok@x.com,dead@lead.com>', ['ok@x.com', 'dead@lead.com']],
  ])('never hides an address behind quotes, comments or brackets: %s', async (to, expected) => {
    mockFind.mockResolvedValue([]);
    const refused = await recipientTrust(['u1'], to).then(() => false, () => true);
    const looked = mockFind.mock.calls.map((c) => c[0]);
    // The property: nothing goes out unless every address in it was looked up. A refusal (nothing sent) is as good as a lookup.
    if (!refused) for (const a of expected) expect(looked).toContain(a);
  });

  it.each(['dead@lead.com(x)', 'dead@(x)lead.com', 'dead(x)@lead.com'])('refuses an address with a comment anywhere inside it: %s', async (to) => {
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it.each([
    'john@acme.com (John, CEO)',
    'Smith, Jones, and Partners <info@sjp.com>',
    '"Doe, John" <john@acme.com>',
    'undisclosed-recipients:;',
    'Acme, Inc. <sales@acme.com>, Other Person <o@x.com>',
  ])('reads a legitimate recipient format without refusing it: %s', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to, 'b@x.com')).resolves.toEqual([]);
  });

  it('reads a hostile run of separators in linear time (it was quadratic)', async () => {
    mockFind.mockResolvedValue([]);
    const started = Date.now();
    await recipientTrust(['u1'], 'a,'.repeat(50_000), 'b@x.com').catch(() => undefined);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it.each([
    ['dead@lead.com (<ok@x.com>)', ['dead@lead.com', 'ok@x.com']],
    ['G (<ok@x.com>): dead@lead.com;', ['dead@lead.com', 'ok@x.com']],
  ])('looks up the address a comment tries to hide (%s)', async (to, expected) => {
    mockFind.mockResolvedValue([]);
    const refused = await recipientTrust(['u1'], to).then(() => false, () => true);
    const looked = mockFind.mock.calls.map((c) => c[0]);
    if (!refused) for (const a of expected) expect(looked).toContain(a);
  });

  it.each(['Pat <"dead"@lead.com>', '<@relay.example:dead@lead.com>'])('refuses a quoted local part or a source route inside brackets: %s', async (to) => {
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it('a display name with an at-sign between spaces is a name, not a recipient nobody can read', async () => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], 'Sales @ Acme, Inc. <sales@acme.com>')).resolves.toEqual([]);
  });

  it.each([
    '"dead"@lead.com (<ok@x.com>)',
    '"Ok <ok@x.com>" <dead @lead.com>',
    'dead @lead.com, Ok <ok@x.com>',
    'dead@ "lead.com"',
  ])('refuses white space, a comment or a quote beside the at-sign, which hides the real address: %s', async (to) => {
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it('an address written inside a quoted display name before <...> is a name, not a second recipient', async () => {
    mockFind.mockResolvedValue([]);
    await recipientTrust(['u1'], '"john@oldco.com" <john@newco.com>');
    const looked = mockFind.mock.calls.map((c) => c[0]);
    expect(looked).toContain('john@newco.com');
    expect(looked).not.toContain('john@oldco.com');
  });

  it.each([
    '(") dead@lead.com ("< ok@x.com)',
    'dead @lead.com (ok@x.com)',
    'dead @lead.com (<ok@x.com>)',
    '"john".doe@lead.com',
  ])('refuses a recipient written so that two readings could disagree about who it is: %s', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it.each([
    'a@x.com',
    '<a@x.com>',
    'Pat Smith <a@x.com>',
    '"Doe, John" <a@x.com>',
    "Pat O'Brien <pat.o'brien+tag@x.com>",
    'Acme, Inc. <sales@acme.com>',
    'a@x.com (Pat)',
    'mailto:a@x.com',
  ])('still reads the ordinary shapes: %s', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).resolves.toBeDefined();
  });

  it.each([
    '"A, " < dead@lead.com > (" <ok@x.com>, d), Ok <ok2@x.com>',
    '(c\\(, ") dead @lead.com (" <ok@x.com>, d), Ok <ok2@x.com>',
  ])('a quote inside a comment does not open a quoted string, and text that cannot be split along its structure is refused: %s', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it('a long run of spaces before an address is read in linear time (the allowlist must not backtrack)', async () => {
    mockFind.mockResolvedValue([]);
    const t = Date.now();
    await recipientTrust(['u1'], (' '.repeat(590) + 'a@b.co x,').repeat(200)).catch(() => undefined);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it.each([
    'John Smith (Acme) <john@acme.com>',
    'Smith, John (Finance) <john@corp.com>',
    'John "JD" Doe <john@acme.com>',
    'john@acme.com <john@acme.com>',
    'Pat Smith <a@x.com> (assistant)',
  ])('ordinary display names with comments, quoted words or the address itself are still read: %s', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).resolves.toBeDefined();
  });

  it.each([
    'dead@lead .com',
    'Pat <dead@lead .com>',
    'dead@lead (x).com',
    'john. smith@acme.com',
    'dead @lead .com, Ok <ok@x.com>',
    'dead @lead (x).com, Ok <ok@x.com>',
  ])('an address broken by white space or a comment is refused, not looked up as a shorter one: %s', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it.each([
    'dead@lead\u3002com',
    'dead@\uFF4Cead.com',
    'dead@le\u00ADad.com',
    'dead@lead.com\u200B',
    'dead @lead\u3002com, Ok <ok@x.com>',
  ])('a domain written with look-alike or invisible characters is refused, not looked up as written: %j', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it('an internationalised domain that folds to itself is still read', async () => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], 'Jörg <joerg@münchen.de>')).resolves.toBeDefined();
  });

  it('an unreadable recipient gets its own message (fix the address), not the "could not check, do not reach them another way" one', async () => {
    const { contactCheckFailureMessage, unverifiedContactError, unreadableRecipientError } = require('../services/contactGuard');
    const unreadable = await recipientTrust(['u1'], 'Sam @ Stripe <sam@stripe.com>').catch((e: unknown) => e);
    expect(contactCheckFailureMessage(unreadable)).toBe(unreadableRecipientError);
    expect(contactCheckFailureMessage(new Error('dynamo timeout'))).toBe(unverifiedContactError);
    expect(unreadableRecipientError).not.toMatch(/another way/);
  });

  it('a recipient entry that is too long to read gets the same "write a plain address" message (a retry cannot fix it), from either guard', () => {
    const { contactCheckFailureMessage, unreadableRecipientError } = require('../services/contactGuard');
    expect(contactCheckFailureMessage(new Error('A recipient is too long to check against do-not-contact'))).toBe(unreadableRecipientError);
    expect(contactCheckFailureMessage(new Error('A recipient is too long to check against email validation'))).toBe(unreadableRecipientError);
    expect(unreadableRecipientError).toMatch(/very long entry/);
  });

  it('more than 1,000 recipients get the "split it into smaller sends" message from either guard, not "could not check"', () => {
    const { contactCheckFailureMessage, unverifiedContactError, tooManyRecipientsError } = require('../services/contactGuard');
    expect(contactCheckFailureMessage(new Error('Too many recipients to check against do-not-contact'))).toBe(tooManyRecipientsError);
    expect(contactCheckFailureMessage(new Error('Too many recipients to check against email validation'))).toBe(tooManyRecipientsError);
    expect(tooManyRecipientsError).toMatch(/smaller sends/);
    expect(tooManyRecipientsError).not.toBe(unverifiedContactError);
  });

  it.each([
    'dead\uFF20lead.com',
    'Ok <ok@x.com>, dead\uFE6Blead.com',
    'dead@lead.com\u200E',
    'dead@le\u202Aad.com',
  ])('a fullwidth or small at-sign, or another invisible character, is refused: %j', async (to) => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], to)).rejects.toThrow('could not be read');
  });

  it('an address with a decomposed accent (o + combining diaeresis) is still read', async () => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], 'jo\u0308rg@m\u00FCnchen.de')).resolves.toBeDefined();
  });

  it('variation selectors and other default-ignorable characters hide nothing: the address is refused', async () => {
    mockFind.mockResolvedValue([]);
    await expect(recipientTrust(['u1'], 'dead@le\uFE0Fad.com')).rejects.toThrow('could not be read');
    await expect(recipientTrust(['u1'], 'dead@lead.com\u{E0020}')).rejects.toThrow('could not be read');
  });

  it("an apostrophe address is looked up as written AND as its tail (it may be quoting): both for validation and for do-not-contact, failing safe", async () => {
    const { blockedRecipients } = require('../services/contactGuard');
    mockFind.mockResolvedValue([]);
    await recipientTrust(['u1'], "o'brien@x.com");
    expect(mockFind.mock.calls.map((c) => c[0]).sort()).toEqual(["brien@x.com", "o'brien@x.com"]);
    mockFind.mockClear();
    await blockedRecipients(['u1'], "o'brien@x.com");
    expect(mockFind.mock.calls.map((c) => c[0]).sort()).toEqual(["brien@x.com", "o'brien@x.com"]);
  });
});

