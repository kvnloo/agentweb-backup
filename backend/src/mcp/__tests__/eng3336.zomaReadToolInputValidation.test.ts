/**
 * ENG-3336 — Zoma MCP read-tool input validation, mock-only (zero network).
 *  1. Malformed / empty account ids, inverted or invalid date ranges, and out-of-bounds
 *     limit / pagination are rejected.
 *  2. Every invalid path is the one structured refusal (MetaToolkitRefusal, which the route turns
 *     into an isError tool result) — never a raw TypeError — and no upstream fetch happens.
 *  3. Wrong-type-but-truthy values (arrays, objects, numbers) are refused, not String()-coerced.
 */
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { runZomaAdsReport, type ZomaAdsReportDeps } from '../zomaAdsReport';
import { measurementRange } from '../zomaMeasurementReport';
import { executeActivityLogRead } from '../metaToolkitDiagnostics';
import { resolveMetaToolkitAdAccount, __resetActiveMetaAccountCache } from '../metaToolkitGateway';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const account = { platform: 'meta', account_id: '111', config: { ad_account_id: '111', access_token: 'tok', account_type: 'ad_account' } } as any;

/** A call that never fails because of the network: any fetch is a contract violation. */
async function expectRefusedWithoutFetch(run: () => Promise<unknown>, fetchSpy: jest.Mock) {
  const err = await run().then(() => null, (e) => e);
  expect(err).toBeInstanceOf(MetaToolkitRefusal);
  expect(typeof err.message).toBe('string');
  expect(err.message.length).toBeGreaterThan(0);
  expect(fetchSpy).not.toHaveBeenCalled();
}

describe('zoma_ads_report arguments', () => {
  const deps = (): ZomaAdsReportDeps & { fetch: jest.Mock } => ({ fetch: jest.fn(), graphBaseUrl: 'https://graph.test/v25.0' });

  it.each<[string, Record<string, unknown>]>([
    ['inverted range', { since: '2026-11-30', until: '2026-11-01' }],
    ['since without until', { since: '2026-11-01' }],
    ['until without since', { until: '2026-11-01' }],
    ['impossible calendar date', { since: '2026-02-30', until: '2026-03-01' }],
    ['wrong date format', { since: '11/01/2026', until: '11/30/2026' }],
    ['empty since', { since: '', until: '2026-11-01' }],
    ['array since (truthy, coerces to a valid date)', { since: ['2026-11-01'], until: '2026-11-30' }],
    ['array until', { since: '2026-11-01', until: ['2026-11-30'] }],
    ['numeric since', { since: 20261101, until: '2026-11-30' }],
    ['object since', { since: { toString: () => '2026-11-01' }, until: '2026-11-30' }],
    ['unknown preset', { date_preset: 'last_9000d' }],
    ['array preset (truthy, coerces to a valid preset)', { date_preset: ['last_7d'] }],
    ['array level (truthy, coerces to a valid level)', { level: ['account'] }],
    ['unknown level', { level: 'ad' }],
    ['too many campaign ids', { campaign_ids: Array.from({ length: 51 }, (_, i) => String(i + 1)) }],
    ['non-numeric campaign id', { campaign_ids: ['abc'] }],
    ['campaign_ids not a list', { campaign_ids: '123' }],
  ])('%s → refusal, no Graph fetch', async (_name, args) => {
    const d = deps();
    await expectRefusedWithoutFetch(() => runZomaAdsReport(account, '111', args, d), d.fetch);
  });

  it.each(['', 'act_', 'abc', '../me', '111/../222'])('malformed account id %p → refusal, no Graph fetch', async (id) => {
    const d = deps();
    await expectRefusedWithoutFetch(() => runZomaAdsReport(account, id, {}, d), d.fetch);
  });

  it('a valid explicit range still reaches Graph once', async () => {
    const d = deps();
    d.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) });
    const report = await runZomaAdsReport(account, '111', { since: '2026-11-01', until: '2026-11-30' }, d);
    expect(report.date_range).toEqual({ since: '2026-11-01', until: '2026-11-30' });
    expect(d.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('zoma measurement report range', () => {
  it.each<[string, Record<string, unknown>]>([
    ['inverted range', { since: '2026-11-30', until: '2026-11-01' }],
    ['span beyond the cap', { since: '2026-01-01', until: '2026-11-30' }],
    ['impossible date', { since: '2026-13-01', until: '2026-13-02' }],
    ['array since (truthy, coerces to a valid date)', { since: ['2026-11-01'], until: '2026-11-30' }],
    ['array preset', { date_preset: ['last_7d'] }],
    ['unsupported preset', { date_preset: 'maximum' }],
  ])('%s → refusal', (_name, args) => {
    expect(() => measurementRange(args, NOW)).toThrow(MetaToolkitRefusal);
  });

  it('valid preset and explicit range still resolve', () => {
    expect(measurementRange({ date_preset: 'last_7d' }, NOW)).toEqual({ since: '2026-12-03', until: '2026-12-09' });
    expect(measurementRange({ since: '2026-11-01', until: '2026-11-30' }, NOW)).toEqual({ since: '2026-11-01', until: '2026-11-30' });
  });
});

describe('ads_get_activity_log limit, pagination and range', () => {
  const graph = () => ({ get: jest.fn().mockResolvedValue({ data: { data: [] } }) });
  const creds = { accountId: '111', accessToken: 'tok' };

  it.each<[string, Record<string, unknown>]>([
    ['limit 0', { limit: 0 }],
    ['limit above 100', { limit: 101 }],
    ['negative limit', { limit: -5 }],
    ['fractional limit', { limit: 1.5 }],
    ['string limit', { limit: '10' }],
    ['NaN limit', { limit: Number.NaN }],
    ['non-string cursor', { after: 123 }],
    ['array cursor', { after: ['abc'] }],
    ['inverted ISO range', { since: '2026-11-30', until: '2026-11-01' }],
    ['inverted unix range', { since: '1764460800', until: '1761955200' }],
    ['bad since', { since: 'yesterday' }],
    ['unknown argument', { offset: 10 }],
  ])('%s → refusal, no Graph read', async (_name, args) => {
    const g = graph();
    await expectRefusedWithoutFetch(() => executeActivityLogRead(args, creds, g as any), g.get);
  });

  it.each(['', 'act_', 'abc'])('malformed resolved account id %p → refusal, no Graph read', async (accountId) => {
    const g = graph();
    await expectRefusedWithoutFetch(() => executeActivityLogRead({}, { accountId, accessToken: 'tok' }, g as any), g.get);
  });

  it('in-bounds limit, cursor and ordered range still read once', async () => {
    const g = graph();
    await executeActivityLogRead({ limit: 100, after: 'cur', since: '2026-11-01', until: '2026-11-30' }, creds, g as any);
    expect(g.get).toHaveBeenCalledTimes(1);
    expect(g.get.mock.calls[0][1].params).toMatchObject({ limit: 100, after: 'cur', since: '2026-11-01', until: '2026-11-30' });
  });
});

describe('requested Meta account_id shape', () => {
  const deps = () => ({ listAccounts: jest.fn(async () => [account]), now: () => NOW, accountSpend: jest.fn() }) as any;
  beforeEach(() => __resetActiveMetaAccountCache());

  it.each<[string, unknown]>([
    ['empty string', ''],
    ['whitespace', '   '],
    ['bare act_ prefix', 'act_'],
    ['non-numeric', 'abc'],
    ['array (truthy, coerces to a connected id)', ['111']],
    ['object', { id: '111' }],
    ['boolean', true],
  ])('%s → structured refusal before any account lookup', async (_name, requested) => {
    const d = deps();
    await expectRefusedWithoutFetch(() => resolveMetaToolkitAdAccount('u1', requested, d), d.listAccounts);
    expect(d.accountSpend).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['omitted', undefined],
    ['null', null],
    ['plain id', '111'],
    ['act_ id', 'act_111'],
    ['numeric id', 111],
  ])('%s still resolves to the connected account', async (_name, requested) => {
    await expect(resolveMetaToolkitAdAccount('u1', requested, deps())).resolves.toBe('111');
  });
});
