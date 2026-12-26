/**
 * ENG-3817: the pinned position (HEADLINE_1, DESCRIPTION_2, ...) of each pinned text of a responsive search ad, by text.
 * Google doesn't allow the same text twice in a list.
 */
export function pinnedPositions(assets: unknown): Record<string, string> {
  const pins: Record<string, string> = Object.create(null);
  for (const a of Array.isArray(assets) ? assets : []) {
    if (typeof a?.text === 'string' && /^(HEADLINE|DESCRIPTION)_\d$/.test(String(a.pinnedField))) pins[a.text] = a.pinnedField;
  }
  return pins;
}
