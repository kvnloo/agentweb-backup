/** ENG-3401 — an email the lookup finds says how it was found, and only a confirmed one is "verified". */

const mockWaterfall = jest.fn();
jest.mock('../services/enrichmentWaterfall', () => ({ waterfallFindEmail: (...a: any[]) => mockWaterfall(...a) }));
jest.mock('../services/enrichSoService', () => ({ getEnrichSoService: () => ({ reverseLookup: jest.fn(), findEmail: jest.fn() }) }));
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
    ['a pattern guess validation could not confirm', { found: true, provider: 'pattern', confidence: 'low', pattern: 'f.l' }, { guessed: true, verified: false }, /did NOT confirm/],
    ['a pattern guess validation found deliverable', { found: true, provider: 'pattern', confidence: 'medium', pattern: 'first.last' }, { guessed: true, verified: true }, /found deliverable/],
    ['Apollo verified', { found: true, provider: 'apollo', emailStatus: 'verified', confidence: 'high' }, { guessed: false, verified: true }, /Apollo lists this address as verified/],
    ['Apollo guessed', { found: true, provider: 'apollo', emailStatus: 'guessed', confidence: 'low' }, { guessed: true, verified: false }, /"guessed": not verified/],
    ['Apollo unverified', { found: true, provider: 'apollo', emailStatus: 'unverified' }, { guessed: false, verified: false }, /not verified/],
    ['enrich.so finder', { found: true, provider: 'enrich.so', confidence: 'high' }, { guessed: false, verified: false }, /nobody has checked/],
  ])('%s', (_n, hit, flags, basis) => {
    const d = describeFinding(hit as any);
    expect(d).toMatchObject(flags);
    expect(d.basis).toMatch(basis as RegExp);
  });

  it('says nothing when nothing was found', () => { expect(describeFinding({ found: false })).toEqual({}); });
});

describe('find_or_lookup_email results', () => {
  it('carry provider, tier, status, pattern and the plain-words basis; a high provider confidence does not make a guess verified', async () => {
    mockWaterfall.mockResolvedValue({ found: true, email: 'a.smith@acme.com', provider: 'pattern', tier: 4, pattern: 'f.last', confidence: 'low' });
    const r = await run(named);
    expect(r.results[0]).toMatchObject({ found: true, email: 'a.smith@acme.com', provider: 'pattern', tier: 4, pattern: 'f.last', guessed: true, verified: false });
    expect(r.results[0].basis).toContain('did NOT confirm');
  });

  it('every item of a batch carries its own provenance', async () => {
    mockWaterfall
      .mockResolvedValueOnce({ found: true, email: 'a@acme.com', provider: 'apollo', tier: 2, emailStatus: 'verified', confidence: 'high' })
      .mockResolvedValueOnce({ found: true, email: 'b@acme.com', provider: 'pattern', tier: 4, confidence: 'low' });
    const r = await run({ bulk: [named, { ...named, firstName: 'Bob' }] });
    expect(r.results.map((x: any) => x.verified)).toEqual([true, false]);
  });

  it('a miss carries no provenance', async () => {
    mockWaterfall.mockResolvedValue({ found: false });
    const r = await run(named);
    expect(r.results[0].verified).toBeUndefined();
  });

  it('the tool text tells the model never to call an unverified address verified', () => {
    const d = tool().definition.description as string;
    expect(d).toContain('verified');
    expect(d).toMatch(/Never call an address "verified"/);
  });
});

describe('the system prompt', () => {
  it('forbids calling an accepted send delivered, an unverified address verified, and a built LinkedIn URL', () => {
    const p = AGENT_MODE_SYSTEM_PROMPT;
    expect(p).toContain('A provider ACCEPTING a send is not a delivery');
    expect(p).toContain('a pattern guess, an Apollo "guessed", or an address you or a script built from a name is NOT verified');
    expect(p).toContain('Never build a LinkedIn profile URL from a name or company');
    expect(p).toContain('tell the user the exact counts and ask; do not work around it with another send tool');
  });
});
