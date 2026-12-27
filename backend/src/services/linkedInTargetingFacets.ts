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

/** Two included facets that LinkedIn refuses together, or undefined. Takes canonical facet URNs. */
export function facetsNotTakenTogether(includedFacetUrns: string[]): [string, string] | undefined {
  const firstOf = (names: string[]) => names.map((name) => FACET + name).find((urn) => includedFacetUrns.includes(urn));
  for (const [left, right] of NOT_TOGETHER) {
    const a = firstOf(left);
    const b = firstOf(right);
    if (a && b) return [a, b];
  }
  return undefined;
}
