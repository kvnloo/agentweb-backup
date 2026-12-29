/**
 * ENG-3938: the names behind Google's location and language ids, for the preview a person approves. Names are display only: they are
 * not part of the preview token, so a names read that fails once cannot invalidate an approval.
 */
import { MetaToolkitRefusal } from './metaToolkitErrors';

const CONSTANTS = {
  location: { from: 'geo_target_constant', name: 'canonical_name', row: (r: any) => r?.geoTargetConstant, text: (c: any) => c?.canonicalName, find: 'Find the id with google_ads_read LOCATION SEARCH.' },
  language: { from: 'language_constant', name: 'name', row: (r: any) => r?.languageConstant, text: (c: any) => c?.name, find: 'Check the Google language id.' },
} as const;
export type GoogleConstantKind = keyof typeof CONSTANTS;

/** "Springfield,Missouri,United States (1020610); ..." or, when Google can't be asked, "1020610, ... (Google location ids)". An id Google doesn't know is refused. */
export async function describeGoogleConstants(kind: GoogleConstantKind, ids: number[], query: (gaql: string) => Promise<any[]>): Promise<string> {
  const c = CONSTANTS[kind];
  const rows = await query(`SELECT ${c.from}.id, ${c.from}.${c.name} FROM ${c.from} WHERE ${c.from}.id IN (${ids.join(', ')})`).catch(() => null);
  if (!Array.isArray(rows)) return `${ids.join(', ')} (Google ${kind} ids)`;
  const names = new Map(rows.map((r) => [String(c.row(r)?.id), String(c.text(c.row(r)) ?? '').replace(/\s+/g, ' ').trim()]));
  const unknown = ids.filter((id) => !names.has(String(id)));
  if (unknown.length) throw new MetaToolkitRefusal(`Google does not know the ${kind} id${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. ${c.find} Nothing was sent.`);
  return ids.map((id) => (names.get(String(id)) ? `${names.get(String(id))} (${id})` : String(id))).join('; ');
}
