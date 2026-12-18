/** ENG-3401 — an email the lookup finds says how it was found, and only a confirmed one is "verified". */

const mockWaterfall = jest.fn();
jest.mock('../services/enrichmentWaterfall', () => ({ waterfallFindEmail: (...a: any[]) => mockWaterfall(...a) }));
const mockReverse = jest.fn();
let mockServiceUp = true;
jest.mock('../services/enrichSoService', () => ({ getEnrichSoService: () => { if (!mockServiceUp) throw new Error('EnrichSoService not initialized. Call initEnrichSoService() at server boot.'); return { reverseLookup: (...a: any[]) => mockReverse(...a), findEmail: jest.fn() }; } }));
let mockApolloReady = true;
jest.mock('../services/apolloService', () => ({ isApolloServiceReady: () => mockApolloReady }));
jest.mock('../services/db', () => ({ crmDb: { getLeadById: jest.fn(), getLeadListById: jest.fn() } }));
jest.mock('../services/crmAccessControl', () => ({ canAccessCrmList: jest.fn() }));
const registered: any[] = [];
jest.mock('../emma/registry', () => ({ emmaToolRegistry: { register: (def: any) => registered.push(def) } }));

import { describeFinding } from '../emma/emailLookupTool';
import { AGENT_MODE_SYSTEM_PROMPT } from '../docs/agentModeSystemPrompt';

beforeAll(() => { require('../emma/emailLookupTool'); });
const tool = () => registered.find((r) => r.name === 'find_or_lookup_email');
const run = (input: any) => tool().execute(input, { userId: 'u1' });
const named = { firstName: 'Alice', lastName: 'Smith', domain: 'acme.com' };

describe('describeFinding', () => {
  it.each([
    ['a pattern guess validation could not confirm', { found: true, provider: 'pattern', confidence: 'low' }, { guessed: true, verified: false }, /did NOT confirm/],
    ['a pattern guess validation found deliverable', { found: true, provider: 'pattern', confidence: 'medium' }, { guessed: true, verified: true }, /found deliverable/],
    ['Apollo verified', { found: true, provider: 'apollo', emailStatus: 'verified', confidence: 'high' }, { guessed: false, verified: true }, /Apollo lists this address as verified/],
    ['Apollo guessed', { found: true, provider: 'apollo', emailStatus: 'guessed', confidence: 'low' }, { guessed: true, verified: false }, /"guessed": not verified/],
    ['Apollo unverified', { found: true, provider: 'apollo', emailStatus: 'unverified' }, { guessed: false, verified: false }, /not verified/],
    ['Apollo with no status at all', { found: true, provider: 'apollo' }, { guessed: false, verified: false }, /gave no status/],
    ['a pattern guess with no confidence', { found: true, provider: 'pattern' }, { guessed: true, verified: false }, /did NOT confirm/],
    ['Apollo extrapolated', { found: true, provider: 'apollo', emailStatus: 'extrapolated' }, { guessed: true, verified: false }, /not verified/],
    ['Apollo status in another case', { found: true, provider: 'apollo', emailStatus: 'Verified' }, { guessed: false, verified: true }, /verified/],
    ['enrich.so finder', { found: true, provider: 'enrich.so', confidence: 'high' }, { guessed: false, verified: false }, /we have not checked/],
  ])('%s', (_n, hit, flags, basis) => {
    const d = describeFinding(hit as any);
    expect(d).toMatchObject(flags);
    expect(d.basis).toMatch(basis as RegExp);
  });

  it('says nothing when nothing was found', () => { expect(describeFinding({ found: false })).toEqual({}); });
});

describe('find_or_lookup_email results', () => {
  it('carry provider, tier, status and the plain-words basis; a high provider confidence does not make a guess verified', async () => {
    mockWaterfall.mockResolvedValue({ found: true, email: 'a.smith@acme.com', provider: 'pattern', tier: 4, pattern: 'f.last', confidence: 'low' });
    const r = await run(named);
    expect(r.results[0]).toMatchObject({ found: true, email: 'a.smith@acme.com', provider: 'pattern', tier: 4, guessed: true, verified: false });
    mockWaterfall.mockResolvedValue({ found: true, email: 'x@acme.com', provider: 'apollo', tier: 2, emailStatus: 'guessed', confidence: 'low' });
    expect((await run(named)).results[0]).toMatchObject({ emailStatus: 'guessed', verified: false, guessed: true });
    expect(r.results[0].basis).toContain('did NOT confirm');
  });

  it('every item of a batch carries its own provenance', async () => {
    mockWaterfall
      .mockResolvedValueOnce({ found: true, email: 'a@acme.com', provider: 'apollo', tier: 2, emailStatus: 'verified', confidence: 'high' })
      .mockResolvedValueOnce({ found: true, email: 'b@acme.com', provider: 'pattern', tier: 4, confidence: 'low' });
    const r = await run({ bulk: [named, { ...named, firstName: 'Bob' }] });
    expect(r.results.map((x: any) => x.verified)).toEqual([true, false]);
  });

  it('a plain email (or a lead\'s stored address) says only a profile lookup ran: nothing about deliverability', async () => {
    mockReverse.mockResolvedValue({ found: true, firstName: 'Al', lastName: 'Smith', companyName: 'Acme', fromCache: false });
    const r = await run({ email: 'a.smith@acme.com' });
    expect(r.results[0]).toMatchObject({ found: true, email: 'a.smith@acme.com' });
    expect(r.results[0]).not.toHaveProperty('verified'); // this lookup checked nothing either way: the lead may already carry a validation result
    expect(r.results[0]).not.toHaveProperty('guessed'); // where the address came from is unknown here: it may be a guess stored on the lead
    expect(r.results[0].basis).toContain('did not check deliverability');
    mockReverse.mockResolvedValue({ found: false });
    expect((await run({ email: 'nobody@acme.com' })).results[0].basis).toBeUndefined();
  });

  it('finding an address does not need enrich.so\'s own service: on a server where it did not start the waterfall still runs', async () => {
    mockServiceUp = false;
    try {
      mockWaterfall.mockResolvedValue({ found: true, email: 'a@acme.com', provider: 'apollo', tier: 2, emailStatus: 'verified', confidence: 'high' });
      const r = await run(named);
      expect(r.results[0]).toMatchObject({ found: true, verified: true, provider: 'apollo' });
      expect(r.results[0].error).toBeUndefined();
      const rev = await run({ email: 'x@acme.com' }); // the profile lookup by address does need it, and says so
      expect(rev.results[0].found).toBe(false);
      expect(rev.results[0]).toMatchObject({ found: false, reason: 'provider_unavailable' });
      expect(rev.results[0].error).toContain('NOT evidence');
    } finally { mockServiceUp = true; }
  });

  it('a not-found while enrich.so or Apollo could not run says the search was incomplete, never "no email exists"', async () => {
    mockServiceUp = false;
    try {
      mockWaterfall.mockResolvedValue({ found: false });
      const r = await run(named);
      expect(r.results[0]).toMatchObject({ found: false, reason: 'provider_unavailable' });
      expect(r.results[0].error).toContain('NOT evidence that no email exists');
      expect(r.results[0].error).toContain('enrich.so');
    } finally { mockServiceUp = true; }
  });

  it('a not-found while a vendor is out of credits or rejected says the search was incomplete (the service starts fine; every call fails)', async () => {
    const { reportVendorFailure, __resetVendorCreditMonitorForTests } = require('../services/vendorCreditMonitor');
    __resetVendorCreditMonitorForTests();
    reportVendorFailure('enrich.so', 'credits', 402);
    try {
      mockWaterfall.mockResolvedValue({ found: false });
      const r = await run(named);
      expect(r.results[0]).toMatchObject({ found: false, reason: 'provider_unavailable' });
      expect(r.results[0].error).toContain('enrich.so');
      expect(r.results[0].error).toContain('out of credits or its key was rejected');
    } finally { __resetVendorCreditMonitorForTests(); }
  });

  it('Apollo out of credits or not started is named too; a miss while both are healthy is an ordinary not-found', async () => {
    const { reportVendorFailure, __resetVendorCreditMonitorForTests } = require('../services/vendorCreditMonitor');
    __resetVendorCreditMonitorForTests();
    mockWaterfall.mockResolvedValue({ found: false });
    const healthy = await run(named);
    expect(healthy.results[0].reason).toBeUndefined();
    expect(healthy.results[0].error).toBeUndefined();
    reportVendorFailure('apollo', 'key_rejected', 401);
    try {
      const r = await run(named);
      expect(r.results[0]).toMatchObject({ found: false, reason: 'provider_unavailable' });
      expect(r.results[0].error).toContain('Apollo');
      expect(r.results[0].error).not.toContain('enrich.so');
    } finally { __resetVendorCreditMonitorForTests(); }
    mockApolloReady = false;
    try { expect((await run(named)).results[0].error).toContain('Apollo'); } finally { mockApolloReady = true; }
  });

  it('the prompt scopes the unattended rule to cold outreach to unverified addresses, and every unattended directive points at it', () => {
    const { getScheduledSessionOverride, getUnattendedExecutionDirective } = require('../docs/agentModeSystemPrompt');
    expect(AGENT_MODE_SYSTEM_PROMPT).toContain('do not send COLD OUTREACH to an address that a finder, enrichment or guess produced');
    expect(AGENT_MODE_SYSTEM_PROMPT).toContain("This does not apply to the account owner's own address");
    expect(AGENT_MODE_SYSTEM_PROMPT).toContain('not "the leads in list X"');
    for (const authorized of [true, false]) {
      const o = String(getScheduledSessionOverride('scheduled', authorized));
      expect(o).toContain('The email verification rule in the truthful-reporting section still holds in a scheduled run');
      expect(o).toContain('Leaving out an individual unverified cold-outreach recipient');
    }
    for (const auth of ['authorized', 'withheld'] as const) {
      expect(String(getUnattendedExecutionDirective('scheduled', false, auth))).toContain('unverified-address rule');
    }
  });

  it('a profile lookup by address says the lookup was incomplete when enrich.so is out of credits (402) or its key was rejected (401)', async () => {
    for (const status of [402, 401]) {
      mockReverse.mockRejectedValueOnce(Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } }));
      const r = await run({ email: 'x@acme.com' });
      expect(r.results[0]).toMatchObject({ found: false, reason: 'provider_unavailable' });
      expect(r.results[0].error).toContain('NOT evidence');
    }
  });

  it('an Apollo-verified and a deliverable pattern address both say it may belong to someone else', () => {
    expect(describeFinding({ found: true, provider: 'apollo', emailStatus: 'verified' }).basis).toMatch(/someone else/);
    expect(describeFinding({ found: true, provider: 'pattern', confidence: 'medium' }).basis).toMatch(/someone else/);
  });

  it('a miss carries no provenance', async () => {
    mockWaterfall.mockResolvedValue({ found: false });
    const r = await run(named);
    expect(r.results[0].verified).toBeUndefined();
  });

  it('the tool text tells the model never to call an unverified address verified', () => {
    const d = tool().definition.description as string;
    expect(d).toContain('verified');
    expect(d).toMatch(/never call it "verified" unless `verified` is true/);
  });
});

describe('the system prompt', () => {
  it('forbids calling an accepted send delivered, an unverified address verified, and a built LinkedIn URL', () => {
    const p = AGENT_MODE_SYSTEM_PROMPT;
    expect(p).toContain('A provider ACCEPTING a send is not a delivery');
    expect(p).toContain('no bounce seen yet is not delivery');
    expect(p).toContain('not marked isCatchAll');
    expect(p).toContain('an Apollo "guessed", or an address you or a script built from a name is NOT verified');
    expect(p).toContain('Never build a LinkedIn profile URL from a name or company');
    expect(p).toContain('tell the user the exact counts and ask; do not work around it with another send tool');
  });
});
