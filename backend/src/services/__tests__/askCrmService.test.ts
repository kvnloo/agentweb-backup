import {
  askCrm,
  classifyIntent,
  AskCrmLead,
  AskCrmDeps,
} from '../askCrmService';

function lead(overrides: Partial<AskCrmLead>): AskCrmLead {
  return {
    leadId: 'l_' + (overrides.email || Math.random().toString(36).slice(2, 6)),
    listId: 'list_1',
    email: overrides.email || 'someone@example.com',
    ...overrides,
  };
}

function makeDeps(leads: AskCrmLead[]): AskCrmDeps {
  return {
    loadLeadsForUser: async () => leads,
    now: () => new Date('2026-04-14T00:00:00Z'),
  };
}

describe('classifyIntent', () => {
  it('maps "who should I reach out to today" to hot_leads', () => {
    expect(classifyIntent('Who should I reach out to today?')).toBe('hot_leads');
  });

  it('maps "which deals are close to closing" to deals_closing', () => {
    expect(classifyIntent('Which deals are close to closing?')).toBe('deals_closing');
  });

  it('maps "who are my at-risk customers" to at_risk', () => {
    expect(classifyIntent('Who are my at-risk customers?')).toBe('at_risk');
  });

  it('maps "is jane at acme paying us" to specific_contact', () => {
    expect(classifyIntent('Is jane at acme paying us?')).toBe('specific_contact');
  });

  it('maps "show me paying customers" to paying_customers', () => {
    expect(classifyIntent('Show me paying customers')).toBe('paying_customers');
  });

  it('empty question → unknown', () => {
    expect(classifyIntent('')).toBe('unknown');
    expect(classifyIntent('   ')).toBe('unknown');
  });

  it('vague question defaults to hot_leads', () => {
    expect(classifyIntent('What are my priorities')).toBe('hot_leads');
  });
});

describe('askCrm — hot_leads intent', () => {
  it('sorts by heatScore descending and caps at resultLimit', async () => {
    const leads: AskCrmLead[] = [
      lead({ email: 'a@x.com', heatScore: 90, lifecycle: 'inbox', contactStatus: 'active' }),
      lead({ email: 'b@x.com', heatScore: 20, lifecycle: 'inbox', contactStatus: 'active' }),
      lead({ email: 'c@x.com', heatScore: 50, lifecycle: 'inbox', contactStatus: 'active' }),
    ];
    const result = await askCrm('who should I reach out to today', 'u1', makeDeps(leads), {
      resultLimit: 2,
    });
    expect(result.intent).toBe('hot_leads');
    expect(result.items).toHaveLength(2);
    expect(result.items[0].heatScore).toBe(90);
    expect(result.items[1].heatScore).toBe(50);
  });

  it('excludes churned leads', async () => {
    const leads = [
      lead({ email: 'a@x.com', heatScore: 90, lifecycle: 'churned', contactStatus: 'active' }),
      lead({ email: 'b@x.com', heatScore: 20, lifecycle: 'inbox', contactStatus: 'active' }),
    ];
    const result = await askCrm('hot leads', 'u1', makeDeps(leads));
    expect(result.items).toHaveLength(1);
    expect(result.items[0].email).toBe('b@x.com');
  });

  it('excludes do-not-contact leads', async () => {
    const leads = [
      lead({ email: 'a@x.com', heatScore: 90, lifecycle: 'inbox', contactStatus: 'do-not-contact' }),
      lead({ email: 'b@x.com', heatScore: 20, lifecycle: 'inbox', contactStatus: 'active' }),
    ];
    const result = await askCrm('hot leads', 'u1', makeDeps(leads));
    expect(result.items.map(i => i.email)).toEqual(['b@x.com']);
  });

  it('computes heat on the fly when stored score is missing', async () => {
    const leads = [
      lead({
        email: 'a@x.com',
        hasUserRecord: true,
        hasActiveSubscription: true,
        isICP: true,
        contactStatus: 'active',
        lifecycle: 'paying',
      }),
    ];
    const result = await askCrm('hot leads', 'u1', makeDeps(leads));
    expect(result.items[0].heatScore).toBeGreaterThan(0);
  });
});

describe('askCrm — at_risk intent', () => {
  it('returns only at_risk leads, sorted by healthScore ascending', async () => {
    const leads = [
      lead({ email: 'a@x.com', lifecycle: 'paying', healthScore: 80 }),
      lead({ email: 'b@x.com', lifecycle: 'at_risk', healthScore: 30 }),
      lead({ email: 'c@x.com', lifecycle: 'at_risk', healthScore: 10 }),
    ];
    const result = await askCrm('who is at risk', 'u1', makeDeps(leads));
    expect(result.intent).toBe('at_risk');
    expect(result.items.map(i => i.email)).toEqual(['c@x.com', 'b@x.com']);
  });
});

describe('askCrm — deals_closing intent', () => {
  it('returns in_deal leads sorted by deal value descending', async () => {
    const leads = [
      lead({ email: 'a@x.com', lifecycle: 'in_deal', dealValue: 1000 }),
      lead({ email: 'b@x.com', lifecycle: 'in_deal', dealValue: 5000 }),
      lead({ email: 'c@x.com', lifecycle: 'inbox', dealValue: 9999 }),
    ];
    const result = await askCrm('which deals are closing', 'u1', makeDeps(leads));
    expect(result.intent).toBe('deals_closing');
    expect(result.items.map(i => i.email)).toEqual(['b@x.com', 'a@x.com']);
  });
});

describe('askCrm — paying_customers intent', () => {
  it('returns paying + trialing lifecycles', async () => {
    const leads = [
      lead({ email: 'a@x.com', lifecycle: 'paying' }),
      lead({ email: 'b@x.com', lifecycle: 'trialing' }),
      lead({ email: 'c@x.com', lifecycle: 'inbox' }),
      lead({ email: 'd@x.com', lifecycle: 'churned' }),
    ];
    const result = await askCrm('show paying customers', 'u1', makeDeps(leads));
    expect(result.intent).toBe('paying_customers');
    expect(result.items.map(i => i.email).sort()).toEqual(['a@x.com', 'b@x.com']);
  });
});

describe('askCrm — specific_contact intent', () => {
  it('filters by name/email/company tokens in the question', async () => {
    const leads = [
      lead({ email: 'jane@acme.com', firstName: 'Jane', company: 'Acme Co' }),
      lead({ email: 'bob@other.com', firstName: 'Bob', company: 'Other' }),
    ];
    const result = await askCrm('is Jane at acme paying us', 'u1', makeDeps(leads));
    expect(result.intent).toBe('specific_contact');
    expect(result.items).toHaveLength(1);
    expect(result.items[0].email).toBe('jane@acme.com');
  });

  // ENG-3836: "acme?" was looked for with its question mark, so a contact in the CRM was reported as missing.
  it.each([
    'is anyone at Acme?',
    'is anyone at "Acme", by chance?',
    'who is with Acme’s team?',
    "does Acme's founder work with us?",
    'find someone from (Acme)',
    'show me the contact with jane@acme.com?',
    'show me the contact with +1-212-555-9876?',
  ])('finds the contact whatever punctuation is around the name: %s', async (question) => {
    const leads = [
      lead({ email: 'jane@acme.com', firstName: 'Jane', company: 'Acme Co', phone: '+1-212-555-9876' }),
      lead({ email: 'bob@other.org', firstName: 'Bob', company: 'Other' }),
    ];
    const result = await askCrm(question, 'u1', makeDeps(leads));
    expect(result.intent).toBe('specific_contact');
    expect(result.items.map(i => i.email)).toEqual(['jane@acme.com']);
  });

  it.each(['is anyone from Globex a customer?', 'does anyone from Globex pay us now?'])('a word that ends the question is not a name: %s', async (question) => {
    const leads = [lead({ email: 'customer@dealsoft.com', firstName: 'Bob', company: 'Today Deals' })];
    const result = await askCrm(question, 'u1', makeDeps(leads));
    expect(result.intent).toBe('specific_contact');
    expect(result.summary).toBe('No contacts matched the question.');
  });

  // Opslane and QA on #5047: words that are not the name matched contacts at other companies.
  it.each([
    'is anyone at Acme, Inc.?',
    'is anyone at Acme, Inc. in sales?',
    'is anyone at Acme, Inc. a customer today?',
    'is anyone at Acme a contact or an active lead yet?',
    'is there any contact at Acme?',
  ])('finds only the company that was asked about: %s', async (question) => {
    const leads = [
      lead({ email: 'dana@acme.com', firstName: 'Dana', company: 'Acme, Inc.' }),
      lead({ email: 'vince@lincolnlabs.com', firstName: 'Vince', lastName: 'Lincoln', company: 'Lincoln Labs, Inc.' }),
      lead({ email: 'sales@salesforce.com', firstName: 'Sally', lastName: 'Sales', company: 'Salesforce' }),
      lead({ email: 'customer-1@sunrise.com', firstName: 'Curt', lastName: 'Customer', company: 'Sunrise Group' }),
      lead({ email: 'contact@leadactive.com', firstName: 'Tiffany', company: 'Yeti' }),
    ];
    expect((await askCrm(question, 'u1', makeDeps(leads))).items.map(i => i.email)).toEqual(['dana@acme.com']);
  });

  it.each(['is anyone at IBM?', 'is anyone at H&M?', 'is Ben at Globex?'])('finds a short name: %s', async (question) => {
    const leads = [lead({ email: 'a@ibm.com', firstName: 'Benjamin', company: 'H&M' })];
    expect((await askCrm(question, 'u1', makeDeps(leads))).items).toHaveLength(1);
  });

  it('a company that is called like a question word is found after "at"', async () => {
    const leads = [lead({ email: 'x@y.com', firstName: 'Bob', company: 'Deal' })];
    expect((await askCrm('is anyone at Deal?', 'u1', makeDeps(leads))).items).toHaveLength(1);
  });

  it('puts the person who matches name and company before the others at the company', async () => {
    const others = Array.from({ length: 12 }, (_, i) => lead({ email: `u${i}@acme.com`, firstName: 'Bob', company: 'Acme' }));
    const result = await askCrm('is Jane at Acme?', 'u1', makeDeps([...others, lead({ email: 'jane@acme.com', firstName: 'Jane', company: 'Acme' })]));
    expect(result.items).toHaveLength(10);
    expect(result.items[0].email).toBe('jane@acme.com');
    expect(result.summary).toBe('13 contact(s) matched.');
  });

  // Opslane run 3741 on #5047: twelve contacts at Marketing Partners pushed the two at Acme out of the answer.
  it.each(['is anyone at Acme in marketing?', 'is anyone in marketing partners sales at the Acme team?'])('puts the company after "at" first: %s', async (question) => {
    const others = Array.from({ length: 12 }, (_, i) => lead({ email: `bob-${i}@getmarketing.com`, firstName: 'Bob', company: 'Marketing Partners' }));
    const deps = makeDeps([...others, lead({ email: 'fox@acme.com', firstName: 'Fox', company: 'Acme' })]);
    expect((await askCrm(question, 'u1', deps, { resultLimit: 1 })).items.map(i => i.email)).toEqual(['fox@acme.com']);
  });

  it.each([['is anyone at the Sales team?', 1], ['is Globex one of the customers?', 0], ['is Globex one of our customers?', 0]])('%s finds %i', async (question, count) => {
    const leads = [lead({ email: 'sam@x.com', firstName: 'Sam', company: 'Sales' }), lead({ email: 'customers@y.com', firstName: 'Bob', company: 'Other' })];
    expect((await askCrm(question, 'u1', makeDeps(leads))).items).toHaveLength(count);
  });

  it('puts the exact phone number first, however it is written', async () => {
    const leads = [lead({ email: 'a@acme.com', phone: '+1 (212) 555-0199 ext. 2', company: 'Acme' }), lead({ email: 'b@acme.com', phone: '+12125550199', company: 'Acme' })];
    expect((await askCrm('is +1 (212) 555-0199 at Acme?', 'u1', makeDeps(leads))).items[0].email).toBe('b@acme.com');
  });

  it.each([
    ['show the contact with 2125559876?', '+1-212-555-9876', 1],
    ['show the contact with +1 (212) 555-9876?', '2125559876', 1],
    ['show the contact with 02079460958?', '+44 20 7946 0958', 1],
    ['show the contact with 2125559876?', '+1-312-555-9876', 0],
    ['show the contact with +1 (202) 555-0123?', '+912025550123', 0],
    ['show the contact with 0044 20 7946 0958?', '+442079460958', 1],
    ['show the contact with 5559876?', '+1-212-555-9876', 0],
  ])('finds a phone number with or without the country code: %s in %s', async (question, phone, count) => {
    const leads = [lead({ email: 'bob@other.org' }), lead({ email: 'jane@acme.com', phone })];
    const result = await askCrm(question, 'u1', makeDeps(leads));
    expect(result.intent).toBe('specific_contact');
    expect(result.items.map(i => i.email)).toEqual(count ? ['jane@acme.com'] : []);
  });

  it('puts the exact email before a lead that matches more plain words', async () => {
    const leads = [lead({ email: 'contact@withers.com', firstName: 'Bob' }), lead({ email: 'Jane@acme.com', firstName: 'Jane' })];
    const result = await askCrm('show contact with jane@acme.com?', 'u1', makeDeps(leads), { resultLimit: 1 });
    expect(result.items.map(i => i.email)).toEqual(['Jane@acme.com']);
  });

  // Opslane run 3761 and QA on #5047: a company made of common words was not found, and "our" and "ours" were taken for the name.
  it.each([
    ['is Sales Inc a customer of ours?', ['sam@x.com']],
    ['is Sales a customer of ours?', ['sam@x.com']],
    ['is Sales Inc one of our customers?', ['sam@x.com']],
    ['is Acme a customer of ours?', ['dana@acme.com']],
    ['is Acme one of our customers?', ['dana@acme.com']],
    ['is anyone at Acme in sales?', ['dana@acme.com']],
    ['is anyone at Show?', ['zoe@z.com']],
    ['show me anyone at Acme', ['dana@acme.com']],
  ])('%s finds only %j', async (question, emails) => {
    const leads = [
      lead({ email: 'olga@o.com', firstName: 'Olga', company: 'Oursons Ltd' }),
      lead({ email: 'ourt@b.com', firstName: 'Ourt', company: 'Our Family Bakery' }),
      lead({ email: 'sam@x.com', firstName: 'Sam', company: 'Sales, Inc.' }),
      lead({ email: 'zoe@z.com', firstName: 'Zoe', company: 'Show' }),
      lead({ email: 'dana@acme.com', firstName: 'Dana', company: 'Acme' }),
    ];
    const result = await askCrm(question, 'u1', makeDeps(leads));
    expect(result.intent).toBe('specific_contact');
    expect(result.items.map(i => i.email)).toEqual(emails);
  });

  // Opslane run 3769 on #5047: a contact whose company or surname is such a word was reported as missing.
  it.each(['is our Sales contact a customer of ours?', 'is Sales a customer of ours?', 'is anyone named Sales a customer of ours?'])('finds everyone called Sales: %s', async (question) => {
    const leads = [
      lead({ email: 'dana@r.test', firstName: 'Dana', lastName: 'Reed', company: 'Sales' }),
      lead({ email: 'priya@i.test', firstName: 'Priya', lastName: 'Sales', company: 'Initech' }),
      lead({ email: 'sam@s.test', firstName: 'Sam', company: 'Sales Inc' }),
      lead({ email: 'olga@o.test', firstName: 'Olga', lastName: 'Ours', company: 'Oursons Ltd' }),
    ];
    const result = await askCrm(question, 'u1', makeDeps(leads));
    expect(result.items.map(i => i.email).sort()).toEqual(['dana@r.test', 'priya@i.test', 'sam@s.test']);
  });

  // Opslane run 3772 and QA on #5047: "of the ..." was always read as part of a group, so the company was not searched for.
  it.each([
    ['is anyone a customer of the Active team?', ['ann@a.test']],
    ['is anyone a customer of the Sales team?', ['sal@s.test']],
    ['is anyone a customer of the Contact team?', ['con@c.test']],
    ['is Bob a customer of the Leads team?', ['bob@b.test', 'leo@l.test']],
    ['is Bob one of the leads?', ['bob@b.test']],
    ['show any of the leads with Acme', ['bob@b.test']],
  ])('%s finds %j', async (question, emails) => {
    const leads = [
      lead({ email: 'ann@a.test', firstName: 'Ann', company: 'Active' }),
      lead({ email: 'con@c.test', firstName: 'Connie', company: 'Contact' }),
      lead({ email: 'sal@s.test', firstName: 'Sal', company: 'Sales' }),
      lead({ email: 'leo@l.test', firstName: 'Leo', company: 'Leads' }),
      lead({ email: 'bob@b.test', firstName: 'Bob', company: 'Acme' }),
    ];
    const result = await askCrm(question, 'u1', makeDeps(leads));
    expect(result.intent).toBe('specific_contact');
    expect(result.items.map(i => i.email).sort()).toEqual(emails);
  });

  it('a very long company name does not hold up the server', async () => {
    const leads = [lead({ email: 'x@y.com', company: `a${'!'.repeat(80_000)}a` }), lead({ email: 'dana@acme.com', company: 'Acme' })];
    const started = Date.now();
    expect((await askCrm('is anyone at Acme?', 'u1', makeDeps(leads))).items.map(i => i.email)).toEqual(['dana@acme.com']);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it.each(['who is at 2125559876?', 'who is at 212-555-9876?'])('puts the phone number with the fewest added digits first: %s', async (question) => {
    const leads = [
      lead({ email: 'none@x.com', phone: '000-0000' }),
      lead({ email: 'bob@x.com', phone: '+91 212-555-9876' }),
      lead({ email: 'ann@x.com', phone: '+1 (212) 555 9876' }),
      lead({ email: 'cat@x.com', phone: '2125559876' }),
    ];
    const deps = makeDeps(leads);
    expect((await askCrm(question, 'u1', deps)).items.map(i => i.email)).toEqual(['cat@x.com', 'ann@x.com', 'bob@x.com']);
  });

  it('empty result set yields a descriptive summary', async () => {
    const leads = [lead({ email: 'bob@other.com', firstName: 'Bob' })];
    const result = await askCrm('does Jane at acme pay us', 'u1', makeDeps(leads));
    expect(result.items).toHaveLength(0);
    expect(result.summary.toLowerCase()).toContain('no contacts matched');
  });
});

describe('askCrm — ENG-3874 accents, phone numbers and "part of the"', () => {
  const found = async (question: string, leads: Partial<AskCrmLead>[]) =>
    (await askCrm(question, 'u1', makeDeps(leads.map(lead)))).items.map((i) => i.email);

  const joined = 'Zoë Études'.normalize('NFC');
  const separate = 'Zoë Études'.normalize('NFD');
  it.each([
    ['joined', 'separate', joined, separate],
    ['separate', 'joined', separate, joined],
    ['separate', 'separate', separate, separate],
  ])('finds a company with accents: %s in the question, %s in the CRM', async (_q, _c, asked, stored) => {
    const leads = [{ email: 'a@x.com', company: stored }, { email: 'b@x.com', company: 'Globex' }];
    expect(await found(`show contacts at ${asked.split(' ')[1]}`, leads)).toEqual(['a@x.com']);
    expect(await found(`who is at ${asked}?`, leads)).toEqual(['a@x.com']);
  });

  it('finds a three-letter name with a separate accent', async () => {
    const leads = [{ email: 'a@x.com', firstName: 'Zoë' }, { email: 'b@x.com', firstName: 'Bob' }];
    expect(await found(`is ${'Zoë'.normalize('NFD')} from Acme here?`, leads)).toEqual(['a@x.com']);
  });

  it.each([
    'who is at 2125557391 2nd',
    'who is at 2125557391 22',
    'who is at 212 555 7391 22 5?',
    'who is at +1 212 555 7391 2nd floor',
  ])('finds a phone number followed by another number: %s', async (question) => {
    // Groups of digits are also looked for as words, so "555" may list others, but after the contact who has the number.
    expect((await found(question, [{ email: 'b@x.com', phone: '+1-312-555-0000' }, { email: 'a@x.com', phone: '+1-212-555-7391' }]))[0]).toBe('a@x.com');
  });

  it('takes the whole number, and not its beginning, when both are in the CRM', async () => {
    const leads = [{ email: 'short@x.com', phone: '+49 30 1234567' }, { email: 'long@x.com', phone: '+49 30 1234567 89' }];
    expect((await found('who is at +49 30 1234567 89?', leads))[0]).toBe('long@x.com');
  });

  it('still keeps numbers with different country codes apart', async () => {
    expect(await found('who is at +1-202-555-0123 2nd', [{ email: 'a@x.com', phone: '+91 20 2555 0123' }])).toEqual([]);
  });

  it('reads "part of the" as the name of a team, and "one of the" as a part of a group', async () => {
    const leads = [{ email: 'a@x.com', company: 'Sales' }, { email: 'b@x.com', firstName: 'Bob' }, { email: 'c@x.com', company: 'Leads' }];
    expect(await found('is anyone part of the Sales team?', leads)).toEqual(['a@x.com']);
    expect(await found('is Bob one of the leads?', leads)).toEqual(['b@x.com']);
  });

  it.each(['Acme™️', 'Acme❤️'])('finds a name with a symbol typed directly after it: %s', async (name) => {
    expect(await found(`is anyone at ${name}`, [{ email: 'a@x.com', company: 'Acme' }, { email: 'b@x.com', company: 'Globex' }])).toEqual(['a@x.com']);
  });

  it.each([
    ['who is at 2125557391 4155550123?', ['a@x.com', 'b@x.com']],
    ['who is at 212-555-7391 415-555-0123?', ['a@x.com', 'b@x.com']],
    ['who is at 9995550000 4155550123?', ['b@x.com']],
  ])('finds every one of several phone numbers side by side: %s', async (question, expected) => {
    const leads = [{ email: 'c@x.com', phone: '+1-646-222-3333' }, { email: 'a@x.com', phone: '+1-212-555-7391' }, { email: 'b@x.com', phone: '+1-415-555-0123' }];
    expect((await found(question, leads)).sort()).toEqual(expected);
  });

  it('puts the company called Active before contacts who only have "active" in the email or inside another word', async () => {
    const leads = [
      { email: 'active-billing@x.com', company: 'Billing Services' },
      { email: 'ina@x.com', company: 'Inactive Corpora' },
      { email: 'at-active@x.com', company: 'Active' },
    ];
    expect(await found('is anyone part of the Active team?', leads)).toEqual(['at-active@x.com', 'active-billing@x.com', 'ina@x.com']);
  });

  it('answers a very long question of phone numbers quickly', async () => {
    const leads = Array.from({ length: 500 }, (_, i) => ({ email: `${i}@x.com`, phone: `+1 212 555 ${1000 + i}` }));
    const started = Date.now();
    await found(`who is at ${'212 555 7391 '.repeat(8000)}?`, leads);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('askCrm — citationUrl', () => {
  it('builds per-lead deep link', async () => {
    const leads = [lead({ email: 'a@x.com', leadId: 'LEAD_1', listId: 'LIST_1', lifecycle: 'inbox', contactStatus: 'active' })];
    const result = await askCrm('hot leads', 'u1', makeDeps(leads));
    expect(result.items[0].citationUrl).toBe('/crm/lists/LIST_1/leads/LEAD_1');
  });

  it('URL-encodes special characters in ids', async () => {
    const leads = [lead({ email: 'a@x.com', leadId: 'lead/1', listId: 'list 1', lifecycle: 'inbox', contactStatus: 'active' })];
    const result = await askCrm('hot leads', 'u1', makeDeps(leads));
    expect(result.items[0].citationUrl).toBe('/crm/lists/list%201/leads/lead%2F1');
  });
});

describe('askCrm — totalConsidered', () => {
  it('reports the pre-filter count', async () => {
    const leads = Array.from({ length: 7 }).map((_, i) =>
      lead({ email: `u${i}@x.com`, heatScore: i, lifecycle: 'inbox', contactStatus: 'active' })
    );
    const result = await askCrm('hot leads', 'u1', makeDeps(leads));
    expect(result.totalConsidered).toBe(7);
  });
});

describe('askCrm — respects load limit', () => {
  it('passes the loadLimit through to the fetcher', async () => {
    const loadLeadsForUser = jest.fn(async () => []);
    await askCrm('hot leads', 'u1', { loadLeadsForUser }, { loadLimit: 42 });
    expect(loadLeadsForUser).toHaveBeenCalledWith('u1', { limit: 42 });
  });
});


describe('askCrm — ENG-2155 live lifecycle precedence', () => {
  it('lets an authorized active subscription advance stale inbox to paying', async () => {
    const result = await askCrm('show paying customers', 'u1', makeDeps([
      lead({ lifecycle: 'inbox', subscriptionState: 'active', hasUserRecord: true }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  it('lets positive open-deal evidence advance stale inbox to in_deal', async () => {
    const result = await askCrm('which deals are closing', 'u1', makeDeps([
      lead({ lifecycle: 'inbox', openDealStages: ['Negotiation'] }),
    ]));
    expect(result.items[0].lifecycle).toBe('in_deal');
  });

  it('does not treat closed-only deal stages as authoritative evidence for a downgrade', async () => {
    const result = await askCrm('which deals are closing', 'u1', makeDeps([
      lead({ lifecycle: 'in_deal', openDealStages: ['Won'] }),
    ]));
    expect(result.items[0].lifecycle).toBe('in_deal');
  });

  it('uses stored lifecycle when no positive/terminal live signal can replace it', async () => {
    const result = await askCrm('show paying customers', 'u1', makeDeps([
      lead({ lifecycle: 'paying', openDealStages: [] }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  // specific_contact is lifecycle-agnostic (text match only), unlike the
  // paying_customers/at_risk/deals_closing intents above, which filter the result
  // list BY the derived lifecycle — so a test whose derived outcome isn't in that
  // intent's own target set would see result.items come back empty rather than
  // actually exercising deriveScores. Querying by name keeps every case below
  // observable regardless of what lifecycle it resolves to.
  it('lets a confirmed account record advance stale inbox to signed_up', async () => {
    const result = await askCrm('is Signupcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Signupcase', company: 'Acme', lifecycle: 'inbox', hasUserRecord: true }),
    ]));
    expect(result.items[0].lifecycle).toBe('signed_up');
  });

  it('lets 60+ days of inactivity advance stale paying to churned', async () => {
    const result = await askCrm('is Churncase at acme', 'u1', makeDeps([
      lead({ firstName: 'Churncase', company: 'Acme', lifecycle: 'paying', lastActivityAt: '2026-01-01T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('churned');
  });

  // healthScore/lastUsageAt are NOT live signals: askCrmLeadLoader.ts never merges
  // either one (healthScore is written once, historic-only, by
  // scripts/backfill-crm-scores.ts and never refreshed; lastUsageAt is never
  // persisted onto a lead row outside that same one-time script). A gate branch
  // that trusted them alone would downgrade a stored "paying" off a snapshot with
  // zero live evidence behind it — exactly what this gate exists to prevent. These
  // two guard against reintroducing that.
  it('does not let a stale stored health score alone move a stored paying customer to at_risk', async () => {
    const result = await askCrm('is Healthcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Healthcase', company: 'Acme', lifecycle: 'paying', healthScore: 20 }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  it.each(['paying', 'trialing', 'at_risk'] as const)(
    'does not let an open deal downgrade a stored %s customer to in_deal', async stored => {
      const result = await askCrm('is Dealcase at acme', 'u1', makeDeps([
        lead({ firstName: 'Dealcase', company: 'Acme', lifecycle: stored, openDealStages: ['Negotiation'] }),
      ]));
      expect(result.items[0].lifecycle).toBe(stored);
    });

  it('still lets an open deal promote a stored signed_up lead to in_deal', async () => {
    const result = await askCrm('is Promocase at acme', 'u1', makeDeps([
      lead({ firstName: 'Promocase', company: 'Acme', lifecycle: 'signed_up', hasUserRecord: true, openDealStages: ['Proposal'] }),
    ]));
    expect(result.items[0].lifecycle).toBe('in_deal');
  });

  it('still lets a live active subscription win over an open deal on a stored inbox lead', async () => {
    const result = await askCrm('is Subwins at acme', 'u1', makeDeps([
      lead({ firstName: 'Subwins', company: 'Acme', lifecycle: 'inbox', subscriptionState: 'active', openDealStages: ['Proposal'] }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  describe('win-back: a live open deal on a churned-looking lead', () => {
    const live = { liveOpenDealStages: ['Negotiation'], openDealStages: ['Negotiation'] };
    const life = async (name: string, l: Partial<AskCrmLead>) =>
      (await askCrm(`is ${name} at acme`, 'u1', makeDeps([lead({ firstName: name, company: 'Acme', ...l })]))).items[0].lifecycle;

    it('reports in_deal for a stored churned lead', async () => {
      expect(await life('Wbstored', { lifecycle: 'churned', ...live })).toBe('in_deal');
    });
    it('reports in_deal for a stored paying lead whose subscription was canceled', async () => {
      expect(await life('Wbcancel', { lifecycle: 'paying', subscriptionState: 'canceled', ...live })).toBe('in_deal');
    });
    it('reports in_deal for a cold lead that is 60+ days idle', async () => {
      expect(await life('Wbidle', { lifecycle: 'inbox', lastActivityAt: '2026-01-01T00:00:00Z', ...live })).toBe('in_deal');
    });
    it('stays churned when the only deal evidence is stored (possibly stale), not live', async () => {
      expect(await life('Wbstale', { lifecycle: 'churned', openDealStages: ['Negotiation'] })).toBe('churned');
    });
    it('stays churned when the live deal is closed', async () => {
      expect(await life('Wbclosed', { lifecycle: 'churned', liveOpenDealStages: ['Won'] })).toBe('churned');
    });
    it('does not override a live active subscription', async () => {
      expect(await life('Wbsub', { lifecycle: 'churned', subscriptionState: 'active', hasUserRecord: true, ...live })).toBe('paying');
    });
    it('does not change a healthy stored paying lead that has an upsell deal', async () => {
      expect(await life('Wbupsell', { lifecycle: 'paying', ...live })).toBe('paying');
    });
  });

  it('keeps a live active subscriber paying despite 60+ days without a login', async () => {
    const result = await askCrm('is Annualcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Annualcase', company: 'Acme', lifecycle: 'inbox', subscriptionState: 'active', hasUserRecord: true, lastActivityAt: '2026-01-01T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  it('keeps a live trialing subscriber trialing despite 60+ days without a login', async () => {
    const result = await askCrm('is Trialcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Trialcase', company: 'Acme', lifecycle: 'inbox', subscriptionState: 'trialing', hasUserRecord: true, lastActivityAt: '2026-01-01T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('trialing');
  });

  it('still churns a canceled subscription', async () => {
    const result = await askCrm('is Cancelcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Cancelcase', company: 'Acme', lifecycle: 'paying', subscriptionState: 'canceled', lastActivityAt: '2026-04-01T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('churned');
  });

  it('does not let a stale health score leak in through a different gate branch (live active sub)', async () => {
    const result = await askCrm('is Leakcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Leakcase', company: 'Acme', lifecycle: 'paying', subscriptionState: 'active', healthScore: 20, lastUsageAt: '2026-03-01T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  it('does not let a stale stored usage timestamp alone move a stored paying customer to at_risk', async () => {
    const result = await askCrm('is Usagecase at acme', 'u1', makeDeps([
      lead({ firstName: 'Usagecase', company: 'Acme', lifecycle: 'paying', lastUsageAt: '2026-03-01T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  it('does not downgrade stored paying from a healthy score and recent usage alone', async () => {
    const result = await askCrm('is Healthycase at acme', 'u1', makeDeps([
      lead({ firstName: 'Healthycase', company: 'Acme', lifecycle: 'paying', healthScore: 90, lastUsageAt: '2026-04-13T00:00:00Z' }),
    ]));
    expect(result.items[0].lifecycle).toBe('paying');
  });

  it('does not let past_due downgrade a stored signed_up lead to inbox', async () => {
    const result = await askCrm('is Pastduecase at acme', 'u1', makeDeps([
      lead({ firstName: 'Pastduecase', company: 'Acme', lifecycle: 'signed_up', subscriptionState: 'past_due' }),
    ]));
    // Before the fix, subscriptionIsDefinitive treated ANY past_due as definitive,
    // so the gate trusted computeLifecycle here — which (Rule 2 only applies from
    // paying/at_risk, so past_due is a no-op, and hasUserRecord is unset) falls
    // through to the Rule 7 email-visibility floor and returns 'inbox'. That is a
    // real downgrade of a stronger stored state, the exact failure class this
    // gate exists to prevent. provesSignup can't rescue this case either —
    // its own condition requires lifecycle to already be 'unknown'/'inbox'.
    expect(result.items[0].lifecycle).toBe('signed_up');
  });

  it('does treat past_due as definitive from an already-paying stored state', async () => {
    const result = await askCrm('is Atriskcase at acme', 'u1', makeDeps([
      lead({ firstName: 'Atriskcase', company: 'Acme', lifecycle: 'paying', subscriptionState: 'past_due' }),
    ]));
    expect(result.items[0].lifecycle).toBe('at_risk');
  });
});
