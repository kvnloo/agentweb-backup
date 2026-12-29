import { requireMetaRows } from './metaToolkitErrors';

/** ENG-3597: a check that something belongs to an account must see all of them, not only Meta's first page. */
const MAX_PAGES = 50;

/** Meta may leave out `cursors` and send only the link to the next page, which has the cursor in it. */
function cursorOf(next: unknown): string | null {
  try { return new URL(String(next)).searchParams.get('after'); } catch { return null; }
}

/** The cursor of the page after this one. Null when there is no next page, or when Meta names one without a cursor. */
export function nextCursor(paging: any): string | null {
  const after = paging?.next ? paging.cursors?.after || cursorOf(paging.next) : null;
  return typeof after === 'string' && after ? after : null;
}

/** ENG-3970: Meta's cursors, with `after` taken from the link to the next page when Meta sends only that. */
export function cursorsOf(paging: any): any {
  const after = paging?.cursors?.after ? null : nextCursor(paging);
  return after ? { ...paging.cursors, after } : paging?.cursors;
}

/**
 * The first page's response with the rows of every later page added. `paging` is the last page's, so `paging.next` is
 * still set when not everything was read. A first page without a list is returned as it is, for the caller to judge.
 */
export async function readAllPages(
  read: (path: string, params: Record<string, string>) => Promise<any>, path: string, params: Record<string, string>,
): Promise<any> {
  const first = await read(path, params);
  if (!Array.isArray(first?.data)) return first;
  const data = [...first.data];
  const seen = new Set<string>();
  let last = first;
  for (let page = 1; page < MAX_PAGES && last.paging?.next; page += 1) {
    const after = nextCursor(last.paging);
    if (!after || seen.has(after)) break;
    seen.add(after);
    last = await read(path, { ...params, after });
    data.push(...requireMetaRows(last, 'Could not read from Meta: Meta request failed. Nothing was changed.'));
  }
  return { ...first, data, paging: last.paging };
}

/** Whether the next page Meta offers has any rows. True when that cannot be told: a list is never called complete on a guess. */
export async function hasRowsAfter(
  read: (path: string, params: Record<string, string>) => Promise<any>, path: string, paging: any,
): Promise<boolean> {
  const after = paging?.cursors?.after || cursorOf(paging?.next);
  if (typeof after !== 'string' || !after) return true;
  try {
    const next = await read(path, { fields: 'id', limit: '1', after });
    return !Array.isArray(next?.data) || next.data.length > 0;
  } catch {
    return true;
  }
}

/** ENG-3712: one Meta read per catalog of the business, for every catalog it has. */
const READS_AT_A_TIME = 5;
/** Leaves room for the reads before it: many agents stop waiting for a tool after 60 seconds. */
export const CATALOG_READS_MS = 30_000;

/**
 * Runs `read` for each item, a few at a time, and keeps the order. After CATALOG_READS_MS no new item is started, so
 * `results` can be shorter than `items`; it always covers the first ones, without gaps.
 */
export async function readForEach<T, R>(
  items: readonly T[], read: (item: T) => Promise<R>, now: () => number = Date.now,
): Promise<{ results: R[]; complete: boolean }> {
  const deadline = now() + CATALOG_READS_MS;
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length && now() < deadline) {
      const i = next;
      next += 1;
      try {
        results[i] = await read(items[i]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: READS_AT_A_TIME }, worker));
  return { results, complete: results.length === items.length };
}
