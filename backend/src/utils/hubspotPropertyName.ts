/**
 * The name HubSpot knows a contact property by: lowercase letters, digits and underscores, starting with a letter.
 * A mapping may carry the property's label instead ("Sample One", "Job-Title"); that becomes its internal name.
 * A name that already is a valid internal name is left exactly as it is, so a mapping to an existing property
 * (even one with a double underscore) keeps writing to that property.
 */
export function normalizeHubSpotPropertyName(key: string): string {
  if (/^[a-z][a-z0-9_]*$/.test(key)) return key;
  return key.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}
