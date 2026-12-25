/**
 * ENG-3756: an AD_CREATIVE LIST an agent can read. A large account's creatives came back in one answer (2 MB for 1,590).
 * A list over the size limit is now answered in pages of short rows. A list that fits is answered as before.
 * Zoma only: Emma keeps the whole list, which she reads from S3.
 */
import { describeIgnoredCampaignScope, describeScope } from '../services/agentMode/metaListScope';
import { MetaToolkitRefusal } from './metaToolkitErrors';

/** Characters of JSON one answer's creatives may take, about 20,000 tokens. */
export const CREATIVE_LIST_MAX_CHARS = 60_000;

/** Enough to recognise a creative; AD_CREATIVE GET returns the rest. */
const SHORT_FIELDS = ['id', 'name', 'status', 'object_type', 'title'] as const;

/** The advertised cursor argument, worded as on the other Zoma tools that page. */
export const CREATIVE_LIST_AFTER_PROP = {
  type: 'string',
  description: 'AD_CREATIVE LIST only. Paging cursor: paging.cursors.after from the previous page. Omit for the first page.',
} as const;

const isCreativeList = (args: any): boolean => args?.entity_type === 'AD_CREATIVE' && args?.action === 'LIST';

/** The cursor a call sends, at the top level or in params. An empty one means the first page. */
function sentCursor(args: any): unknown {
  return [args?.after, args?.params?.after].find((v) => v !== undefined && v !== null && v !== '' && v !== false);
}

/** Refuses a cursor this read would ignore, before Meta is asked. */
export function assertCreativeListCursor(args: any): void {
  const after = sentCursor(args);
  if (after === undefined) return;
  if (!isCreativeList(args)) throw new MetaToolkitRefusal('after works only with entity_type AD_CREATIVE and action LIST. Send this call without it.');
  if (typeof after !== 'string' && typeof after !== 'number') throw new MetaToolkitRefusal('after must be paging.cursors.after from the previous page, as text.');
}

/** The answer of a call, with an AD_CREATIVE LIST that is too large cut into pages. Any other answer is returned as it is. */
export function pagedCreativeList(args: any, result: any): any {
  if (!isCreativeList(args) || result?.success !== true || !Array.isArray(result.creatives)) return result;
  const all: any[] = result.creatives;
  const cursor = sentCursor(args);
  if (cursor === undefined && JSON.stringify(all).length <= CREATIVE_LIST_MAX_CHARS) return result;

  const start = cursor === undefined ? 0 : all.findIndex((c) => String(c?.id) === String(cursor)) + 1;
  if (cursor !== undefined && start === 0) {
    throw new MetaToolkitRefusal('after is not a creative in this list, or it was deleted since the previous page. Start again without after.');
  }
  const creatives: any[] = [];
  let chars = 2; // the brackets
  for (const creative of all.slice(start)) {
    const row = Object.fromEntries(SHORT_FIELDS.filter((f) => creative?.[f] !== undefined).map((f) => [f, creative[f]]));
    chars += JSON.stringify(row).length + 1;
    if (creatives.length && chars > CREATIVE_LIST_MAX_CHARS) break;
    creatives.push(row);
  }

  const end = start + creatives.length;
  const more = end < all.length;
  const unread = result.hasMore === true; // Meta had more than the read could take in
  const ignoredCampaign = result.scopeIgnored?.campaign_id;
  const where = describeScope(result.scope, { campaignScopable: false });
  const message = [
    creatives.length
      ? `Creatives ${start + 1} to ${end} of ${all.length}${unread ? ' read' : ''}${where}, in short form.`
      : `No more creatives after this one${where}.`,
    more ? `This is not the whole list: for the next page, repeat the call with after = "${creatives[creatives.length - 1].id}".` : 'This is the last page.',
    'For everything about one creative, use AD_CREATIVE GET with params.creative_id.',
    ...(unread ? ['Meta had more creatives than could be read, so do NOT conclude a creative is absent. Narrow the request with ad_set_id.'] : []),
  ].join(' ') + (ignoredCampaign ? describeIgnoredCampaignScope(String(ignoredCampaign)) : '');

  // What the list leaves out goes before the rows, as in buildListResult.
  return {
    success: true,
    message,
    complete: false,
    hasMore: more || unread,
    totalCount: all.length,
    ...(more ? { paging: { cursors: { after: String(creatives[creatives.length - 1].id) } } } : {}),
    scope: result.scope ?? {},
    ...(result.scopeIgnored ? { scopeIgnored: result.scopeIgnored } : {}),
    creatives,
  };
}
