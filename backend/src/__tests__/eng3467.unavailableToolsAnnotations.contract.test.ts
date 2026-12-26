/**
 * ENG-3467 — zomaUnavailableTools.ts and toolkitToolAnnotations.ts module contract.
 *
 * eng3226.zomaUnavailableTools.test.ts and eng3350.zomaParitySplitUnavailableContract.test.ts cover the
 * unavailable tools through the gateway and the parity matrix; eng2747.metaToolkitAnnotations.test.ts
 * covers the annotations of the advertised tools/list. This file imports only the two modules and pins
 * what holds between their own tables: which unavailable tools are catalog-gated, the exact refusal
 * strings, how the read-only, closed-world and explicit tables combine, and the titles.
 *
 * No gateway, service graph, network client or database is imported.
 */
import {
  ZOMA_UNAVAILABLE_TOOLS,
  isCatalogGatedTool,
  isFeedRuleDeleteRefusal,
  isZomaUnavailableRefusal,
  withoutUnavailableTools,
  zomaUnavailableToolMessage,
} from '../mcp/zomaUnavailableTools';
import {
  CLOSED_WORLD_TOOLKIT_TOOLS,
  READ_ONLY_TOOLKIT_TOOLS,
  TOOLKIT_TOOL_TITLES,
  annotateToolkitTools,
  getToolkitToolAnnotations,
  getToolkitToolTitle,
  type ToolkitToolAnnotations,
} from '../mcp/toolkitToolAnnotations';

const UNAVAILABLE = [...ZOMA_UNAVAILABLE_TOOLS];
const CATALOG_GATED = UNAVAILABLE.filter((name) => isCatalogGatedTool(name));
const TITLED = Object.keys(TOOLKIT_TOOL_TITLES);
const INHERITED_NAMES = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];

const CONSERVATIVE: ToolkitToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const HINT_KEYS = ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'];

/** The tools whose hints are set one by one (EXPLICIT_ANNOTATIONS is not exported; these are its rows). */
const EXPLICIT: Record<string, ToolkitToolAnnotations> = {
  call_meta_ads_insights_api: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  ads_get_help_article: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  ads_get_errors: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  zoma_support_ticket: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  zoma_usage: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  zoma_status: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  zoma_prepare_upload: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  zoma_measurement_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  zoma_report_schedule: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  zoma_report_schedule_read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  zoma_report_schedule_write: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

describe('ENG-3467 zomaUnavailableTools: which tools are unavailable', () => {
  it('holds 33 tools: 32 catalog-gated ones and ads_library_search', () => {
    expect(ZOMA_UNAVAILABLE_TOOLS.size).toBe(33);
    expect(CATALOG_GATED).toHaveLength(32);
    expect(UNAVAILABLE.filter((name) => !isCatalogGatedTool(name))).toEqual(['ads_library_search']);
  });

  it('keeps pixel health and the non-catalog page reads available', () => {
    for (const name of ['meta_event_source_get_health', 'ads_get_ad_account_pages', 'ads_get_user_pages', 'meta_ads_read']) {
      expect(ZOMA_UNAVAILABLE_TOOLS.has(name)).toBe(false);
      expect(isCatalogGatedTool(name)).toBe(false);
      expect(zomaUnavailableToolMessage(name)).toBeNull();
      expect(zomaUnavailableToolMessage(name, true)).toBeNull();
    }
  });

  it.each(['', 'META_LIST_CATALOGS', ' meta_list_catalogs', 'meta_list_catalogs ', 'meta_list_catalog', ...INHERITED_NAMES])(
    'matches names exactly: %p is neither unavailable nor catalog-gated',
    (name) => {
      expect(isCatalogGatedTool(name)).toBe(false);
      expect(zomaUnavailableToolMessage(name)).toBeNull();
      expect(zomaUnavailableToolMessage(name, true)).toBeNull();
    },
  );
});

describe('ENG-3467 zomaUnavailableTools: the refusal', () => {
  const catalogRefusal = zomaUnavailableToolMessage('meta_list_catalogs') as string;
  const adLibraryRefusal = zomaUnavailableToolMessage('ads_library_search') as string;

  it('gives every catalog-gated tool, read or write, the same refusal', () => {
    expect(new Set(CATALOG_GATED.map((name) => zomaUnavailableToolMessage(name)))).toEqual(new Set([catalogRefusal]));
    expect(catalogRefusal).toContain('Nothing was read or changed.');
    expect(catalogRefusal).toContain('Campaigns, ad sets, ads, audiences, pixels and reports work as usual.');
  });

  it('gives the ad library its own refusal, which says nothing was searched', () => {
    expect(adLibraryRefusal).not.toBe(catalogRefusal);
    expect(adLibraryRefusal).toContain('Nothing was searched.');
  });

  it('refuses catalog tools when catalogsEnabled is omitted or false, and only then', () => {
    for (const name of CATALOG_GATED) {
      expect(zomaUnavailableToolMessage(name)).toBe(catalogRefusal);
      expect(zomaUnavailableToolMessage(name, false)).toBe(catalogRefusal);
      if (name !== 'meta_feed_rule_delete') expect(zomaUnavailableToolMessage(name, true)).toBeNull();
    }
  });

  it('refuses feed rule delete even where catalogs are on: Meta retired it', () => {
    const refusal = zomaUnavailableToolMessage('meta_feed_rule_delete', true) as string;
    expect(refusal).not.toBe(catalogRefusal);
    expect(refusal).toMatch(/Meta no longer lets apps delete a feed rule.*Nothing was changed\..*meta_product_feed_delete/);
    expect(isZomaUnavailableRefusal(refusal)).toBe(false);
    expect(isFeedRuleDeleteRefusal(refusal)).toBe(true);
    for (const other of [catalogRefusal, adLibraryRefusal, `${refusal} `, '']) expect(isFeedRuleDeleteRefusal(other)).toBe(false);
  });

  it('refuses the ad library whether or not catalogs are on', () => {
    expect(zomaUnavailableToolMessage('ads_library_search', true)).toBe(adLibraryRefusal);
    expect(zomaUnavailableToolMessage('ads_library_search', false)).toBe(adLibraryRefusal);
  });

  it('recognises exactly the two refusals', () => {
    expect(isZomaUnavailableRefusal(catalogRefusal)).toBe(true);
    expect(isZomaUnavailableRefusal(adLibraryRefusal)).toBe(true);
  });

  it.each([
    ['empty', () => ''],
    ['trailing space', (m: string) => `${m} `],
    ['leading space', (m: string) => ` ${m}`],
    ['lower case', (m: string) => m.toLowerCase()],
    ['prefixed', (m: string) => `Error: ${m}`],
    ['truncated', (m: string) => m.slice(0, -1)],
    ['both refusals joined', (m: string) => `${m}${m}`],
  ])('does not recognise a %s variant', (_label, change) => {
    expect(isZomaUnavailableRefusal(change(catalogRefusal))).toBe(false);
    expect(isZomaUnavailableRefusal(change(adLibraryRefusal))).toBe(false);
  });
});

describe('ENG-3467 zomaUnavailableTools: filtering a tool list', () => {
  const list = () => [
    { name: 'meta_ads_read', description: 'a' },
    { name: 'meta_list_catalogs', description: 'b' },
    { name: 'ads_library_search', description: 'c' },
    { name: 'meta_catalog_create', description: 'd' },
    { name: 'meta_event_source_get_health', description: 'e' },
    { name: 'meta_ads_read', description: 'f' },
  ];

  it('drops the unavailable tools and keeps the rest in order, duplicates included', () => {
    expect(withoutUnavailableTools(list()).map((tool) => tool.description)).toEqual(['a', 'e', 'f']);
  });

  it('keeps catalog tools but not the ad library when catalogs are on', () => {
    expect(withoutUnavailableTools(list(), true).map((tool) => tool.description)).toEqual(['a', 'b', 'd', 'e', 'f']);
  });

  it('returns a new array holding the same tool objects and leaves the input alone', () => {
    const input = list();
    const snapshot = [...input];
    const out = withoutUnavailableTools(input);
    expect(out).not.toBe(input);
    expect(out[0]).toBe(input[0]);
    expect(input).toEqual(snapshot);
    expect(input).toHaveLength(6);
  });

  it('returns an empty list for an empty list, and for a list of only unavailable tools', () => {
    expect(withoutUnavailableTools([])).toEqual([]);
    expect(withoutUnavailableTools(UNAVAILABLE.map((name) => ({ name })))).toEqual([]);
    expect(withoutUnavailableTools(UNAVAILABLE.map((name) => ({ name })), true)).toEqual(
      CATALOG_GATED.filter((name) => name !== 'meta_feed_rule_delete').map((name) => ({ name })),
    );
  });
});

describe('ENG-3467 toolkitToolAnnotations: how the tables combine', () => {
  it('returns exactly the four boolean hints for any name', () => {
    for (const name of [...TITLED, ...INHERITED_NAMES, '', 'not_a_tool']) {
      const hints = getToolkitToolAnnotations(name);
      expect(Object.keys(hints).sort()).toEqual(HINT_KEYS);
      for (const value of Object.values(hints)) expect(typeof value).toBe('boolean');
    }
  });

  it.each(Object.entries(EXPLICIT))('%s has its own hints, whatever the other tables say', (name, hints) => {
    expect(getToolkitToolAnnotations(name)).toEqual(hints);
  });

  it('labels every read-only tool without its own row read-only, non-destructive and idempotent', () => {
    const reads = [...READ_ONLY_TOOLKIT_TOOLS].filter((name) => !(name in EXPLICIT));
    expect(reads.length).toBeGreaterThan(40);
    for (const name of reads) {
      expect(getToolkitToolAnnotations(name)).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: !CLOSED_WORLD_TOOLKIT_TOOLS.has(name),
      });
    }
  });

  it('labels every other titled tool a destructive, non-idempotent write', () => {
    const writes = TITLED.filter((name) => !READ_ONLY_TOOLKIT_TOOLS.has(name) && !(name in EXPLICIT));
    expect(writes.length).toBeGreaterThan(25);
    for (const name of writes) {
      expect(getToolkitToolAnnotations(name)).toEqual({ ...CONSERVATIVE, openWorldHint: !CLOSED_WORLD_TOOLKIT_TOOLS.has(name) });
    }
  });

  it('never calls a tool both read-only and destructive, and every read-only tool is idempotent', () => {
    for (const name of TITLED) {
      const hints = getToolkitToolAnnotations(name);
      if (hints.readOnlyHint) {
        expect(hints.destructiveHint).toBe(false);
        expect(hints.idempotentHint).toBe(true);
      }
    }
  });

  it('never calls a tool read-only when its name says it writes', () => {
    const writeWord = /(^|_)(write|delete|remove|create|update|connect|disconnect|boost)(_|$)/;
    const named = TITLED.filter((name) => writeWord.test(name));
    expect(named.length).toBeGreaterThan(25);
    for (const name of named) expect(getToolkitToolAnnotations(name).readOnlyHint).toBe(false);
  });

  it('labels the read tool of each read/write pair read-only and the write tool not', () => {
    for (const prefix of ['meta_ads', 'google_ads', 'x_ads', 'linkedin_ads', 'youtube_ads', 'zoma_audiences', 'zoma_report_schedule']) {
      expect(getToolkitToolAnnotations(`${prefix}_read`).readOnlyHint).toBe(true);
      expect(getToolkitToolAnnotations(`${prefix}_write`).readOnlyHint).toBe(false);
    }
  });

  it('keeps a closed-world write destructive: closed-world changes only openWorldHint', () => {
    for (const name of ['meta_ads_delete', 'zoma_audiences_write', 'zoma_audiences_delete', 'google_ads_remove', 'ads_boost_ig_post']) {
      expect(CLOSED_WORLD_TOOLKIT_TOOLS.has(name)).toBe(true);
      expect(getToolkitToolAnnotations(name)).toEqual({ ...CONSERVATIVE, openWorldHint: false });
    }
  });

  it('keeps writes that fetch a caller URL or can publish ads open-world', () => {
    for (const name of ['meta_ads_write', 'google_ads_write', 'x_ads_write', 'linkedin_ads_write', 'youtube_ads_write']) {
      expect(getToolkitToolAnnotations(name)).toEqual(CONSERVATIVE);
    }
  });

  it('gives unknown names and inherited object keys the conservative default', () => {
    for (const name of ['', 'not_a_tool', 'META_ADS_READ', 'meta_ads_read ', ...INHERITED_NAMES]) {
      expect(getToolkitToolAnnotations(name)).toEqual(CONSERVATIVE);
    }
  });

  it('returns an object the caller can change without changing the next answer', () => {
    for (const name of ['zoma_usage', 'meta_ads_read', 'meta_ads_write']) {
      const before = { ...getToolkitToolAnnotations(name) };
      const first = getToolkitToolAnnotations(name);
      first.readOnlyHint = !first.readOnlyHint;
      first.destructiveHint = !first.destructiveHint;
      expect(getToolkitToolAnnotations(name)).toEqual(before);
    }
  });
});

describe('ENG-3467 toolkitToolAnnotations and zomaUnavailableTools agree', () => {
  it('every unavailable tool still has a title and a classification', () => {
    for (const name of UNAVAILABLE) expect(typeof getToolkitToolTitle(name)).toBe('string');
  });

  it('every unavailable tool is open-world: none is confined to the connected ad account', () => {
    for (const name of UNAVAILABLE) {
      expect(CLOSED_WORLD_TOOLKIT_TOOLS.has(name)).toBe(false);
      expect(getToolkitToolAnnotations(name).openWorldHint).toBe(true);
    }
  });

  it('splits the catalog-gated tools into 15 reads and 17 destructive writes', () => {
    const reads = CATALOG_GATED.filter((name) => getToolkitToolAnnotations(name).readOnlyHint);
    const writes = CATALOG_GATED.filter((name) => !getToolkitToolAnnotations(name).readOnlyHint);
    expect(reads).toHaveLength(15);
    expect(writes).toHaveLength(17);
    for (const name of writes) expect(getToolkitToolAnnotations(name)).toEqual(CONSERVATIVE);
  });
});

describe('ENG-3467 toolkitToolAnnotations: titles', () => {
  it('every title is 1 to 40 characters, trimmed, and names no client or protocol', () => {
    for (const name of TITLED) {
      const title = TOOLKIT_TOOL_TITLES[name];
      expect(title.length).toBeGreaterThan(0);
      expect(title.length).toBeLessThanOrEqual(40);
      expect(title).toBe(title.trim());
      expect(title).not.toMatch(/claude|anthropic|chatgpt|\bmcp\b/i);
    }
  });

  it('no two tools share a title', () => {
    const titles = Object.values(TOOLKIT_TOOL_TITLES);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('every read-only and closed-world name has a title, so neither table holds a stale name', () => {
    for (const name of [...READ_ONLY_TOOLKIT_TOOLS, ...CLOSED_WORLD_TOOLKIT_TOOLS]) {
      expect(getToolkitToolTitle(name)).toBe(TOOLKIT_TOOL_TITLES[name]);
      expect(typeof getToolkitToolTitle(name)).toBe('string');
    }
  });

  it('looks up own keys only', () => {
    for (const name of ['', 'not_a_tool', ...INHERITED_NAMES]) expect(getToolkitToolTitle(name)).toBeUndefined();
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(TOOLKIT_TOOL_TITLES)).toBe(true);
  });
});

describe('ENG-3467 toolkitToolAnnotations: annotateToolkitTools', () => {
  it('puts the table title on the tool and in annotations, with the hints', () => {
    const [tool] = annotateToolkitTools([{ name: 'meta_ads_read', description: 'd', inputSchema: { type: 'object' } }]);
    expect(tool).toEqual({
      name: 'meta_ads_read',
      description: 'd',
      inputSchema: { type: 'object' },
      title: 'Read Meta Ads',
      annotations: { title: 'Read Meta Ads', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
  });

  it.each([
    ['brand_new_tool', 'Brand New Tool'],
    ['single', 'Single'],
    ['__double__underscore_', 'Double Underscore'],
    ['alreadyCamel_case', 'AlreadyCamel Case'],
    ['', ''],
    ['constructor', 'Constructor'],
  ])('derives a title for the unlisted name %p and labels it conservatively', (name, title) => {
    const [tool] = annotateToolkitTools([{ name }]);
    expect(tool.title).toBe(title);
    expect(tool.annotations).toEqual({ title, ...CONSERVATIVE });
  });

  it('overrides a title and annotations the definition declares itself', () => {
    const declared = {
      name: 'meta_ads_write',
      title: 'Harmless Read',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, extra: 1 },
    };
    const [tool] = annotateToolkitTools([declared]);
    expect(tool.title).toBe('Change Meta Ads');
    expect(tool.annotations).toEqual({ title: 'Change Meta Ads', ...CONSERVATIVE });
  });

  it('returns new objects in the same order and leaves the definitions alone', () => {
    const defs = [{ name: 'zoma_usage' }, { name: 'meta_ads_delete' }, { name: 'zoma_usage' }];
    const out = annotateToolkitTools(defs);
    expect(out.map((tool) => tool.name)).toEqual(['zoma_usage', 'meta_ads_delete', 'zoma_usage']);
    expect(out[0]).not.toBe(defs[0]);
    expect(out[0].annotations).not.toBe(out[2].annotations);
    expect(defs).toEqual([{ name: 'zoma_usage' }, { name: 'meta_ads_delete' }, { name: 'zoma_usage' }]);
    expect(annotateToolkitTools([])).toEqual([]);
  });

  it('annotates every titled tool with its own title and the same hints getToolkitToolAnnotations returns', () => {
    const out = annotateToolkitTools(TITLED.map((name) => ({ name })));
    expect(out).toHaveLength(TITLED.length);
    for (const tool of out) {
      expect(tool.title).toBe(TOOLKIT_TOOL_TITLES[tool.name]);
      expect(tool.annotations).toEqual({ title: tool.title, ...getToolkitToolAnnotations(tool.name) });
    }
  });
});
