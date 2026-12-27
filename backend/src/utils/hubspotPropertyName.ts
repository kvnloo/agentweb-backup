/**
 * The name HubSpot knows a contact property by: lowercase letters, digits and underscores, starting with a letter.
 * A mapping may carry the property's label instead ("Sample One", "Job-Title"); that becomes its internal name.
 * A name that already is a valid internal name in any letter case is only lowercased, never reshaped, so a mapping to an
 * existing property (even one with a double or trailing underscore) keeps writing to that property.
 */
export function normalizeHubSpotPropertyName(key: string): string {
  const lower = key.trim().toLowerCase();
  if (/^[a-z][a-z0-9_]*$/.test(lower)) return lower;
  return lower.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}
