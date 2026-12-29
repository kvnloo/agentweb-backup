/**
 * ZOMA_LINKEDIN_ADS_ENABLED — one env var, three states, and the product is unchanged while it is off.
 *
 *   unset / anything but "read" or "true": OFF. Nothing is listed, routed, offered in zoma_status,
 *     named in any customer-facing text, or reachable through the connect pages; what the toolkit
 *     advertises and zoma_status returns is exactly what Meta, Google and X alone produce.
 *   "read": linkedin_ads_read, the zoma_status block, the connect pages. linkedin_ads_write is not
 *     listed, not routable and refused at call time (before any account lookup or LinkedIn call).
 *   "true": both tools.
 * Mock-only: there is no LinkedIn test ad account.
 */
import fs from 'fs';
import path from 'path';

jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  updateAccountTokens: jest.fn(),
}));
jest.mock('../services/linkedInAdsService', () => ({
  listAdAccounts: jest.fn(), listCampaignGroups: jest.fn(), listCampaigns: jest.fn(), listCreatives: jest.fn(),
  listTargetingFacets: jest.fn(), searchTargetingEntities: jest.fn(), getAudienceCount: jest.fn(), getAdAnalytics: jest.fn(),
  resolveTargetingCriteria: jest.fn(),
}));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { ZomaNotReadyError } from '../mcp/zomaErrors';
import { isZomaPublishWrite } from '../mcp/zomaBilling';
import { formatZomaStatus, getZomaReadiness, runZomaTool } from '../mcp/zomaOnboarding';
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';
import { getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { annotateToolkitTools } from '../mcp/toolkitToolAnnotations';
import { databricksToolView } from '../mcp/zomaDatabricksOrigin';
import { withoutUnavailableTools } from '../mcp/zomaUnavailableTools';
import { adsExperienceQuestionText, zomaAdsExperienceOptions, zomaNewToAdsSteps } from '../mcp/zomaAdsExperience';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';
import {
  LINKEDIN_HIDDEN_DIRECTORY_CLIENTS, linkedInAdsMode, linkedInAdsOfferedTo, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled, zomaToolDefinitions,
} from '../mcp/zomaToolDefinitions';
import { LINKEDIN_WRITES_NOT_AVAILABLE } from '../mcp/linkedInAdsCall';
import * as linkedInAdsService from '../services/linkedInAdsService';
import { formatZomaUsage } from '../mcp/zomaOnboarding';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { toolkitManifest, zomaMcpInstructions, zomaSkillDoc } = require('../routes/metaToolkit');

const NOW = Date.parse('2026-11-20T00:00:00Z');
const LINKEDIN = /linkedin/i;
const doc = fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8');

const liAccount = (over: Record<string, unknown> = {}) => ({
  platform: 'linkedin_ads',
  account_id: '5001',
  account_name: 'Acme',
  config: {
    account_type: 'ad_account', currency: 'USD', status: 'ACTIVE', access_token: 'LI-ACCESS-SECRET', refresh_token: 'LI-REFRESH-SECRET',
    token_expires_at: Date.parse('2099-01-01T00:00:00Z'), scopes: ['r_ads', 'r_ads_reporting', 'rw_ads'], ...over,
  },
});
const metaAccount = () => ({
  platform: 'meta', account_id: 'act_1', account_name: 'Meta',
  config: { account_type: 'ad_account', ad_account_id: 'act_1', access_token: 'm', token_expires_at: NOW + 1e9 },
});

function gatewayDeps(accounts: any[], over: Partial<MetaToolkitGatewayDeps> = {}): MetaToolkitGatewayDeps {
  return {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u-flag', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn().mockResolvedValue({ success: true }) as any,
    recordUsage: jest.fn().mockResolvedValue(true) as any,
    recordWrite: jest.fn().mockResolvedValue(true) as any,
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) } as any,
    ...over,
  };
}
const call = (deps: MetaToolkitGatewayDeps, toolName: string, args: any) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, deps);

/** No LinkedIn service function was called (the service module is mocked wholesale above). */
const expectLinkedInNeverCalled = () => {
  for (const fn of Object.values(linkedInAdsService).filter((f) => typeof f === 'function')) expect(fn).not.toHaveBeenCalled();
};

const onboardingDeps = (accounts: any[]) => ({
  getUser: jest.fn().mockResolvedValue({ userId: 'u1', email: 'a@b.co', zomaAdsExperience: 'runs_ads' }),
  listAccounts: jest.fn().mockResolvedValue(accounts),
  findLiveCustomerId: jest.fn(),
  createCustomerForUser: jest.fn(),
  resolvePaymentMethod: jest.fn().mockResolvedValue({ hasPaymentMethod: true }),
  createPaymentMethodSetupSession: jest.fn(),
  buildMetaConnectUrl: jest.fn().mockResolvedValue('https://facebook.example/connect'),
  buildLinkedInAdsConnectUrl: jest.fn().mockResolvedValue('https://www.linkedin.com/oauth/v2/authorization?state=x'),
  pagesUrl: () => 'https://api.agentweb.pro',
  now: () => NOW,
  getUsage: jest.fn(),
}) as any;

const prev = {
  li: process.env.ZOMA_LINKEDIN_ADS_ENABLED, g: process.env.ZOMA_GOOGLE_ENABLED, x: process.env.ZOMA_X_ADS_ENABLED, pay: process.env.ZOMA_REQUIRE_PAYMENT_METHOD,
};
const restore = (key: string, value: string | undefined) => (value === undefined ? delete process.env[key] : (process.env[key] = value));
afterEach(() => {
  restore('ZOMA_LINKEDIN_ADS_ENABLED', prev.li);
  restore('ZOMA_GOOGLE_ENABLED', prev.g);
  restore('ZOMA_X_ADS_ENABLED', prev.x);
  restore('ZOMA_REQUIRE_PAYMENT_METHOD', prev.pay);
  jest.clearAllMocks();
});

describe('the flag is one variable with three strict states', () => {
  it('only "read" and "true" turn anything on; everything else is off', () => {
    for (const off of [undefined, '', 'false', '1', 'TRUE', 'Read', ' read', 'yes', 'on']) {
      const env = off === undefined ? {} : { ZOMA_LINKEDIN_ADS_ENABLED: off };
      expect(linkedInAdsMode(env)).toBe('off');
      expect(linkedInAdsToolkitEnabled(env)).toBe(false);
      expect(linkedInAdsWritesEnabled(env)).toBe(false);
    }
    expect(linkedInAdsMode({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe('read');
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(false);
    expect(linkedInAdsMode({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe('full');
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
  });

  it('the Google and X flags stay strict "true" and do not react to "read"', () => {
    expect(require('../mcp/zomaToolDefinitions').googleToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'read' })).toBe(false);
    expect(require('../mcp/zomaToolDefinitions').xAdsToolkitEnabled({ ZOMA_X_ADS_ENABLED: 'read' })).toBe(false);
  });
});

describe('flag OFF: the product is exactly what Meta, Google and X alone produce', () => {
  beforeEach(() => {
    delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD;
  });

  it('the advertised tool list equals the Meta + Google + X list, and names LinkedIn nowhere', () => {
    const advertised = toolkitManifest(false);
    // ENG-3226: every list leaves out the Ad Library, which no customer can use.
    const expected = annotateToolkitTools(withoutUnavailableTools([...getMetaToolkitManifest(), ...getGoogleToolkitManifest(), ...getXAdsToolkitManifest()], true));
    expect(JSON.stringify(advertised)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(advertised)).not.toMatch(LINKEDIN);
    expect(advertised.map((t: any) => t.name)).not.toEqual(expect.arrayContaining(['linkedin_ads_read']));
    expect(JSON.stringify(zomaToolDefinitions())).not.toMatch(LINKEDIN);
  });

  it('zoma_status has no linkedin_ads block and the same fields as before', async () => {
    const r: any = await getZomaReadiness('u1', onboardingDeps([metaAccount()]));
    expect(Object.keys(r).sort()).toEqual(
      ['ads_experience', 'blocker', 'docs_url', 'email', 'google_ads', 'meta', 'next_step', 'payment', 'writes_enabled', 'x_ads'],
    );
    expect(JSON.stringify(r)).not.toMatch(LINKEDIN);
    const none: any = await getZomaReadiness('u1', onboardingDeps([]));
    expect(JSON.stringify(none)).not.toMatch(LINKEDIN);
    expect(formatZomaStatus(none)).not.toMatch(LINKEDIN);
  });

  it('no link is minted for LinkedIn and a LinkedIn connection already stored changes nothing', async () => {
    const deps = onboardingDeps([liAccount()]);
    const r: any = await getZomaReadiness('u1', deps);
    expect(deps.buildLinkedInAdsConnectUrl).not.toHaveBeenCalled();
    expect(r).not.toHaveProperty('linkedin_ads');
    expect(r.meta.ready).toBe(false);
  });

  it('customer-facing text never names LinkedIn: instructions, guide, experience, steps, hints, usage', () => {
    expect(zomaMcpInstructions()).not.toMatch(LINKEDIN);
    expect(zomaSkillDoc(doc)).not.toMatch(LINKEDIN);
    expect(zomaSkillDoc(doc)).not.toContain('zoma-linkedin');
    expect(JSON.stringify(zomaAdsExperienceOptions())).not.toMatch(LINKEDIN);
    expect(adsExperienceQuestionText('zoma_status')).not.toMatch(LINKEDIN);
    expect(zomaNewToAdsSteps().join('\n')).not.toMatch(LINKEDIN);
    expect(zomaErrorNextStep('Multiple Meta ad accounts are connected; pass account_id.')).not.toMatch(LINKEDIN);
    const usage: any = {
      start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z', toolCalls: 1,
      writes: { total: 1, confirmed: 1, mismatch: 0, unconfirmed: 0 },
      recentWrites: [{ ts: '2026-11-02T10:00:00.000Z', platform: 'linkedin_ads', action: 'CREATE', entityType: 'CAMPAIGN', verification: 'CONFIRMED', objectId: '9' }],
    };
    expect(formatZomaUsage(usage)).not.toMatch(LINKEDIN);
  });

  it('the served guide is byte-identical to the guide without the LinkedIn block (no stray blank line)', () => {
    const lines = doc.split('\n');
    const start = lines.findIndex((l) => l.trim() === '<!-- zoma-linkedin:start -->');
    const end = lines.findIndex((l) => l.trim() === '<!-- zoma-linkedin:end -->');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    // X Ads section is flag-gated (off unless ZOMA_X_ADS_ENABLED is exactly 'true'): its markers are not served.
    // Its MEDIA UPLOAD / AD_POST block (ENG-3231) has its own flag, unset here, so it is not served at all.
    const withoutBlock = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n')
      .replace(/<!-- zoma-x-media:start -->[\s\S]*?<!-- zoma-x-media:end -->\n?/g, '')
      .replace(/<!-- zoma-x:(start|end) -->\n?/g, '')
      // The product catalogs section is on by default: only its markers are not served.
      .replace(/<!-- zoma-catalogs:(start|end) -->\n?/g, '')
      // YouTube Ads section is flag-gated too (off unless ZOMA_YOUTUBE_ADS_ENABLED is read or true).
      .replace(/<!-- zoma-youtube:start -->[\s\S]*?<!-- zoma-youtube:end -->\n?/g, '');
    const stripGoogle = (text: string) => text.replace(/<!-- zoma-google:start -->[\s\S]*?<!-- zoma-google:end -->\n?/g, '');
    const keepGoogle = (text: string) => text.replace(/<!-- zoma-google:(start|end) -->\n?/g, '');
    // The title and intro (first 3 lines) name the enabled platforms (zomaSkillDocTitle); compare the body.
    const body = (text: string) => text.split('\n').slice(3).join('\n');
    expect(body(zomaSkillDoc(doc, false, false, false))).toBe(body(stripGoogle(withoutBlock)));
    expect(body(zomaSkillDoc(doc, true, false, false))).toBe(body(keepGoogle(withoutBlock)));
    expect(Buffer.byteLength(body(zomaSkillDoc(doc, false, false, false)))).toBe(Buffer.byteLength(body(stripGoogle(withoutBlock))));
    // with the X Ads section served (flag on here), exactly one blank line precedes "## Usage"
    expect(zomaSkillDoc(doc, false, false, false)).toMatch(/[^\n]\n\n## Usage\n/);
    expect(zomaSkillDoc(doc, true, false, false)).toMatch(/[^\n]\n\n## Usage\n/);
  });

  it('a LinkedIn tool call is not routed: it falls to the Meta path, and LinkedIn is never called', async () => {
    const deps = gatewayDeps([metaAccount(), liAccount()], { execute: jest.fn().mockRejectedValue(new MetaToolkitRefusal('not part of the toolkit')) as any });
    for (const tool of ['linkedin_ads_read', 'linkedin_ads_write']) {
      await expect(call(deps, tool, { action: 'LIST_CAMPAIGNS' })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(deps.recordUsage).not.toHaveBeenCalled();
    expectLinkedInNeverCalled();
  });
});

describe('flag "read": reads on, writes not listed, not routable, refused', () => {
  beforeEach(() => { process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'read'; });

  it('lists linkedin_ads_read (read-only) and not linkedin_ads_write; a Databricks view keeps the read tool only', () => {
    const tools: any[] = toolkitManifest(false);
    expect(tools.map((t) => t.name)).toContain('linkedin_ads_read');
    expect(tools.map((t) => t.name)).not.toContain('linkedin_ads_write');
    expect(tools.find((t) => t.name === 'linkedin_ads_read').annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const names = databricksToolView(tools).map((t) => t.name);
    expect(names).toContain('linkedin_ads_read');
    expect(names).not.toContain('linkedin_ads_write');
  });

  it('linkedin_ads_write is refused at call time, before any account lookup or LinkedIn call', async () => {
    const deps = gatewayDeps([liAccount()]);
    const args = { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: '77' };
    await expect(call(deps, 'linkedin_ads_write', args)).rejects.toThrow(LINKEDIN_WRITES_NOT_AVAILABLE);
    await expect(call(deps, 'linkedin_ads_write', { ...args, confirm: true, preview_token: 'v1.9999999999999.x' })).rejects.toThrow(/Standard-tier/);
    expect(deps.listAccounts).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expectLinkedInNeverCalled();
  });

  it('the refusal comes BEFORE the API-key scope check and BEFORE the paywall: an unpaid, read-only key gets the not-offered answer, no Stripe link, no funnel row', async () => {
    const paywall = jest.fn().mockRejectedValue(new ZomaNotReadyError('Start your Zoma plan: https://pay.example/checkout'));
    const deps = gatewayDeps([liAccount()], {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u-flag', keyId: 'k1', scopes: ['tools:read'] }),
      assertPublishAllowed: paywall,
    });
    // ACTIVATE is the paywalled action; the key has no tools:execute. Either would answer first if the order were wrong.
    const error: any = await call(deps, 'linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: '77' }).catch((e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toBe(LINKEDIN_WRITES_NOT_AVAILABLE);
    expect(error.message).not.toMatch(/scope|checkout|plan/i);
    expect(paywall).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
  });

  it('a read runs on the caller\'s account with the stored token, metered once as linkedin_ads, and no token is returned', async () => {
    (linkedInAdsService.listCampaigns as jest.Mock).mockResolvedValue({
      success: true, status: 200, data: { elements: [{ id: 11, name: 'C', status: 'ACTIVE', access_token: 'LEAK', refresh_token: 'LEAK2' }] },
    });
    const deps = gatewayDeps([liAccount()]);
    const result: any = await call(deps, 'linkedin_ads_read', { action: 'LIST_CAMPAIGNS' });
    expect(result).toMatchObject({ success: true, account_id: '5001', count: 1 });
    expect(linkedInAdsService.listCampaigns).toHaveBeenCalledWith('LI-ACCESS-SECRET', '5001', {});
    expect(deps.recordUsage).toHaveBeenCalledTimes(1);
    expect(deps.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'linkedin_ads_read', platform: 'linkedin_ads' }));
    expect(JSON.stringify(result)).not.toMatch(/LEAK|LI-ACCESS-SECRET|LI-REFRESH-SECRET/);
  });

  it('zoma_status: writes are off with the pending reason, the wording is honest, and no token appears', async () => {
    const r: any = await getZomaReadiness('u1', onboardingDeps([liAccount({ scopes: ['r_ads', 'r_ads_reporting'] })]));
    expect(r.linkedin_ads).toMatchObject({
      available: true, ready: true, writes_enabled: false, reason: 'linkedin_standard_tier_pending',
      accounts: [{ account_id: '5001', currency: 'USD' }],
    });
    const text = formatZomaStatus(r);
    expect(text).toContain('[x] LinkedIn Ads account connected (5001, USD)');
    expect(text).toContain('Creating or editing needs LinkedIn Standard-tier approval and only works on accounts LinkedIn has enabled for the app');
    expect(JSON.stringify(r)).not.toMatch(/LI-ACCESS-SECRET|LI-REFRESH-SECRET/);
  });

  it('an existing usable connection that already holds the read scopes is the connection: ready, and no connect link is minted', async () => {
    const deps = onboardingDeps([liAccount()]); // a portal-style row: every scope, live token
    const r: any = await getZomaReadiness('u1', deps);
    expect(r.linkedin_ads).toMatchObject({ available: true, ready: true, accounts: [{ account_id: '5001' }] });
    expect(r.linkedin_ads).not.toHaveProperty('link');
    expect(deps.buildLinkedInAdsConnectUrl).not.toHaveBeenCalled();
    // a row that cannot read reports (r_ads_reporting is missing) is not what the mode needs: it is offered a link
    const partial = onboardingDeps([liAccount({ scopes: ['r_ads'] })]);
    const p: any = await getZomaReadiness('u1', partial);
    expect(p.linkedin_ads).toMatchObject({ ready: false, link: expect.stringContaining('linkedin.com') });
    expect(partial.buildLinkedInAdsConnectUrl).toHaveBeenCalledTimes(1);
    // a row that never recorded its scopes is not judged
    const unknown = onboardingDeps([liAccount({ scopes: undefined })]);
    expect(((await getZomaReadiness('u1', unknown)) as any).linkedin_ads).toMatchObject({ ready: true });
    expect(unknown.buildLinkedInAdsConnectUrl).not.toHaveBeenCalled();
  });

  it('zoma_status with no LinkedIn connection mints the connect link and offers it', async () => {
    const deps = onboardingDeps([]);
    const r: any = await getZomaReadiness('u1', deps);
    expect(r.linkedin_ads).toMatchObject({ available: true, ready: false, writes_enabled: false, link: expect.stringContaining('linkedin.com') });
    expect(r.next_step).toContain('LinkedIn Ads account');
    expect(deps.buildLinkedInAdsConnectUrl).toHaveBeenCalledTimes(1);
  });

  it('the guide serves the LinkedIn section without the part about changes', () => {
    const served = zomaSkillDoc(doc);
    expect(served).toContain('## LinkedIn Ads (when enabled for the account)');
    expect(served).toContain('linkedin_ads_read');
    expect(served).not.toContain('linkedin_ads_write');
    expect(served).not.toMatch(/safety limit|\$1,500/);
    expect(served).not.toContain('zoma-linkedin');
  });
});

describe('flag "true": both tools', () => {
  beforeEach(() => { process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true'; });

  it('lists both; the write tool is the destructive default', () => {
    const tools: any[] = toolkitManifest(false);
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['linkedin_ads_read', 'linkedin_ads_write']));
    expect(tools.find((t) => t.name === 'linkedin_ads_write').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Databricks lists the write tool; its spend-raising confirms need the user's approval (zomaDatabricksApproval.ts).
    expect(databricksToolView(tools).map((t) => t.name)).toContain('linkedin_ads_write');
  });

  it('the write tool is routed to the LinkedIn gateway (its own surface check answers, not the Meta path)', async () => {
    const deps = gatewayDeps([liAccount()]);
    await expect(call(deps, 'linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'DELETE' }))
      .rejects.toThrow('CAMPAIGN DELETE is not part of the LinkedIn Ads toolkit surface.');
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('an array action cannot dodge the paywall: it is refused as a non-string action BEFORE the paywall, while the string ACTIVATE still meets the paywall', async () => {
    const paywall = jest.fn().mockRejectedValue(new ZomaNotReadyError('Start your Zoma plan.'));
    const blocked = gatewayDeps([liAccount()], { assertPublishAllowed: paywall });
    await expect(call(blocked, 'linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: '77' })).rejects.toThrow(MetaToolkitRefusal);
    expect(paywall).toHaveBeenCalledTimes(1);
    expect(paywall).toHaveBeenCalledWith('u-flag', { platform: 'linkedin_ads', toolName: 'linkedin_ads_write' });
    // the array never reaches it (a shape error answers first); and with the paywall open it is still refused: nothing is looked up or sent
    for (const action of [['ACTIVATE'], { 0: 'ACTIVATE' }, 7]) {
      await expect(call(blocked, 'linkedin_ads_write', { entity_type: 'CAMPAIGN', action, campaign_id: '77' })).rejects.toThrow(/action must be a string/);
    }
    expect(paywall).toHaveBeenCalledTimes(1);
    const open = gatewayDeps([liAccount()], { assertPublishAllowed: jest.fn().mockResolvedValue(undefined) });
    await expect(call(open, 'linkedin_ads_read', { action: ['LIST_CAMPAIGNS'] })).rejects.toThrow(/action must be a string/);
    await expect(call(open, 'linkedin_ads_write', { entity_type: ['CAMPAIGN'], action: 'PAUSE', campaign_id: '77' })).rejects.toThrow(/entity_type must be a string/);
    expect(open.listAccounts).not.toHaveBeenCalled();
    expectLinkedInNeverCalled();
    // and the predicate itself still reads an array the way the validator would, should one ever reach it
    expect(isZomaPublishWrite('linkedin_ads', { action: ['ACTIVATE'] })).toBe(true);
  });

  it('a non-string action whose toString throws is a refusal, never a 500: nothing stringifies it before the shape check', async () => {
    const paywall = jest.fn().mockResolvedValue(undefined);
    const deps = gatewayDeps([liAccount()], { assertPublishAllowed: paywall });
    for (const action of [{ toString: 1 }, { toString: () => { throw new Error('boom'); } }, Object.create(null), [{ toString: 1 }]]) {
      for (const tool of ['linkedin_ads_write', 'linkedin_ads_read']) {
        const error: any = await call(deps, tool, { entity_type: 'CAMPAIGN', action, campaign_id: '77' }).catch((e) => e);
        expect(error).toBeInstanceOf(MetaToolkitRefusal);
        expect(error.message).toMatch(/action must be a string/);
      }
    }
    expect(paywall).not.toHaveBeenCalled();
    expect(deps.listAccounts).not.toHaveBeenCalled();
    // and the paywall predicate itself never throws on such a value
    expect(isZomaPublishWrite('linkedin_ads', { action: { toString: 1 } })).toBe(false);
    expect(isZomaPublishWrite('linkedin_ads', { action: Object.create(null) })).toBe(false);
    expect(isZomaPublishWrite('linkedin_ads', { action: ['ACTIVATE'] })).toBe(true);
  });

  it('zoma_status: writes follow payment and a connected account that has the write consent', async () => {
    const full: any = await getZomaReadiness('u1', onboardingDeps([liAccount()]));
    expect(full.linkedin_ads).toMatchObject({ ready: true, writes_enabled: true });
    expect(full.linkedin_ads).not.toHaveProperty('reason');
    // A connection made in read mode has no rw_ads: it must be reconnected before anything can change.
    const readOnlyConsent: any = await getZomaReadiness('u1', onboardingDeps([liAccount({ scopes: ['r_ads', 'r_ads_reporting'] })]));
    expect(readOnlyConsent.linkedin_ads).toMatchObject({ ready: true, writes_enabled: false, reason: 'linkedin_reconnect_for_changes', link: expect.any(String) });
    expect(formatZomaStatus(readOnlyConsent)).toContain('reconnect LinkedIn Ads');
    // ENG-3517: a login LinkedIn refused is not a connection, whatever its stored expiry: the status offers a connect link.
    const refused: any = await getZomaReadiness('u1', onboardingDeps([liAccount({ needs_reconnect: true })]));
    expect(refused.linkedin_ads).toMatchObject({ ready: false, accounts: [], link: expect.any(String) });
  });

  it('the guide serves the part about changes too, including the default safety limit', () => {
    const served = zomaSkillDoc(doc);
    expect(served).toContain('linkedin_ads_write');
    expect(served).toMatch(/safety limit \(USD accounts only for now\).*daily budget is at most \$50.*at most 2x.*lowering a budget is always allowed.*at most \$1,500/);
    expect(served).toContain('support@agentweb.pro');
    expect(served).not.toContain('zoma-linkedin');
    expect(zomaMcpInstructions()).toContain('Meta (Facebook and Instagram) and LinkedIn ads');
  });
});

/**
 * While the Claude and ChatGPT directories are still reviewing Zoma, a caller connected from one of them is not
 * offered LinkedIn even with the flag on, so each store's reviewers see the tool list they scanned. Every other
 * client (Claude Code, Cursor, Codex, Databricks, API keys, Zoma tokens) gets LinkedIn.
 */
describe('flag "true" while a directory still reviews Zoma: ChatGPT and claude.ai callers get no LinkedIn', () => {
  beforeEach(() => {
    process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD;
  });

  const REDIRECTS: Record<string, string[]> = {
    chatgpt: ['https://chatgpt.com/connector/oauth/AymfhyoHiI15'],
    claude: ['https://claude.ai/api/mcp/auth_callback'],
    claude_code: ['http://localhost:33418/callback'],
  };
  const oauthDeps = (client: keyof typeof REDIRECTS, accounts: any[]) => gatewayDeps(accounts, {
    validateApiKey: jest.fn().mockResolvedValue(null),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u-flag', clientId: `client-${client}` }),
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue(REDIRECTS[client]),
    execute: jest.fn().mockRejectedValue(new MetaToolkitRefusal('not part of the toolkit')) as any,
  });
  const statusDeps = (accounts: any[]) => ({
    ...onboardingDeps(accounts),
    buildGoogleAdsConnectUrl: jest.fn().mockResolvedValue('https://accounts.google.com/o/oauth2/auth?state=g'),
    buildXAdsConnectUrl: jest.fn().mockResolvedValue('https://x.com/i/oauth2/authorize?state=x'),
  });
  const oauthCall = (deps: MetaToolkitGatewayDeps, toolName: string, args: any) =>
    handleMetaToolkitCall({ authorization: 'Bearer oauth-access-token', toolName, args }, deps);

  it('the held-back set is exactly the two directories in review; the flag still decides for everyone else', () => {
    expect([...LINKEDIN_HIDDEN_DIRECTORY_CLIENTS].sort()).toEqual(['chatgpt', 'claude']);
    expect(linkedInAdsOfferedTo({ directoryClient: 'chatgpt' })).toBe(false);
    expect(linkedInAdsOfferedTo({ directoryClient: 'claude' })).toBe(false);
    expect(linkedInAdsOfferedTo({})).toBe(true);
    expect(linkedInAdsOfferedTo(undefined)).toBe(true);
    delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
    expect(linkedInAdsOfferedTo({})).toBe(false);
  });

  it('a held-back caller is listed exactly the flag-off tool list; others are listed both LinkedIn tools', () => {
    const held: any[] = toolkitManifest(false, undefined, undefined, linkedInAdsOfferedTo({ directoryClient: 'chatgpt' }));
    const expected = annotateToolkitTools(withoutUnavailableTools([...getMetaToolkitManifest(), ...getGoogleToolkitManifest(), ...getXAdsToolkitManifest()], true));
    expect(JSON.stringify(held)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(held)).not.toMatch(LINKEDIN);
    const open: any[] = toolkitManifest(false, undefined, undefined, linkedInAdsOfferedTo({}));
    expect(open.map((t) => t.name)).toEqual(expect.arrayContaining(['linkedin_ads_read', 'linkedin_ads_write']));
    expect(zomaMcpInstructions(true, linkedInAdsOfferedTo({ directoryClient: 'claude' }))).not.toMatch(LINKEDIN);
  });

  it('a LinkedIn call from ChatGPT or claude.ai is not routed to LinkedIn; from Claude Code it is', async () => {
    for (const client of ['chatgpt', 'claude'] as const) {
      const deps = oauthDeps(client, [metaAccount(), liAccount()]);
      for (const tool of ['linkedin_ads_read', 'linkedin_ads_write']) {
        const error: any = await oauthCall(deps, tool, { entity_type: 'CAMPAIGN', action: 'DELETE' }).catch((e) => e);
        expect(error).toBeInstanceOf(MetaToolkitRefusal);
        expect(error.message).not.toContain('LinkedIn Ads toolkit surface');
      }
      expect(deps.recordUsage).not.toHaveBeenCalled();
    }
    expectLinkedInNeverCalled();
    const claudeCode = oauthDeps('claude_code', [liAccount()]);
    await expect(oauthCall(claudeCode, 'linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'DELETE' }))
      .rejects.toThrow('CAMPAIGN DELETE is not part of the LinkedIn Ads toolkit surface.');
  });

  it('zoma_status for a held-back caller has no LinkedIn block, link, answer option or setup step', async () => {
    for (const directoryClient of ['chatgpt', 'claude'] as const) {
      const deps = statusDeps([liAccount()]);
      const r: any = await getZomaReadiness('u1', deps, { directoryClient });
      expect(r).not.toHaveProperty('linkedin_ads');
      expect(deps.buildLinkedInAdsConnectUrl).not.toHaveBeenCalled();
      expect(formatZomaStatus(r, { directoryClient })).not.toMatch(LINKEDIN);
      const fresh = statusDeps([]);
      fresh.getUser.mockResolvedValue({ userId: 'u1', email: 'a@b.co' });
      const question: any = await runZomaTool('zoma_status', {}, { userId: 'u1', directoryClient }, fresh);
      expect(question.summary).not.toMatch(LINKEDIN);
      fresh.getUser.mockResolvedValue({ userId: 'u1', email: 'a@b.co', zomaAdsExperience: 'new_to_ads' });
      const guide: any = await runZomaTool('zoma_status', {}, { userId: 'u1', directoryClient }, fresh);
      expect(guide.summary).not.toMatch(LINKEDIN);
    }
    // everyone else still gets it
    const open: any = await getZomaReadiness('u1', statusDeps([liAccount()]));
    expect(open.linkedin_ads).toMatchObject({ ready: true });
    const fresh = statusDeps([]);
    fresh.getUser.mockResolvedValue({ userId: 'u1', email: 'a@b.co' });
    expect(((await runZomaTool('zoma_status', {}, { userId: 'u1' }, fresh)) as any).summary).toMatch(LINKEDIN);
  });

  it('a held-back caller\'s zoma_status wait compares like with like: an unchanged setup is "no change", not a false change', async () => {
    const deps = { ...statusDeps([liAccount(), metaAccount()]), sleep: jest.fn().mockResolvedValue(undefined) };
    const context = { userId: 'u1', directoryClient: 'chatgpt' as const };
    const first: any = await runZomaTool('zoma_status', {}, context, deps);
    const waited: any = await runZomaTool('zoma_status', { wait: true, since: first.setup_state }, context, deps);
    expect(waited.waited).toMatchObject({ changed: false });
    expect(waited.summary).toMatch(/^No change yet/);
  });
});
