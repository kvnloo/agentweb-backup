/**
 * ENG-3372: the Zoma setup refusal and the shared connect-page text.
 * Every guarded write executor must turn a setup refusal (ZomaNotReadyError) into a readable
 * MetaToolkitRefusal and rethrow anything else untouched, before it reaches the ad platform.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountTokens: jest.fn() }));
jest.mock('../services/googleAdsService', () => ({ googleAdsService: {} }));

import { executeGoogleToolkitWrite } from '../mcp/googleToolkitWrites';
import { executeLinkedInAdsWrite } from '../mcp/linkedInAdsToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { executeMetaToolkitWrite } from '../mcp/metaToolkitWrites';
import { executeXAdsWrite } from '../mcp/xAdsToolkitWrites';
import { executeYouTubeAdsWrite } from '../mcp/youtubeAdsToolkitWrites';
import { ZomaPaywallError } from '../mcp/zomaBilling';
import { ZomaNotReadyError } from '../mcp/zomaErrors';
import { ZOMA_AGENT_CONTINUES } from '../mcp/zomaPageText';

const CID = '1234567890';
const CAMPAIGN = `customers/${CID}/campaigns/77`;

/** Deps whose readiness check throws `thrown`; `touched` lists every other dependency the executor used. */
function depsThatRefuse(thrown: unknown) {
  const touched: string[] = [];
  const deps: any = new Proxy({}, {
    get: (_t, key) => {
      if (key === 'assertReady') return async () => { throw thrown; };
      if (key === 'writesEnabled' || key === 'youtubeRulesOn') return () => true;
      // LinkedIn destructures `api` up front; only a call on it is a provider touch.
      if (key === 'api') return new Proxy({}, { get: (_a, name) => async () => { touched.push(`api.${String(name)}`); } });
      return () => { touched.push(String(key)); };
    },
  });
  return { deps, touched };
}

const executors: Array<[string, (deps: any) => Promise<unknown>]> = [
  ['Meta', (d) => executeMetaToolkitWrite('u1', {
    entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'A', objective: 'OUTCOME_LEADS', daily_budget: 50 },
  }, d)],
  ['Google', (d) => executeGoogleToolkitWrite('u1', {
    customer_id: CID, entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: `customers/${CID}/campaignBudgets/55`, amount: 50,
  }, 'USD', d)],
  ['X', (d) => executeXAdsWrite('u1', {
    entity_type: 'CAMPAIGN', action: 'CREATE', name: 'A', funding_instrument_id: 'fi1',
  }, { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } }, 'USD', d)],
  ['LinkedIn', (d) => executeLinkedInAdsWrite('u1', {
    entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '81124',
  }, { accountId: '5001', accessToken: 'token', currency: 'USD', freshToken: false, scopes: ['rw_ads'], sleep: async () => undefined }, d)],
  ['YouTube', (d) => executeYouTubeAdsWrite('u1', {
    customer_id: CID, entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMPAIGN, status: 'PAUSED',
  }, 'USD', d)],
];

const caught = (run: Promise<unknown>) => run.then(() => { throw new Error('the write was not refused'); }, (error) => error);

describe.each(executors)('%s write when the setup check throws', (_name, run) => {
  it.each([
    ['a missing step', new ZomaNotReadyError('Connect Meta first — then retry.')],
    ['the paywall subclass', new ZomaPaywallError('Start a trial to publish.')],
  ])('refuses with the same message for %s and never reaches the platform', async (_label, thrown) => {
    const { deps, touched } = depsThatRefuse(thrown);
    const error = await caught(run(deps));
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toBe(thrown.message);
    expect(touched).toEqual([]);
  });

  it.each([
    ['an ordinary error', new Error('dynamo timeout')],
    ['a look-alike that is not a ZomaNotReadyError', { name: 'ZomaNotReadyError', message: 'spoofed' }],
    ['a non-error value', 'failure'],
  ])('rethrows %s untouched, so it is not shown as a setup step', async (_label, thrown) => {
    const { deps, touched } = depsThatRefuse(thrown);
    expect(await caught(run(deps))).toBe(thrown);
    expect(touched).toEqual([]);
  });
});

describe('ZomaNotReadyError', () => {
  it('keeps native Error compatibility and message serialization explicit', () => {
    const error = new ZomaNotReadyError('Connect first');
    expect(error).toBeInstanceOf(Error);
    expect(Object.prototype.propertyIsEnumerable.call(error, 'message')).toBe(false);
    expect(JSON.parse(JSON.stringify({ name: error.name, message: error.message })))
      .toEqual({ name: 'ZomaNotReadyError', message: 'Connect first' });
  });
});

describe('shared connect-page text boundary', () => {
  it('is nonempty plain text with no HTML, script or control characters', () => {
    expect(typeof ZOMA_AGENT_CONTINUES).toBe('string');
    expect(ZOMA_AGENT_CONTINUES.trim()).toBe(ZOMA_AGENT_CONTINUES);
    expect(ZOMA_AGENT_CONTINUES.length).toBeGreaterThan(0);
    expect(ZOMA_AGENT_CONTINUES).not.toMatch(/[<>\u0000-\u001f\u007f]|javascript:/i);
  });
  it('offers both autonomous continuation and an explicit recovery instruction', () => {
    expect(ZOMA_AGENT_CONTINUES).toContain('Your agent carries on by itself.');
    expect(ZOMA_AGENT_CONTINUES).toContain('If it does not');
    expect(ZOMA_AGENT_CONTINUES).toContain('"Check my Zoma setup"');
  });
});
