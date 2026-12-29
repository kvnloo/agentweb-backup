/**
 * LinkedIn targeting facets that callers often name wrongly, and the name LinkedIn takes.
 * LinkedIn refuses the wrong name ("Failed to fully deserialize expression").
 */
const FACET_ALIASES = new Map([
  ['urn:li:adTargetingFacet:jobTitles', 'urn:li:adTargetingFacet:titles'],
  ['urn:li:adTargetingFacet:functions', 'urn:li:adTargetingFacet:jobFunctions'],
]);

/** The facet URN LinkedIn takes; a name without an alias is returned as it is. */
export function canonicalTargetingFacet(facetUrn: string): string {
  return FACET_ALIASES.get(facetUrn) ?? facetUrn;
}

const FACET = 'urn:li:adTargetingFacet:';

/**
 * Facets LinkedIn does not take together in one campaign's include targeting, from its reference:
 * https://learn.microsoft.com/en-us/linkedin/shared/references/v2/ads/targeting-criteria-facet-urns
 */
const NOT_TOGETHER: Array<[string[], string[]]> = [
  [['titles', 'titlesAll', 'titlesPast'], ['seniorities', 'jobFunctions']],
  [['employers', 'employersAll', 'employersPast'], ['industries', 'staffCountRanges']],
];

/** Facets LinkedIn takes only in the include targeting (same reference). */
const INCLUDE_ONLY = ['ageRanges', 'genders', 'groups', 'interfaceLocales'];

/** Why LinkedIn refuses this targeting, for the agent; undefined if none of the rules above applies. Takes canonical facet URNs. */
export function targetingRefusal(included: string[], excluded: string[]): string | undefined {
  const firstOf = (names: string[], urns: string[]) => names.map((name) => FACET + name).find((urn) => urns.includes(urn));
  for (const [left, right] of NOT_TOGETHER) {
    const a = firstOf(left, included);
    const b = firstOf(right, included);
    if (a && b) return `LinkedIn does not take ${a} and ${b} together in targeting_include. Keep one of them.`;
  }
  const includeOnly = firstOf(INCLUDE_ONLY, excluded);
  if (includeOnly) return `LinkedIn takes ${includeOnly} only in targeting_include, not in targeting_exclude.`;
  const staffCount = `${FACET}staffCountRanges`;
  if (included.includes(staffCount) && excluded.includes(staffCount)) {
    return `LinkedIn takes ${staffCount} in targeting_include or in targeting_exclude, not in both.`;
  }
  return undefined;
}
