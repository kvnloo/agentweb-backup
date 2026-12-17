/**
 * A value that must be exactly one segment of a URL path sent with a platform credential (the Vercel team token reaches every project). The
 * URL parser the HTTP client uses reads "/", "\", "..", "%2e%2e" and tabs or newlines as structure, so only the characters that ids and
 * domain names are made of get through.
 */
export function urlPathSegment(value: unknown): string {
  if (typeof value !== 'string' || value === '.' || value === '..' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error('Invalid identifier');
  }
  return value;
}
