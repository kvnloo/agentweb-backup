import { requireMetaRows } from './metaToolkitErrors';

/** ENG-3597: a check that something belongs to an account must see all of them, not only Meta's first page. */
const MAX_PAGES = 50;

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
    const after = last.paging.cursors?.after;
    if (typeof after !== 'string' || !after || seen.has(after)) break;
    seen.add(after);
    last = await read(path, { ...params, after });
    data.push(...requireMetaRows(last, 'Could not read from Meta: Meta request failed. Nothing was changed.'));
  }
  return { ...first, data, paging: last.paging };
}
