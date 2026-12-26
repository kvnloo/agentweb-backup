export type Channel = 'google' | 'meta' | 'linkedin' | 'stackadapt';
export type Level = 'campaign' | 'creative';
export class DashboardError extends Error {
  constructor(readonly code: 'unauthenticated' | 'forbidden' | 'invalid_query' | 'reauthorization_required' | 'metadata_missing' | 'invalid_response' | 'timeout' | 'ambiguous' | 'not_connected' | 'unavailable') { super(code); }
}
export interface Metrics {
  spend: number | null; impressions: number | null; clicks: number | null;
  conversions: number | null; conversionValue: number | null;
  ctr: number | null; cpa: number | null; roas: number | null;
}
export interface Row extends Metrics { id: string; name: string | null }
export const conversionLabels: Record<Channel, string> = {
  google: 'Google Ads conversions / conversions_value', meta: 'Meta purchase / purchase action value',
  linkedin: 'LinkedIn externalWebsiteConversions / conversionValueInLocalCurrency', stackadapt: 'StackAdapt conversions (value unavailable)',
};
export function dates(range: number, timezone: string, now: Date): { startDate: string; endDate: string } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (key: string) => parts.find(p => p.type === key)!.value;
  const today = Date.parse(`${part('year')}-${part('month')}-${part('day')}T00:00:00Z`);
  return { startDate: new Date(today - range * 86400000).toISOString().slice(0, 10), endDate: new Date(today - 86400000).toISOString().slice(0, 10) };
}
const number = (x: unknown): number | null => {
  if ((typeof x !== 'number' && typeof x !== 'string') || (typeof x === 'string' && !/^\d+(\.\d+)?$/.test(x))) return null;
  const n = Number(x); return Number.isFinite(n) && n >= 0 ? n : null;
};
const divide = (a: number | null, b: number | null) => a !== null && b !== null && b > 0 ? a / b : null;
function ratios(m: Omit<Metrics, 'ctr' | 'cpa' | 'roas'>): Metrics {
  return { ...m, ctr: divide(m.clicks, m.impressions), cpa: divide(m.spend, m.conversions), roas: divide(m.conversionValue, m.spend) };
}
const action = (a: unknown) => {
  if (a === undefined) return null;
  if (!Array.isArray(a) || a.some(x => !x || typeof x.action_type !== 'string')) throw new DashboardError('invalid_response');
  const matches = a.filter(x => x.action_type === 'purchase');
  if (matches.length > 1) throw new DashboardError('invalid_response');
  return number(matches[0]?.value);
};
export function normalize(channel: Channel, raw: any, level: Level): Row {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DashboardError('invalid_response');
  let id: unknown, name: unknown, spend: unknown, impressions: unknown, clicks: unknown, conversions: unknown, value: unknown;
  if (channel === 'google') {
    const entity = level === 'campaign' ? raw.campaign : raw.adGroupAd?.ad;
    id = entity?.id; name = entity?.name;
    if (!raw.metrics || typeof raw.metrics !== 'object' || Array.isArray(raw.metrics)) throw new DashboardError('invalid_response');
    const m = raw.metrics; const micros = number(m.costMicros);
    spend = micros === null ? null : micros / 1e6;
    impressions = m.impressions; clicks = m.clicks; conversions = m.conversions; value = m.conversionsValue;
  } else if (channel === 'meta') {
    id = level === 'campaign' ? raw.campaign_id : raw.ad_id; name = level === 'campaign' ? raw.campaign_name : raw.ad_name;
    spend = raw.spend; impressions = raw.impressions; clicks = raw.clicks;
    conversions = action(raw.actions); value = action(raw.action_values);
  } else if (channel === 'linkedin') {
    if (!Array.isArray(raw.pivotValues) || raw.pivotValues.length !== 1) throw new DashboardError('invalid_response');
    id = raw.pivotValues[0]; spend = raw.costInLocalCurrency; impressions = raw.impressions; clicks = raw.clicks;
    conversions = raw.externalWebsiteConversions; value = raw.conversionValueInLocalCurrency;
  } else {
    id = raw.id; name = raw.name; spend = raw.spend; impressions = raw.impressions; clicks = raw.clicks; conversions = raw.conversions;
  }
  if (typeof id !== 'string' || !id || id.length > 200) throw new DashboardError('invalid_response');
  return { id, name: typeof name === 'string' ? name.slice(0, 300) : null,
    ...ratios({ spend: number(spend), impressions: number(impressions), clicks: number(clicks), conversions: number(conversions), conversionValue: number(value) }) };
}
export function summarize(rows: Metrics[]): Metrics {
  const sum = (key: keyof Metrics) => rows.length === 0 || rows.some(r => r[key] === null) ? null : rows.reduce((a, r) => a + r[key]!, 0);
  return ratios({ spend: sum('spend'), impressions: sum('impressions'), clicks: sum('clicks'), conversions: sum('conversions'), conversionValue: sum('conversionValue') });
}
export function topFive(rows: Row[]): Row[] {
  const key = rows.some(r => r.conversions !== null && r.conversions > 0) ? 'conversions' : 'clicks';
  return [...rows].sort((a,b) => (b[key] ?? -1) - (a[key] ?? -1) || a.id.localeCompare(b.id)).slice(0, 5);
}
