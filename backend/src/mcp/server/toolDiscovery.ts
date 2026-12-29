/**
 * Progressive disclosure for the external MCP surface (ENG-983, ENG-463 child 2).
 *
 * `tools/list` used to return every non-internal tool (~70 schemas loaded into
 * the caller's context every turn). It now returns only the job-shaped workflow
 * layer (ENG-982/ENG-1004), the core Emma session tools, and one discovery tool,
 * `emma_search_tools`. The granular catalogue is still registered and still
 * callable by name — it is just found on demand instead of preloaded.
 *
 * This is NOT authorization. `registry.execute()` still runs any named tool,
 * and internal/internalOnly semantics are unchanged (ENG-974). Discovery only
 * ever returns tools that `getToolDefinitions()` already exposes externally.
 */

import { mcpToolRegistry } from './registry';
import { jsonResult } from './toolHelpers';
import { WORKFLOW_TOOL_NAMES } from './workflowTools';
import { LANDING_WORKFLOW_TOOL_NAMES } from './landingWorkflowTools';
import { PUBLISH_WORKFLOW_TOOL_NAMES } from './publishWorkflowTools';

export const SEARCH_TOOL_NAME = 'emma_search_tools';

/** Core conversational surface — talking to Emma herself. */
const SESSION_TOOL_NAMES = [
  'emma_create_session',
  'emma_send_message',
  'emma_get_session',
  'emma_answer_question_deck',
  'emma_launch_work_plan',
  'emma_answer_work_plan_input',
] as const;

/** Resolved lazily so a module mock of either workflow file cannot crash import. */
export function listedToolNames(): string[] {
  return [
    ...(WORKFLOW_TOOL_NAMES ?? []),
    ...(LANDING_WORKFLOW_TOOL_NAMES ?? []),
    ...(PUBLISH_WORKFLOW_TOOL_NAMES ?? []),
    ...SESSION_TOOL_NAMES,
    // ENG-1034: the anonymous demo tool must be visible to be tried.
    'emma_review_site',
    SEARCH_TOOL_NAME,
  ];
}

/**
 * Tools listed only for an aw_ key that explicitly holds their opt-in scope.
 * Most MCP clients can only call tools that appear in tools/list, so a scope
 * grant is useless unless the gated tool (and what it needs) is listed too.
 * Listing is still not authorization: the scope gate in mcpServer.ts and
 * registry.execute() decides every call.
 */
const SCOPE_LISTED_TOOL_NAMES: Record<string, string[]> = {
  'email:read': ['read_email', 'list_connected_accounts'],
  // list_lead_lists gives the listId a preview needs.
  'smartlead:read': ['list_smartlead_campaigns', 'get_smartlead_campaign_stats', 'preview_smartlead_push', 'get_smartlead_push_status'],
  // A runId comes from get_smartlead_push_status, which needs smartlead:read: agents get both scopes.
  'smartlead:control': ['pause_smartlead_push', 'cancel_smartlead_push'],
  'lemlist:read': ['list_lemlist_campaigns', 'get_lemlist_campaign_sequence', 'list_lemlist_senders', 'get_lemlist_campaign_stats', 'get_lemlist_campaign_reply_settings', 'preview_lemlist_push'],
  'memory:org': ['save_org_memory', 'delete_org_memory'],
  // plan ids come from list_gtm_plans / manage_gtm_plan, which a key that can run tools can call (found with emma_search_tools, not in the default list)
  'gtm:email': ['send_gtm_status_report'],
  // ENG-3250: a knowledge key holds tools:read at most besides. It is offered the write tools its scope gates, plus (below)
  // list_knowledge_bases to find a kb_id, and read_knowledge_base_files when it also holds tools:read.
  'knowledge:write': ['create_knowledge_base_file', 'update_knowledge_base_file_content'],
  'knowledge:delete': ['delete_knowledge_base_file'],
};

/**
 * ENG-2491: tools offered only to a caller whose org has the connection they read from (they ship dark). Such a tool
 * is never in tools/list or emma_search_tools results unless `connectedToolNamesFor` says the caller has it. Not
 * authorization either: the handler resolves the caller's own connection on every call.
 */
export const CONNECTION_GATED_TOOL_NAMES: readonly string[] = ['call_stackadapt_reporting_api'];

/** Which connection-gated tools this caller may be offered. Any failure offers none. */
export async function connectedToolNamesFor(userId: unknown): Promise<Set<string>> {
  const names = new Set<string>();
  if (typeof userId !== 'string' || !userId) return names;
  try {
    const { hasStackAdaptConnection } = await import('../../services/stackadapt/stackadaptConnection');
    if (await hasStackAdaptConnection(userId)) names.add('call_stackadapt_reporting_api');
  } catch (err) {
    console.warn('[MCP] connection check failed; connection-gated tools stay hidden:', (err as Error)?.message);
  }
  return names;
}

/** What an external client sees in `tools/list`. `grantedScopes` is set only for api_key sessions. */
export function getListedToolDefinitions(grantedScopes?: string[], connectedTools?: ReadonlySet<string>): any[] {
  const listed = new Set(listedToolNames());
  for (const name of CONNECTION_GATED_TOOL_NAMES) if (connectedTools?.has(name)) listed.add(name);
  for (const scope of grantedScopes ?? []) {
    for (const name of SCOPE_LISTED_TOOL_NAMES[scope] ?? []) listed.add(name);
  }
  // An agent that may write org memory needs list_memories (scope org) to find the id of one it wants to delete. list_memories is a read, so
  // it is offered only to a key that can call it (tools:read or tools:execute): a memory:org-only key would be offered it and then refused.
  if ((grantedScopes ?? []).includes('memory:org') && (grantedScopes ?? []).some(s => s === 'tools:read' || s === 'tools:execute')) {
    listed.add('list_memories');
  }
  // content:publish: the landing page publisher, and what it takes to find a page and stage a change on it (the two draft publishers are
  // listed for everyone, since previews need no scope). None of these is registered read-only, so only a key with tools:execute can call them.
  if ((grantedScopes ?? []).includes('content:publish') && (grantedScopes ?? []).includes('tools:execute')) {
    for (const name of ['publish_landing_page_changes', 'list_landing_pages', 'list_landing_page_files', 'read_landing_page_file', 'update_landing_page_files']) {
      listed.add(name);
    }
  }
  // A Smartlead or Lemlist agent needs a listId for a preview: list_lead_lists (a read) is listed with smartlead:read only when the key can call it.
  if (((grantedScopes ?? []).includes('smartlead:read') || (grantedScopes ?? []).includes('lemlist:read')) && (grantedScopes ?? []).some(s => s === 'tools:read' || s === 'tools:execute')) {
    listed.add('list_lead_lists');
  }
  // ENG-3250: a knowledge key needs a kb_id: list_knowledge_bases admits it through its knowledge scope (narrowScope). Reading a file is a
  // plain read, listed only when the key can call it (tools:read or tools:execute).
  if ((grantedScopes ?? []).some(s => s === 'knowledge:write' || s === 'knowledge:delete')) {
    listed.add('list_knowledge_bases');
    if ((grantedScopes ?? []).some(s => s === 'tools:read' || s === 'tools:execute')) listed.add('read_knowledge_base_files');
  }
  return mcpToolRegistry.getToolDefinitions().filter((d: any) => listed.has(d.name));
}

function tokens(s: string): string[] {
  // Tool names say "org" (ENG-3857).
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(t => t.length > 1).map(t => (/^organi[sz]ations?$/.test(t) ? 'org' : t));
}

/** Words of a question that say nothing about the tool. They are rare in descriptions, so their weight would be high. */
const FILLER = new Set(
  'an and any are as at be by can could did do does for from had has have how in into is it its me much my of on or our so that the their them these this to us was we what when where which who why will with would you your'.split(' '),
);

/** The same word, its plural, or a longer form of a word of four letters or more: "post" and "posts", not "me" and "memory" (ENG-3855). */
function sameWord(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short === long || `${short}s` === long || (short.length > 3 && long.startsWith(short));
}

/**
 * Rank externally visible, unlisted tools against a free-text query.
 * A word in the name weighs more than one in the description, and a word that many tools have ("list") weighs less than a rare one
 * (ENG-3855). That weight counts the tools the caller can't call too, so the order is the same for every API key (ENG-3857).
 * A tool's exact name comes first; ties keep registry order.
 */
export function searchTools(query: string, limit = 8, caller?: { externalMcp?: boolean; authMethod?: string; apiKeyScopes?: string[]; connectedTools?: ReadonlySet<string> }): any[] {
  const q = Array.from(new Set(tokens(query))).filter(t => !FILLER.has(t));
  if (q.length === 0) return [];
  const listed = new Set(listedToolNames());
  // An `apiKeyOnly` tool (Smartlead) is shown only to an in-process caller or to an aw_ key holding its scope: a search must not
  // advertise tools the caller is going to be refused.
  const callable = (name: string) => {
    if (CONNECTION_GATED_TOOL_NAMES.includes(name) && !caller?.connectedTools?.has(name)) return false;
    const h = mcpToolRegistry.getTool(name);
    if (!h?.apiKeyOnly || caller?.externalMcp !== true) return true;
    return caller.authMethod === 'api_key' && !!h.requiredScope && (caller.apiKeyScopes ?? []).includes(h.requiredScope);
  };
  const tools = mcpToolRegistry
    .getToolDefinitions()
    .filter((d: any) => !listed.has(d.name))
    .map((d: any, i: number) => {
      const name = tokens(String(d.name).replace(/_/g, ' '));
      const desc = new Set(tokens(String(d.description ?? '')));
      const hits = q.map((t) => (name.some((n) => sameWord(n, t)) ? 3 : 0) + (desc.has(t) ? 1 : 0));
      return { d, i, hits, score: query.toLowerCase().includes(d.name) ? 1000 : 0 };
    });
  q.forEach((_, w) => {
    const weight = Math.log((tools.length + 1) / tools.filter((x) => x.hits[w] > 0).length);
    for (const x of tools) if (x.hits[w] > 0) x.score += x.hits[w] * weight;
  });
  const scored = tools.filter(x => x.score > 0 && callable(x.d.name)).sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, Math.max(1, Math.min(limit, 20))).map(x => x.d);
}

mcpToolRegistry.register({
  name: SEARCH_TOOL_NAME,
  readOnly: true,
  definition: {
    name: SEARCH_TOOL_NAME,
    description:
      'Find more Emma tools by keyword when none of the listed tools fits the job. ' +
      'Returns matching tool names with full input schemas; call a returned tool by its exact name. ' +
      'Use the listed emma_* workflow tools first — only search for specialised operations ' +
      '(e.g. "google ads keywords", "crm sequence", "linkedin post", "lead list").',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords describing the capability you need.' },
        limit: { type: 'number', description: 'Max tools to return (default 8, max 20).' },
      },
      required: ['query'],
    },
  },
  execute: async (args: any, context?: any) => {
    const connectedTools = await connectedToolNamesFor(context?.userId);
    const tools = searchTools(String(args?.query ?? ''), Number(args?.limit) || 8, { ...context, connectedTools });
    return jsonResult({
      query: args?.query,
      count: tools.length,
      tools: tools.map((d: any) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema })),
      hint: tools.length
        ? 'Call any of these by exact name with arguments matching inputSchema.'
        : 'No match. Try broader keywords, or use emma_run_marketing_task to delegate the goal to Emma.',
    });
  },
});
