import axios from 'axios';
import type { ConnectedAccountWithUser } from '../connectedAccountsDb';
import { googleAdsService } from '../googleAdsService';
import { getLinkedInAdsCredentials } from '../emmaLinkedInAdsCredentials';
import { boundedReadCalls } from '../linkedInAdsService';
import { getSelectedMetaAdsCredentials } from '../emmaMetaAdsCredentials';
import { getGoogleAdsCredentials } from '../../utils/secretsManager';
import { INTEGRATION_CONFIG } from '../../config/integrations';
import { resolveStackAdapt } from '../stackadapt/stackadaptConnection';
import { runStackAdaptAction } from '../stackadapt/stackadaptReporting';
import { Channel, Level, Row, DashboardError, dates, normalize, summarize, topFive, conversionLabels } from './metrics';

const TIMEOUT_MS = 10_000;
const REPORT_MS = 30_000;
const MAX_PAGES = 5;
const PAGE_SIZE = 1000;
const GOOGLE = 'https://googleads.googleapis.com/v24';
const META = `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`;
const LINKEDIN = 'https://api.linkedin.com/rest';
type Page = { rows: unknown[]; next?: string; partial?: boolean };
type Slice = { status: 'complete' | 'partial'; rows: Row[]; error?: string };
const digits = (id: unknown): string => {
  if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) throw new DashboardError('invalid_response');
  return id;
};
function responseError(error: any): DashboardError {
  if (error instanceof DashboardError) return error;
  if (error?.response?.status === 401 || error?.response?.status === 403 || error?.kind === 'unauthorized') return new DashboardError('reauthorization_required');
  if (error?.code === 'ERR_CANCELED' || error?.code === 'ECONNABORTED' || error?.name === 'AbortError') return new DashboardError('timeout');
  return new DashboardError('unavailable');
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > PAGE_SIZE) throw new DashboardError('invalid_response');
  return value;
}
function cursor(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 4096) throw new DashboardError('invalid_response');
  return value;
}
async function pages(channel: Channel, level: Level, read: (next?: string) => Promise<Page>): Promise<Slice> {
  const rows: Row[] = [], seen = new Set<string>(), ids = new Set<string>();
  let invalid = false;
  let next: string | undefined;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await read(next);
      // Fixed aggregate reports must have one row per entity. Repeated cursor/pages must not inflate totals.
      for (const raw of result.rows) {
        try {
          const row = normalize(channel, raw, level);
          if (ids.has(row.id)) { invalid = true; continue; }
          rows.push(row); ids.add(row.id);
        } catch { invalid = true; }
      }
      if (result.partial) return { rows, status: 'partial', error: invalid ? 'invalid_response' : 'pagination_incomplete' };
      next = result.next;
      if (!next) return invalid ? { rows, status: 'partial', error: 'invalid_response' } : { rows, status: 'complete' };
      if (seen.has(next)) break;
      seen.add(next);
    }
    return { rows, status: 'partial', error: invalid ? 'invalid_response' : 'pagination_incomplete' };
  } catch (error) { return { rows, status: 'partial', error: responseError(error).code }; }
}
function metadata(currency: unknown, timezone: unknown) {
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || typeof timezone !== 'string' || !timezone) throw new DashboardError('metadata_missing');
  try { dates(7, timezone, new Date()); } catch { throw new DashboardError('metadata_missing'); }
  return { currency, timezone };
}
/** Only fixed report reads. Credentials may perform the existing provider refresh + exact connection token save. */
export async function readAccount(channel: Channel, account: ConnectedAccountWithUser, viewer: string, range: number, now: Date, budgetMs: number = REPORT_MS) {  // budgetMs: what is left of the request-wide budget; never above REPORT_MS
  const cfg = account.config as any;
  let id = account.account_id, token: string, manager: string | undefined, developer: string | undefined;
  let stack: Awaited<ReturnType<typeof resolveStackAdapt>> | undefined;
  // Validate identity before even the credential getter (which can refresh).
  if (channel === 'google') {
    id = digits(cfg.customer_id);
    if (account.account_id.replace(/-/g, '') !== id) throw new DashboardError('invalid_response');
    manager = digits(cfg.login_customer_id || id);
  } else if (channel === 'meta') {
    id = digits(account.account_id.replace(/^act_/, ''));
    if (cfg.account_type !== 'ad_account' || cfg.ad_account_id && String(cfg.ad_account_id).replace(/^act_/, '') !== id) throw new DashboardError('invalid_response');
  } else if (channel === 'linkedin') { id = digits(id.replace(/^urn:li:sponsoredAccount:/, '')); if (cfg.account_type !== 'ad_account') throw new DashboardError('invalid_response'); }
  try {
    if (channel === 'google') {
      const credentials = await googleAdsService.getAccountCredentials(account.userId, id, account);
      token = credentials.accessToken;
      if (credentials.loginCustomerId !== manager) throw new DashboardError('reauthorization_required');
      developer = (await getGoogleAdsCredentials()).developerToken;
    } else if (channel === 'meta') {
      const credentials = await getSelectedMetaAdsCredentials(account, account.userId, true);
      if (credentials.accountId !== id) throw new DashboardError('reauthorization_required');
      token = credentials.accessToken;
    } else if (channel === 'linkedin') {
      const credentials = await getLinkedInAdsCredentials(account.userId, account.account_id, boundedReadCalls({ timeoutMs: TIMEOUT_MS }), account);
      if (credentials.accountId !== account.account_id) throw new DashboardError('reauthorization_required');
      token = credentials.accessToken;
    } else {
      stack = await resolveStackAdapt(viewer, account);
      if (!stack.ok) throw new DashboardError(stack.reason === 'key_unreadable' ? 'reauthorization_required' : stack.reason);
      if (stack.ownerUserId !== account.userId || stack.accountId !== account.account_id) throw new DashboardError('ambiguous');
      token = stack.token;
    }
    if (typeof token !== 'string' || !token) throw new DashboardError(channel === 'stackadapt' ? 'not_connected' : 'reauthorization_required');
  } catch (error) { throw error instanceof DashboardError ? error : new DashboardError('reauthorization_required'); }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.min(REPORT_MS, budgetMs));
  const request = async (url: string, method: 'GET' | 'POST', params?: object, data?: object): Promise<any> => {
    if (abort.signal.aborted) throw new DashboardError('timeout');
    try {
      const result = await axios.request({ url, method, params, data, timeout: TIMEOUT_MS, signal: abort.signal,
        // Rest.li syntax stays literal; encode the validated URN leaf exactly once.
        ...(channel === 'linkedin' ? { paramsSerializer: { serialize: (values: object) =>
          Object.entries(values).map(([key, value]) => `${encodeURIComponent(key)}=${key === 'accounts'
            ? `List(${encodeURIComponent(`urn:li:sponsoredAccount:${id}`)})`
            : key === 'dateRange' ? String(value) : encodeURIComponent(String(value))}`).join('&') } } : {}),
        maxRedirects: 0, maxContentLength: 2 * 1024 * 1024,
        headers: { Authorization: `Bearer ${token}`, ...(channel === 'google' ? { 'developer-token': developer, 'login-customer-id': manager } : {}),
          ...(channel === 'linkedin' ? { 'LinkedIn-Version': INTEGRATION_CONFIG.linkedinAds.apiVersion, 'X-Restli-Protocol-Version': '2.0.0' } : {}) } });
      if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data) || result.data.error) throw new DashboardError('invalid_response');
      return result.data;
    } catch (error) { throw responseError(error); }
  };
  // Reuse StackAdapt's query-only client, but bind its fetch and body read to this report deadline.
  const stackOptions = { requireCompletePageInfo: true, fetchImpl: (async (input: any, init: any) => {
    if (abort.signal.aborted) throw new DashboardError('timeout');
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    return fetch(input, { ...init, signal, redirect: 'error' });
  }) as typeof fetch };
  try {
    let info: { currency: string; timezone: string };
    let advertiser: string | undefined;
    if (channel === 'google') {
      const data = await request(`${GOOGLE}/customers/${id}/googleAds:search`, 'POST', undefined,
        { query: 'SELECT customer.id, customer.currency_code, customer.time_zone FROM customer LIMIT 1' });
      if (!Array.isArray(data.results) || data.results.length !== 1 || String(data.results[0]?.customer?.id) !== id) throw new DashboardError('invalid_response');
      info = metadata(data.results[0].customer.currencyCode, data.results[0].customer.timeZone);
    } else if (channel === 'meta') {
      const data = await request(`${META}/act_${id}`, 'GET', { fields: 'id,currency,timezone_name' });
      if (data.id !== `act_${id}`) throw new DashboardError('invalid_response');
      info = metadata(data.currency, data.timezone_name);
    } else if (channel === 'linkedin') {
      const data = await request(`${LINKEDIN}/adAccounts/${id}`, 'GET');
      if (String(data.id) !== id) throw new DashboardError('invalid_response');
      // LinkedIn adAnalytics reports dates in UTC; it does not expose an account timezone.
      info = metadata(data.currency, 'UTC');
    } else {
      const data = await runStackAdaptAction(token, { action: 'list_advertisers', first: 100 }, stackOptions);
      const advertisers = list(data.advertisers) as any[];
      if (data.truncated || data.next_cursor || advertisers.some(a => !a || typeof a.id !== 'string' || !/^[A-Za-z0-9_\-:=]{1,64}$/.test(a.id))) throw new DashboardError('ambiguous');
      const matches = cfg.advertiser_id ? advertisers.filter(a => a.id === cfg.advertiser_id) : advertisers;
      if (matches.length !== 1) throw new DashboardError('ambiguous');
      advertiser = matches[0].id;
      // Resolver/reporting currently exposes no authoritative timezone/currency. Require explicit connected-account metadata; never assume USD/UTC.
      info = metadata(cfg.currency, cfg.timezone);
    }
    const dateRange = dates(range, info.timezone, now);
    const read = async (level: Level): Promise<Slice> => {
      return pages(channel, level, async next => {
        if (channel === 'stackadapt') {
          const data = await runStackAdaptAction(token, { action: level === 'campaign' ? 'campaign_stats' : 'creative_stats',
            advertiser_id: advertiser, start_date: dateRange.startDate, end_date: dateRange.endDate }, stackOptions);
          return { rows: list(data.rows), partial: !!data.truncated };
        }
        if (channel === 'google') {
          const fields = level === 'campaign' ? 'campaign.id, campaign.name' : 'ad_group_ad.ad.id, ad_group_ad.ad.name';
          const resource = level === 'campaign' ? 'campaign' : 'ad_group_ad';
          const data = await request(`${GOOGLE}/customers/${id}/googleAds:search`, 'POST', undefined, {
            query: `SELECT ${fields}, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM ${resource} WHERE segments.date BETWEEN '${dateRange.startDate}' AND '${dateRange.endDate}'`,
            ...(next ? { pageToken: next } : {}),
          });
          // Google omits results for an empty search. Wrong-type values remain errors.
          if (data.results === undefined && typeof data.fieldMask === 'string' && !data.error) return { rows: [] };
          if (!Array.isArray(data.results) || data.results.length > 10000) throw new DashboardError('invalid_response');
          return { rows: data.results.slice(0, PAGE_SIZE), next: cursor(data.nextPageToken), partial: data.results.length > PAGE_SIZE };
        }
        if (channel === 'meta') {
          const data = await request(`${META}/act_${id}/insights`, 'GET', {
            level: level === 'campaign' ? 'campaign' : 'ad',
            fields: `${level === 'campaign' ? 'campaign_id,campaign_name' : 'ad_id,ad_name'},spend,impressions,clicks,actions,action_values`,
            time_range: JSON.stringify({ since: dateRange.startDate, until: dateRange.endDate }), time_increment: 'all_days',
            limit: PAGE_SIZE, ...(next ? { after: next } : {}),
          });
          if (data.paging !== undefined && (!data.paging || typeof data.paging !== 'object' || Array.isArray(data.paging))) throw new DashboardError('invalid_response');
          const after = cursor(data.paging?.cursors?.after);
          return { rows: list(data.data), next: data.paging?.next ? after : undefined, partial: !!data.paging?.next && !after };
        }
        const restDate = (s: string) => { const [y,m,d] = s.split('-').map(Number); return `(year:${y},month:${m},day:${d})`; };
        const start = next ? Number(next) : 0;
        const data = await request(`${LINKEDIN}/adAnalytics`, 'GET', {
          q: 'analytics', pivot: level === 'campaign' ? 'CAMPAIGN' : 'CREATIVE', timeGranularity: 'ALL',
          accounts: `List(urn:li:sponsoredAccount:${id})`,
          dateRange: `(start:${restDate(dateRange.startDate)},end:${restDate(dateRange.endDate)})`,
          fields: 'pivotValues,costInLocalCurrency,impressions,clicks,externalWebsiteConversions,conversionValueInLocalCurrency',
          start, count: PAGE_SIZE,
        });
        const rows = list(data.elements);
        const paging = data.paging;
        if (paging && (typeof paging !== 'object' || paging.start !== start || !Number.isInteger(paging.count) || paging.count < 0 ||
          paging.total !== undefined && (!Number.isInteger(paging.total) || paging.total < 0))) throw new DashboardError('invalid_response');
        const hasNext = paging?.total !== undefined ? start + rows.length < paging.total : rows.length === PAGE_SIZE;
        return { rows, next: hasNext && rows.length ? String(start + rows.length) : undefined, partial: hasNext && !rows.length };
      });
    };
    // Sequential slices share one deadline, and failure in one preserves the other.
    const campaigns = await read('campaign');
    const creatives = await read('creative');
    return { accountId: id, ...info, ...dateRange, asOf: now.toISOString(), conversionLabel: conversionLabels[channel],
      status: campaigns.status === 'complete' && creatives.status === 'complete' ? 'complete' : 'partial',
      totals: summarize(campaigns.rows), campaigns: { ...campaigns, rows: topFive(campaigns.rows) }, creatives: { ...creatives, rows: topFive(creatives.rows) } };
  } catch (error) { throw responseError(error); }
  finally { clearTimeout(timer); }
}
