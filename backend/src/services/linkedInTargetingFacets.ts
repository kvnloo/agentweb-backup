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
