/**
 * Zoma's tools/list against the Claude connectors directory and ChatGPT apps directory mechanical rules:
 *  - every tool has a title (Tool.title and annotations.title), short and without a client's name;
 *  - read and delete split tools advertise only the input properties their own actions use;
 *  - no advertised description sends the model to a tool Zoma does not advertise.
 * The manifest is built with every optional provider and flag on, so no tool escapes the checks.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../mcp/metaToolkitGateway', () => ({
  authenticateMetaToolkitCaller: jest.fn(),
  handleMetaToolkitCall: jest.fn(),
  MetaToolkitAuthError: class extends Error {},
}));

import { toolkitManifest } from '../routes/metaToolkit';
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';
import { getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { getLinkedInAdsToolkitManifest } from '../mcp/linkedInAdsToolkitManifest';
import { getToolkitToolTitle } from '../mcp/toolkitToolAnnotations';
import { ZOMA_UNAVAILABLE_TOOLS } from '../mcp/zomaUnavailableTools';

type Tool = { name: string; title?: string; description: string; inputSchema: any; annotations: Record<string, unknown> };

const FLAGS: Record<string, string> = {
  ZOMA_GOOGLE_ENABLED: 'true',
  ZOMA_X_ADS_ENABLED: 'true',
  ZOMA_LINKEDIN_ADS_ENABLED: 'true',
  ZOMA_MEASUREMENT_REPORTS_ENABLED: 'true',
};
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(FLAGS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const k of Object.keys(FLAGS)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** What tools/list sends with every flag on. */
const advertised = () => toolkitManifest(true) as unknown as Tool[];
const find = (name: string) => advertised().find((t) => t.name === name)!;
const props = (name: string) => Object.keys(find(name).inputSchema.properties).sort();
const paramsProps = (name: string) => Object.keys(find(name).inputSchema.properties.params?.properties ?? {}).sort();

describe('titles', () => {
  it('every advertised tool carries its table title as Tool.title and annotations.title', () => {
    const tools = advertised();
    expect(tools.length).toBeGreaterThan(40);
    for (const t of tools) {
      expect([t.name, getToolkitToolTitle(t.name)]).toEqual([t.name, expect.any(String)]);
      expect([t.name, t.title, t.annotations.title]).toEqual([t.name, getToolkitToolTitle(t.name), getToolkitToolTitle(t.name)]);
    }
  });

  it('tools hidden today (zomaUnavailableTools.ts) and every manifest tool before filtering also have a title', () => {
    const unfiltered = [
      ...getMetaToolkitManifest(undefined, { measurementReports: true }),
      ...getGoogleToolkitManifest(),
      ...getXAdsToolkitManifest(),
      ...getLinkedInAdsToolkitManifest(true),
    ].map((t: { name: string }) => t.name);
    const missing = [...new Set([...unfiltered, ...ZOMA_UNAVAILABLE_TOOLS])].filter((n) => !getToolkitToolTitle(n));
    expect(missing).toEqual([]);
  });

  it('titles are short, Title Case, unique, and never name a client', () => {
    const titles = advertised().map((t) => t.title as string);
    expect(new Set(titles).size).toBe(titles.length);
    for (const title of titles) {
      expect(title.length).toBeLessThanOrEqual(40);
      expect(title).toMatch(/^[A-Z]/);
      expect(title).not.toMatch(/claude|anthropic|chatgpt|openai|\bmcp\b/i);
    }
  });
});

describe('read and delete split tools advertise only their own inputs', () => {
  // Names that only a create / update takes. None may appear on a read or delete tool.
  const META_WRITE_PARAMS = [
    'spend_cap', 'daily_budget', 'lifetime_budget', 'budget_amount', 'bid_amount', 'bid_strategy', 'targeting', 'status', 'name',
    'objective', 'image_url', 'video_url', 'carousel_cards', 'placement_assets', 'link_url', 'body', 'title', 'page_id', 'confirm',
  ];
  const GOOGLE_WRITE_PROPS = [
    'status', 'amount', 'cpc_bid', 'cpc_bid_ceiling', 'keywords', 'headlines', 'descriptions', 'final_url', 'name', 'data', 'asset_type',
    'budget_resource_name', 'bidding_strategy', 'biddable', 'resource_name', 'location_target_ids', 'type',
  ];

  it('meta_ads_read: ids, entity, action and the read-only params', () => {
    expect(props('meta_ads_read')).toEqual(['account_id', 'action', 'ad_id', 'ad_set_id', 'after', 'campaign_id', 'entity_type', 'params']);
    expect(paramsProps('meta_ads_read')).toEqual(['ad_format', 'creative_id', 'dataset_id', 'location_types', 'q', 'type']);
    for (const p of META_WRITE_PARAMS) expect([p, paramsProps('meta_ads_read').includes(p)]).toEqual([p, false]);
  });

  it('meta_ads_delete: no params at all (ARCHIVE / DELETE take none)', () => {
    expect(props('meta_ads_delete')).toEqual(
      ['account_id', 'action', 'ad_id', 'ad_set_id', 'campaign_id', 'confirm', 'confirm_recent_spend', 'entity_type', 'preview_token'],
    );
  });

  it('google_ads_read and google_ads_remove: no write-only properties', () => {
    expect(props('google_ads_read')).toEqual(['action', 'ad_group_resource_name', 'campaign_id', 'campaign_resource_name', 'customer_id', 'entity_type', 'query']);
    expect(props('google_ads_remove')).toEqual(['action', 'campaign_resource_name', 'confirm', 'criterion_resource_name', 'customer_id', 'entity_type', 'preview_token']); // ENG-3184: CAMPAIGN REMOVE
    for (const p of GOOGLE_WRITE_PROPS) {
      expect([p, props('google_ads_read').includes(p)]).toEqual([p, false]);
      expect([p, props('google_ads_remove').includes(p)]).toEqual([p, false]);
    }
  });

  it('google_ads_remove says in its title and first sentence that it can remove a campaign (ENG-3184)', () => {
    const t = find('google_ads_remove');
    expect(t.title).toMatch(/campaign/i);
    expect(t.description.split('. ')[0]).toMatch(/campaign/i);
  });

  it('audience read / delete keep their own properties', () => {
    expect(props('zoma_audiences_read')).toEqual(['account_id', 'action', 'audience_id']);
    expect(props('zoma_audiences_delete')).toEqual(['account_id', 'action', 'audience_id', 'confirm', 'confirm_in_use', 'preview_token']);
  });

  it('every required property is still advertised', () => {
    for (const t of advertised()) {
      for (const r of t.inputSchema.required ?? []) expect([t.name, r, r in t.inputSchema.properties]).toEqual([t.name, r, true]);
    }
  });

  it('the advertised action and entity enums are unchanged', () => {
    const enums = (name: string) => [find(name).inputSchema.properties.action.enum, find(name).inputSchema.properties.entity_type?.enum];
    expect(enums('meta_ads_read')).toEqual([
      ['LIST', 'GET', 'PREVIEW', 'SEARCH', 'GET_MATCH_QUALITY'],
      ['CAMPAIGN', 'AD_SET', 'AD_CREATIVE', 'AD', 'CUSTOM_AUDIENCE', 'TARGETING', 'PAGE', 'DATASET'],
    ]);
    expect(enums('meta_ads_write')[0]).toEqual(['CREATE', 'UPDATE', 'COPY', 'UPLOAD_IMAGE', 'UPLOAD_VIDEO', 'BULK_CREATE']);
    expect(enums('meta_ads_delete')).toEqual([['ARCHIVE', 'DELETE'], ['CAMPAIGN', 'AD_SET', 'AD']]);
    expect(enums('google_ads_read')).toEqual([
      ['LIST', 'SEARCH'],
      ['BUDGET', 'CAMPAIGN', 'AD_GROUP', 'KEYWORD', 'AD', 'BIDDING_STRATEGY', 'CONVERSION_ACTION', 'CAMPAIGN_CONVERSION_GOAL', 'LOCATION'],
    ]);
    expect(enums('google_ads_write')[0]).toEqual(['CREATE', 'UPDATE', 'ADD', 'ADD_NEGATIVE', 'UPLOAD']);
    expect(enums('google_ads_remove')).toEqual([['REMOVE'], ['CAMPAIGN', 'KEYWORD']]); // ENG-3184: CAMPAIGN REMOVE added on purpose
    expect(enums('zoma_audiences_read')[0]).toEqual(['LIST', 'GET', 'LIST_AD_SETS']);
    expect(enums('zoma_audiences_delete')[0]).toEqual(['DELETE']);
  });

  it('the write tools keep their full schema', () => {
    expect(paramsProps('meta_ads_write')).toEqual(expect.arrayContaining(['spend_cap', 'daily_budget', 'targeting', 'image_url', 'page_id']));
    expect(props('google_ads_write')).toEqual(expect.arrayContaining(['amount', 'status', 'keywords', 'headlines', 'confirm', 'preview_token']));
  });
});

describe('descriptions name only advertised tools', () => {
  /** snake_case words shaped like a tool name (a verb or a provider prefix). */
  const TOOL_LIKE = /\b(?:list|get|call|read|search|create|update|delete|run|send|zoma|meta|ads|google|x_ads|linkedin)_[a-z0-9_]*[a-z0-9]\b/g;
  /** Tool-shaped words that are not tool names. */
  const NOT_TOOLS: Record<string, string> = {
    search_predicted_ctr: 'a Google Ads quality score component named in call_google_ads_reporting_api',
  };

  function descriptions(node: any, out: string[] = []): string[] {
    if (node && typeof node === 'object') {
      if (typeof node.description === 'string') out.push(node.description);
      for (const v of Object.values(node)) if (v && typeof v === 'object') descriptions(v, out);
    }
    return out;
  }

  it('every tool name a description mentions is itself advertised', () => {
    const tools = advertised();
    const names = new Set(tools.map((t) => t.name));
    const propNames = new Set<string>();
    const collectProps = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.properties && typeof node.properties === 'object') Object.keys(node.properties).forEach((k) => propNames.add(k));
      Object.values(node).forEach(collectProps);
    };
    tools.forEach((t) => collectProps(t.inputSchema));

    const unknown: string[] = [];
    for (const t of tools) {
      for (const text of descriptions(t)) {
        for (const word of text.match(TOOL_LIKE) ?? []) {
          if (names.has(word) || propNames.has(word) || NOT_TOOLS[word]) continue;
          unknown.push(`${t.name}: ${word}`);
        }
      }
    }
    expect([...new Set(unknown)]).toEqual([]);
  });

  it('the Emma-only wording is gone from the Zoma copy', () => {
    const all = JSON.stringify(advertised());
    for (const s of ['list_connected_accounts', 'list_meta_pages', 'read_tool_response', 'search_tool_response', 'legacy adAccount config', 'without a connected Meta account']) {
      expect([s, all.includes(s)]).toEqual([s, false]);
    }
  });
});
