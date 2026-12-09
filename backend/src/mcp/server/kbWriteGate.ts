/**
 * ENG-3250: the gate in front of the three knowledge-base write tools when an outside agent calls them over MCP
 * (`create_knowledge_base_file`, `update_knowledge_base_file_content`, `delete_knowledge_base_file`).
 *
 * The tools are registered `requiredScope` + `apiKeyOnly` (apiTools.ts), so the HTTP layer (mcpServer.ts) and the registry already refuse
 * an OAuth or anonymous caller and a key without the scope. This gate is the part that needs the call's arguments and the stored key:
 *
 *  1. the auth method and scope again, on the tool's own context (a reused session, a direct registry call);
 *  2. `request_ref`: required, non-empty text of at most KB_WRITE_REQUEST_REF_MAX_CHARS characters, naming the outside request the write
 *     answers (a ticket, a Slack permalink). It is logged, never stored on the file;
 *  3. the key as stored right now (a consistent read): still active, unexpired, still holding the scope, and minted for an org (`orgId`,
 *     stamped by both the owner and the admin mint route) that its user is still in. A knowledge key without `orgId` is refused: there is
 *     no "unknown org" path;
 *  4. one audit line per attempt, allowed or refused (`mcp_kb_write`): key, user, org, tool, KB, file name, request_ref, the sha256 and
 *     byte length of the content, the outcome. Never the content.
 *
 * Which knowledge base may be written is still decided by the tool: only one whose owner is the key's own user (apiTools.ts
 * `loadOwnKnowledgeBase`), so a key never writes another account's, or another org's, knowledge base.
 *
 * In-process callers (externalMcp not true: Emma, the portal) do not pass through this gate and need no request_ref.
 */
import { createHash } from 'node:crypto';
import { jsonResult } from './toolHelpers';
import { API_KEY_SCOPE_KNOWLEDGE_DELETE, API_KEY_SCOPE_KNOWLEDGE_WRITE } from './apiKeyScopes';

export const KB_WRITE_REQUEST_REF_MAX_CHARS = 500;

export type KbWriteTool = 'create_knowledge_base_file' | 'update_knowledge_base_file_content' | 'delete_knowledge_base_file';

export const KB_WRITE_TOOL_SCOPE: Record<KbWriteTool, string> = {
  create_knowledge_base_file: API_KEY_SCOPE_KNOWLEDGE_WRITE,
  update_knowledge_base_file_content: API_KEY_SCOPE_KNOWLEDGE_WRITE,
  delete_knowledge_base_file: API_KEY_SCOPE_KNOWLEDGE_DELETE,
};

export interface StoredKeyForKbWrite {
  scopes?: unknown;
  orgId?: string;
}

export interface KbWriteGateDeps {
  /** The key as stored now if it is still usable by this user, else null. Throws when it cannot be read. */
  getUsableKey: (keyId: string, userId: string) => Promise<StoredKeyForKbWrite | null>;
  /** The user's current org, or undefined. Throws when it cannot be read. */
  getUserOrgId: (userId: string) => Promise<string | undefined>;
}

const defaultDeps: KbWriteGateDeps = {
  getUsableKey: async (keyId, userId) => {
    const { agentApiKeyService } = await import('../../services/agentApiKeyService');
    return agentApiKeyService.getUsableKey(keyId, userId);
  },
  getUserOrgId: async (userId) => {
    const { userDb } = await import('../../services/db');
    const user = await userDb.getUserById(userId);
    return typeof user?.orgId === 'string' && user.orgId ? user.orgId : undefined;
  },
};

/** request_ref as given, or the reason it is refused. */
export function requestRefError(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return 'request_ref is required: name the request this write answers (a ticket id or a link)';
  }
  if (raw.length > KB_WRITE_REQUEST_REF_MAX_CHARS) {
    return `request_ref is too long (${raw.length} characters; the most is ${KB_WRITE_REQUEST_REF_MAX_CHARS})`;
  }
  return null;
}

/** What the audit line says about the target and the content. Content is reduced to its sha256 and size. */
function auditTarget(tool: KbWriteTool, args: any): Record<string, unknown> {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 300) : undefined);
  const content = typeof args?.content === 'string' ? args.content : undefined;
  const kbId = text(args?.kb_id);
  return {
    kbId,
    // A create without kb_id makes a new knowledge base whose main file holds the content.
    fileName: tool === 'create_knowledge_base_file' && !kbId ? 'knowledge-base.txt' : text(args?.file_name),
    ...(tool === 'create_knowledge_base_file' && !kbId ? { kbName: text(args?.kb_name) } : {}),
    ...(text(args?.file_key) ? { fileKey: text(args?.file_key) } : {}),
    requestRef: typeof args?.request_ref === 'string' ? args.request_ref.slice(0, KB_WRITE_REQUEST_REF_MAX_CHARS) : undefined,
    contentSha256: content !== undefined ? createHash('sha256').update(content, 'utf8').digest('hex') : undefined,
    contentBytes: content !== undefined ? Buffer.byteLength(content, 'utf8') : undefined,
  };
}

/** A tool's answer as an object, whether it returned one or wrapped it as MCP text content. */
function answerOf(result: any): any {
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return result;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Run one knowledge-base write. An in-process call runs `work` as is. An outside call is admitted (or refused with a `success: false`
 * answer and nothing written), and every outside attempt writes one audit line.
 */
export async function runGatedKbWrite(
  tool: KbWriteTool,
  args: any,
  context: any,
  work: () => Promise<any>,
  deps: KbWriteGateDeps = defaultDeps,
): Promise<any> {
  if (context?.externalMcp !== true) return work();

  const userId: string | undefined = typeof context?.userId === 'string' && context.userId ? context.userId : undefined;
  const keyId: string | undefined = typeof context?.apiKeyId === 'string' && context.apiKeyId ? context.apiKeyId : undefined;
  const scope = KB_WRITE_TOOL_SCOPE[tool];
  const target = auditTarget(tool, args);

  let orgId: string | undefined;
  let orgLookupFailed = false;
  if (userId) {
    try {
      orgId = await deps.getUserOrgId(userId);
    } catch (error: any) {
      orgLookupFailed = true;
      console.error(`[mcp_kb_write] could not read the org of ${userId}:`, error?.message ?? error);
    }
  }

  const audit = (fields: Record<string, unknown>) =>
    console.info(JSON.stringify({ event: 'mcp_kb_write', tool, keyId, userId, orgId, authMethod: context?.authMethod, ...target, ...fields }));
  const refuse = (reason: string, error: string) => {
    audit({ outcome: 'refused', reason });
    return jsonResult({ success: false, refused: true, reason, error: `${tool} was not run: ${error}. Nothing was written.` });
  };

  if (context?.authMethod !== 'api_key' || !keyId || !userId) {
    return refuse('not_api_key', `writing a knowledge base from an outside agent needs an AgentWeb API key that holds the '${scope}' scope`);
  }
  if (!(Array.isArray(context.apiKeyScopes) && context.apiKeyScopes.includes(scope))) {
    return refuse('scope', `this API key does not hold the '${scope}' scope`);
  }
  const refError = requestRefError(args?.request_ref);
  if (refError) return refuse('request_ref', refError);

  let stored: StoredKeyForKbWrite | null;
  try {
    stored = await deps.getUsableKey(keyId, userId);
  } catch (error: any) {
    console.error(`[mcp_kb_write] could not re-read key ${keyId}:`, error?.message ?? error);
    return refuse('key_unverified', 'this API key could not be confirmed as still active');
  }
  if (!stored) return refuse('key_inactive', 'this API key is revoked or expired');
  if (!(Array.isArray(stored.scopes) && stored.scopes.includes(scope))) {
    return refuse('scope_withdrawn', `this API key no longer holds the '${scope}' scope`);
  }
  if (typeof stored.orgId !== 'string' || !stored.orgId) {
    return refuse('org_missing', 'this API key was not issued for an organization; mint a new knowledge key');
  }
  if (orgLookupFailed) return refuse('org_unverified', 'the account\'s organization could not be confirmed');
  if (stored.orgId !== orgId) return refuse('org_mismatch', 'this API key was issued for an organization the account is no longer in');

  let result: any;
  try {
    result = await work();
  } catch (error: any) {
    audit({ outcome: 'error', error: String(error?.message ?? error).slice(0, 200) });
    throw error;
  }
  const answer = answerOf(result);
  if (answer?.success === true) {
    audit({ outcome: 'ok', fileKey: typeof answer.file_key === 'string' ? answer.file_key : target.fileKey, storedKbId: answer.kb_id });
  } else {
    audit({ outcome: 'failed', error: String(answer?.error ?? 'unknown').slice(0, 200) });
  }
  return result;
}
