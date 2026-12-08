/**
 * A file path a caller names inside a landing page's repository. It ends up in a GitHub API URL signed with the organisation token, which
 * reaches every repository, and the URL parser the HTTP client uses reads an encoded dot-dot as a real one, a backslash as a slash, and
 * drops tabs and newlines. So a path is accepted segment by segment, and every segment is encoded before it goes into a URL.
 */
const MAX_REPO_FILE_PATH = 1024;

export const REPO_FILE_PATH_RULE =
  `Pass a plain relative path inside the repository, such as app/page.tsx, of at most ${MAX_REPO_FILE_PATH} characters: no "." or ".." parts, no "%" or backslashes, no space at either end, and nothing under .github/.`;

export function isSafeRepoFilePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_REPO_FILE_PATH) return false;
  // A "%" is refused as well as encoded: an already-encoded path would otherwise silently name a different file.
  if (path.includes('%') || path.includes('\\')) return false;
  // A space at either end is almost always a slip in the caller's text; refused, so a path names exactly the file it appears to name.
  if (path !== path.trim()) return false;
  if (Array.from(path).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return false;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  if (segments[0].toLowerCase() === '.github') return false;
  try {
    encodeURIComponent(path); // throws on half of a surrogate pair
  } catch {
    return false;
  }
  return true;
}

/** The path as it may be put into a GitHub contents URL: every segment encoded, so nothing in it is read as URL structure. */
export function encodeRepoFilePath(path: string): string {
  const segments = path.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) throw new Error('Invalid file path');
  return segments.map(encodeURIComponent).join('/');
}
