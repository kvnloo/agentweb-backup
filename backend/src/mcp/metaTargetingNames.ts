/**
 * ENG-3942: what the ids in an ad set's targeting stand for, for the preview a person approves. Meta targets by the id; a name the agent
 * sent beside it may belong to something else. Display only: never part of the preview token, and a failed read leaves the names out.
 */
type MetaGet = (path: string, params: Record<string, string>) => Promise<any>;

/** More places than this (zip code lists can hold thousands) are counted, not named. */
const MAX_PLACES = 200;
/** Meta's detailed targeting lists. Any other list of ids (audiences, publisher lists, a field Meta adds later) gets no line rather than a wrong one. */
const DETAIL_LISTS = [
  'interests', 'behaviors', 'life_events', 'industries', 'income', 'net_worth', 'family_statuses', 'user_adclusters', 'work_employers', 'work_positions',
  'education_schools', 'education_majors', 'home_ownership', 'home_type', 'home_value', 'household_composition', 'generation', 'moms', 'office_type', 'politics', 'ethnic_affinity',
];

/** Geo lists by name, only entries with a key: {cities: ["2478130"]}. */
function placeKeys(geo: any): Record<string, string[]> {
  const lists = geo && typeof geo === 'object' ? Object.entries(geo).filter((e): e is [string, any[]] => Array.isArray(e[1])) : [];
  return Object.fromEntries(lists.map(([list, items]) => [list, items.flatMap((x) => (x?.key !== undefined ? [String(x.key)] : []))] as const).filter(([, keys]) => keys.length));
}

/** Interests, behaviors and the like in one or more {interests: [{id}], behaviors: [{id}]} specs, as "interests:6003306084421". */
const detailKeys = (specs: any[]): string[] => [...new Set(specs.flatMap((spec) => (spec && typeof spec === 'object' ? Object.entries(spec) : []))
  .flatMap(([list, items]) => (Array.isArray(items) && DETAIL_LISTS.includes(list) ? items : []).map((x) => `${list}:${x?.id ?? x}`))
  .filter((key) => /:\d{6,}$/.test(key)))];

const oneLine = (parts: unknown[]) => [...new Set(parts.filter(Boolean).map((p) => String(p).replace(/\s+/g, ' ').trim()))].join(', ');

export async function metaTargetingNameLines(targeting: any, accountId: string, get: MetaGet): Promise<string[]> {
  const places = async (label: string, geo: any): Promise<string[]> => {
    const lists = placeKeys(geo);
    const count = Object.values(lists).flat().length;
    if (!count) return [];
    if (count > MAX_PLACES) return [`${label}: ${count}, too many to name here`];
    const found = (await get('search', { type: 'adgeolocationmeta', ...Object.fromEntries(Object.entries(lists).map(([list, keys]) => [list, JSON.stringify(keys)])) }))?.data;
    if (!found || typeof found !== 'object') return [];
    const name = (list: string, key: string) => {
      const p = found[list]?.[key];
      return `${oneLine([p?.name, p?.primary_city, p?.region, p?.country_name]) || 'no name at Meta'} (${key})`;
    };
    return [`${label}: ${Object.entries(lists).flatMap(([list, keys]) => keys.map((key) => name(list, key))).join('; ')}`];
  };
  const details = async (label: string, specs: any[]): Promise<string[]> => {
    const keys = detailKeys(specs);
    if (!keys.length) return [];
    // With the list each id is in: asked by id alone (id_list), Meta knows no employer, job title, school or field of study.
    const typed = keys.map((key) => ({ type: key.split(':')[0], id: key.split(':')[1] }));
    const rows = (await get(`act_${accountId.replace(/^act_/, '')}/targetingvalidation`, { targeting_list: JSON.stringify(typed) }))?.data;
    if (!Array.isArray(rows)) return [];
    const names = new Map(rows.map((r: any) => [`${r?.type}:${r?.id}`, oneLine([r?.name])]));
    return [`${label}: ${typed.map(({ type, id }) => `${names.get(`${type}:${id}`) || 'no name at Meta'} (${id})`).join('; ')}`];
  };
  const { flexible_spec: flexible, exclusions, geo_locations: geo, excluded_geo_locations: geoOut, ...top } = targeting && typeof targeting === 'object' ? targeting : {} as any;
  const groups = await Promise.all([
    places('Places', geo), places('Places left out', geoOut),
    details('Interests and other details', [top, ...(Array.isArray(flexible) ? flexible : [])]), details('Interests and other details left out', [exclusions]),
  ].map((group) => group.catch(() => [] as string[])));
  const lines = groups.flat();
  return lines.length ? [`What the ids in this targeting stand for, as Meta names them:\n${lines.map((l) => `- ${l}`).join('\n')}`] : [];
}

/** Its own short-lived client: with the toolkit's shared one, a rate limit on these optional reads would fail the whole preview. */
export async function readMetaTargetingNames(userId: string, accountId: string, targeting: any): Promise<string[]> {
  const { agentModeService } = await import('../services/agentModeService');
  const axios = (await import('axios')).default;
  const { accessToken } = await agentModeService.getToolkitMetaGraphCredentials(userId, accountId);
  const http = axios.create({ timeout: 8_000, baseURL: `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}/` });
  return metaTargetingNameLines(targeting, accountId, async (path, params) => (await http.get(path, { params: { ...params, access_token: accessToken } })).data);
}
