/**
 * ENG-3250: admin-only minting of a knowledge-base key for a customer's outside agent.
 *
 *   POST /api/admin/users/:userId/knowledge-api-keys
 *     body: { keyName, scopes, clientConsentRef, expiresAt?, rateLimitPerMin? }
 *     scopes: knowledge:write and/or knowledge:delete, optionally tools:read; nothing else (agentApiKeyService.generateKey refuses it)
 *
 * The customer portal's key form mints default keys only (it sends a key name and no scopes), so an account owner can get a knowledge key
 * only through the API (POST /api/v1/agent/api-keys with `scopes`). This route is the path for an admin who sets one up for a customer:
 * the key belongs to the customer, and its record says who approved it (`approvedBy`, the signed-in admin, never a value the caller sends),
 * where the customer agreed (`clientConsentRef`, required) and the org it was minted for (`orgId`, the customer's org now; a write is
 * refused once the customer is no longer in it, kbWriteGate.ts). The raw key is returned once.
 *
 * A delegated session is not an admin (isAdmin), and a self-call (an MCP tool acting for someone, even an admin's own key) is refused: a
 * key that writes a customer's knowledge is minted by a person.
 */
import express, { type Request, type RequestHandler, type Response } from 'express';
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth';
import { isAdmin } from '../middleware/admin';
import { agentApiKeyService } from '../services/agentApiKeyService';
import { ApiKeyScopeConflictError, API_KEY_SCOPE_READ, KNOWLEDGE_API_KEY_SCOPES } from '../mcp/server/apiKeyScopes';
import { checkRateLimitPerMin, CLIENT_CONSENT_REF_MAX_CHARS } from './agentApi';

const KEY_NAME_MAX_CHARS = 100;
const MINTABLE_SCOPES: readonly string[] = [...KNOWLEDGE_API_KEY_SCOPES, API_KEY_SCOPE_READ];

export interface AdminKnowledgeApiKeysDeps {
  /** Authentication and admin gate; overridable so tests can exercise the real `isAdmin`. */
  auth?: RequestHandler[];
  generateKey?: typeof agentApiKeyService.generateKey;
  getUserById?: (userId: string) => Promise<{ userId?: string; orgId?: string } | null | undefined>;
}

async function defaultGetUserById(userId: string) {
  const { userDb } = await import('../services/db');
  // A consistent read: the org stamped on the key must be the customer's org now, not a stale index row.
  return userDb.getUserByIdConsistent(userId);
}

export function createAdminKnowledgeApiKeysRouter(deps: AdminKnowledgeApiKeysDeps = {}) {
  const router = express.Router();
  const auth = deps.auth ?? [authenticateToken, isAdmin as unknown as RequestHandler];
  const generateKey = deps.generateKey ?? agentApiKeyService.generateKey.bind(agentApiKeyService);
  const getUserById = deps.getUserById ?? defaultGetUserById;

  router.post('/users/:userId/knowledge-api-keys', express.json(), ...auth, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const authReq = req as AuthenticatedRequest;
    if (authReq.isSelfCall) {
      return res.status(403).json({ error: 'A knowledge key is minted by a signed-in admin, not by a tool call.' });
    }
    const body = req.body ?? {};
    const { keyName, scopes, clientConsentRef, expiresAt, rateLimitPerMin } = body;

    if (typeof keyName !== 'string' || !keyName.trim() || keyName.length > KEY_NAME_MAX_CHARS) {
      return res.status(400).json({ error: `keyName is required (at most ${KEY_NAME_MAX_CHARS} characters)` });
    }
    if (
      !Array.isArray(scopes) || scopes.length === 0
      || scopes.some((s: unknown) => typeof s !== 'string' || !MINTABLE_SCOPES.includes(s))
      || !scopes.some((s: string) => KNOWLEDGE_API_KEY_SCOPES.includes(s))
    ) {
      return res.status(400).json({
        error: `scopes must include ${KNOWLEDGE_API_KEY_SCOPES.join(' and/or ')} and may add only ${API_KEY_SCOPE_READ}`,
      });
    }
    if (typeof clientConsentRef !== 'string' || !clientConsentRef.trim() || clientConsentRef.length > CLIENT_CONSENT_REF_MAX_CHARS) {
      return res.status(400).json({
        error: `clientConsentRef is required: where the customer agreed to this key (e.g. a Slack permalink), at most ${CLIENT_CONSENT_REF_MAX_CHARS} characters`,
      });
    }
    if (expiresAt !== undefined && expiresAt !== null
      && !(typeof expiresAt === 'string' && Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) > Date.now())) {
      return res.status(400).json({ error: 'expiresAt must be a future ISO date' });
    }
    const rate = checkRateLimitPerMin(rateLimitPerMin);
    if (!rate.ok) return res.status(400).json({ error: rate.error });

    try {
      const target = await getUserById(req.params.userId);
      if (!target?.userId) return res.status(404).json({ error: 'User not found' });
      if (typeof target.orgId !== 'string' || !target.orgId) {
        return res.status(400).json({ error: 'The user is not in an organization; a knowledge key is minted for an org member' });
      }
      const { rawKey, keyRecord } = await generateKey(
        target.userId,
        keyName.trim(),
        Array.from(new Set<string>(scopes)),
        rate.value,
        typeof expiresAt === 'string' ? expiresAt : undefined,
        { approvedBy: authReq.user.userId, clientConsentRef: clientConsentRef.trim(), orgId: target.orgId },
      );
      const { keyHash, ...safeRecord } = keyRecord;
      console.info(JSON.stringify({
        event: 'admin_knowledge_key_minted', keyId: keyRecord.keyId, userId: target.userId, orgId: target.orgId,
        approvedBy: authReq.user.userId, scopes: keyRecord.scopes, clientConsentRef: keyRecord.clientConsentRef,
      }));
      return res.status(201).json({ rawKey, key: safeRecord });
    } catch (error: any) {
      if (error instanceof ApiKeyScopeConflictError) return res.status(400).json({ error: error.message });
      console.error('[admin-knowledge-keys] mint failed:', error?.message ?? error);
      return res.status(500).json({ error: 'Failed to generate API key' });
    }
  });

  return router;
}

export default createAdminKnowledgeApiKeysRouter();
