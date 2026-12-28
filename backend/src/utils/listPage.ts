/**
 * ENG-1611: opt-in pages for the list routes behind list_scheduled_chats, list_tasks and list_lead_lists.
 *
 * The cursor is an opaque base64url token over an offset into the list, so each route must sort its rows
 * the same way on every call.
 */
export const LIST_PAGE_MAX_LIMIT = 200;
export const LIST_PAGE_DEFAULT_LIMIT = 50;

export type ListPage = { limit: number; offset: number };

/** Encodes an offset as an opaque cursor. */
export function encodeListCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const o = parsed?.o;
    return Number.isInteger(o) && o >= 0 ? o : null;
  } catch {
    return null;
  }
}

/**
 * Returns null when the caller did not opt into pagination (no `limit`, no
 * `cursor`) so the legacy unpaged response is preserved; otherwise the clamped
 * page, or an error for malformed input.
 */
export function parseListPage(query: any): ListPage | { error: string } | null {
  const rawLimit = query?.limit;
  const rawCursor = query?.cursor;
  if ((rawLimit === undefined || rawLimit === '') && (rawCursor === undefined || rawCursor === '')) {
    return null;
  }

  let limit = LIST_PAGE_DEFAULT_LIMIT;
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit);
    if (typeof rawLimit !== 'string' && typeof rawLimit !== 'number') return { error: 'limit must be a number' };
    if (!Number.isFinite(n)) return { error: 'limit must be a number' };
    limit = Math.min(LIST_PAGE_MAX_LIMIT, Math.max(1, Math.floor(n)));
  }

  let offset = 0;
  if (rawCursor !== undefined && rawCursor !== '') {
    if (typeof rawCursor !== 'string') return { error: 'cursor is invalid' };
    const decoded = decodeCursor(rawCursor);
    if (decoded === null) return { error: 'cursor is invalid' };
    offset = decoded;
  }

  return { limit, offset };
}

/** One page of `rows`; nextCursor is null on the last page. */
export function pageOf<T>(rows: T[], page: ListPage): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(page.offset, page.offset + page.limit);
  const nextOffset = page.offset + items.length;
  return { items, nextCursor: items.length > 0 && nextOffset < rows.length ? encodeListCursor(nextOffset) : null };
}

/** Newest first by createdAt; rows with the same or no date are ordered by `idKey`, so the order never changes between two pages. */
export function newestFirst(idKey: string) {
  const time = (row: any) => new Date(row?.createdAt || 0).getTime() || 0;
  return (a: any, b: any): number => time(b) - time(a) || String(a?.[idKey]).localeCompare(String(b?.[idKey]));
}
