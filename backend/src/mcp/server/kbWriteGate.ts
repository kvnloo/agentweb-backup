/**
 * ENG-3250: the gate and audit line in front of the three knowledge-base write tools (`create_knowledge_base_file`,
 * `update_knowledge_base_file_content`, `delete_knowledge_base_file`).
 *
 * Purely additive. Every caller that could call these tools before (a `tools:execute` or legacy no-scope key, an OAuth client, Emma and
 * the portal in process) still can, with no request_ref. What is new:
 *
 *  1. a narrow way in: an `aw_` key that holds `knowledge:write` (create, update) or `knowledge:delete` (delete) but not `tools:execute`
 *     (registry `narrowScope`, apiKeyScopes.ts). Such a key, and only such a key, must also pass:
 *     - `request_ref`: non-empty text of at most KB_WRITE_REQUEST_REF_MAX_CHARS characters, naming the outside request the write answers
 *       (a ticket, a Slack permalink). Logged, never stored on the file;
 *     - the key as stored right now (a consistent read): still active, unexpired, still holding the scope, and minted for an org (`orgId`,
 *       stamped by both the owner and the admin mint route) that its user is still in. A knowledge key without `orgId` is refused;
 *  2. one audit line per call, by any caller, allowed or refused (`mcp_kb_write`; a call refused at the MCP scope boundary is audited
 *     there, auditKbWriteBoundaryRefusal): auth method, key (api_key only), user, org (narrow keys),
 *     tool, KB, file name, request_ref when given, the sha256 and byte length of the content, the outcome (`ok`, `refused`, `failed`,
 *     `error`, or `unconfirmed` when the write route answered but the read-back could not confirm it). Never the content.
 *
 * Which knowledge base may be written is still decided by the tool: only one whose owner is the caller's own user (apiTools.ts
 * `loadOwnKnowledgeBase`), so no caller writes another account's, or another org's, knowledge base.
 */
import { createHash } from 'node:crypto';
import { jsonResult } from './toolHelpers';
import { API_KEY_SCOPE_EXECUTE, API_KEY_SCOPE_KNOWLEDGE_DELETE, API_KEY_SCOPE_KNOWLEDGE_WRITE } from './apiKeyScopes';

export const KB_WRITE_REQUEST_REF_MAX_CHARS = 500;
/** Same bound as the tools' own (apiTools.ts KB_TEXT_FILE_MAX_BYTES, 1 MiB); content over it is measured, not hashed. */
export const AUDIT_HASH_MAX_BYTES = 1024 * 1024;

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
    // A consistent read: a user who just left the org must not pass on a stale index row.
    const user = await userDb.getUserByIdConsistent(userId);
    return typeof user?.orgId === 'string' && user.orgId ? user.orgId : undefined;
  },
};

/** Whether `tool` is one of the three knowledge-base write tools. */
export function isKbWriteTool(tool: string): tool is KbWriteTool {
  return Object.prototype.hasOwnProperty.call(KB_WRITE_TOOL_SCOPE, tool);
}

/**
 * The audit line for a knowledge-base write the MCP boundary refused before it reached the tool (mcpServer.ts: the key holds neither
 * tools:execute nor the tool's knowledge scope, e.g. a knowledge:write key calling delete_knowledge_base_file). Other tools: nothing.
 */
export function auditKbWriteBoundaryRefusal(tool: string, keyId: string | undefined, userId: string | undefined): void {
  if (!isKbWriteTool(tool)) return;
  console.info(JSON.stringify({
    event: 'mcp_kb_write', tool, authMethod: 'api_key', ...(keyId && { keyId }), userId, outcome: 'refused', reason: 'scope_boundary',
  }));
}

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
    ...contentDigest(content),
  };
}

/**
 * The content's sha256 and byte length. Content over AUDIT_HASH_MAX_BYTES (the tools refuse it anyway) is not hashed: its size is
 * measured first, so an oversized argument costs no hashing before the tool refuses it.
 */
function contentDigest(content: string | undefined): { contentSha256?: string; contentBytes?: number; contentTooLarge?: true } {
  if (content === undefined) return {};
  const contentBytes = Buffer.byteLength(content, 'utf8');
  if (contentBytes > AUDIT_HASH_MAX_BYTES) return { contentBytes, contentTooLarge: true };
  return { contentSha256: createHash('sha256').update(content, 'utf8').digest('hex'), contentBytes };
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

/** What actually ran (or was refused), audited whatever the outcome. */
async function runAudited(work: () => Promise<any>, audit: (fields: Record<string, unknown>) => void, fileKey: unknown): Promise<any> {
  let result: any;
  try {
    result = await work();
  } catch (error: any) {
    audit({ outcome: 'error', error: String(error?.message ?? error).slice(0, 200) });
    throw error;
  }
  const answer = answerOf(result);
  if (answer?.success === true) {
    audit({ outcome: 'ok', fileKey: typeof answer.file_key === 'string' ? answer.file_key : fileKey, storedKbId: answer.kb_id });
  } else if (answer?.unverified === true) {
    // The write route answered success, but the read-back did not show it: it may have landed. Not a clean failure.
    audit({ outcome: 'unconfirmed', error: String(answer?.error ?? 'unknown').slice(0, 200), storedKbId: answer.kb_id });
  } else {
    audit({ outcome: 'failed', error: String(answer?.error ?? 'unknown').slice(0, 200) });
  }
  return result;
}

/**
 * Run one knowledge-base write. Every call writes one audit line. A narrow knowledge key (holds the tool's knowledge scope, not
 * `tools:execute`) is admitted or refused with a `success: false` answer and nothing written; every other caller runs `work` as before.
 */
export async function runGatedKbWrite(
  tool: KbWriteTool,
  args: any,
  context: any,
  work: () => Promise<any>,
  deps: KbWriteGateDeps = defaultDeps,
): Promise<any> {
  const external = context?.externalMcp === true;
  const authMethod: string = external ? (typeof context?.authMethod === 'string' ? context.authMethod : 'unknown') : 'internal';
  const userId: string | undefined = typeof context?.userId === 'string' && context.userId ? context.userId : undefined;
  const keyId: string | undefined =
    authMethod === 'api_key' && typeof context?.apiKeyId === 'string' && context.apiKeyId ? context.apiKeyId : undefined;
  const scope = KB_WRITE_TOOL_SCOPE[tool];
  const target = auditTarget(tool, args);
  const base: Record<string, unknown> = { event: 'mcp_kb_write', tool, authMethod, ...(keyId && { keyId }), userId, ...target };

  // Only an outside aw_ key without tools:execute is gated here. A key whose scopes were never set already carries the defaults
  // (tools:execute) by the time it gets here: mcpServer.ts applies effectiveApiKeyScopes when it authenticates the key. So scopes missing
  // here mean nothing was resolved, and fail closed, as in externalPublishGate.
  const scopes: string[] = authMethod === 'api_key' && Array.isArray(context?.apiKeyScopes) ? context.apiKeyScopes : [];
  if (authMethod !== 'api_key' || scopes.includes(API_KEY_SCOPE_EXECUTE)) {
    return runAudited(work, (fields) => console.info(JSON.stringify({ ...base, ...fields })), target.fileKey);
  }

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
  const audit = (fields: Record<string, unknown>) => console.info(JSON.stringify({ ...base, orgId, ...fields }));
  const refuse = (reason: string, error: string) => {
    audit({ outcome: 'refused', reason });
    return jsonResult({ success: false, refused: true, reason, error: `${tool} was not run: ${error}. Nothing was written.` });
  };

  if (!keyId || !userId) return refuse('not_api_key', `this call needs an AgentWeb API key that holds the '${scope}' scope`);
  if (!scopes.includes(scope)) return refuse('scope', `this API key does not hold the '${scope}' scope`);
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

  return runAudited(work, audit, target.fileKey);
}
