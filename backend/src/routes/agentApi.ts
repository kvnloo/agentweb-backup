import { Router, Request, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth";
import { recordSignupLiveKey } from "../services/signupAttributionService";
import { agentApiKeyService, type ApiKeyProvenance } from "../services/agentApiKeyService";
import { roleOf } from "../services/orgAuthz";
import {
  ApiKeyScopeConflictError,
  API_KEY_SCOPE_EMAIL_READ,
  API_KEY_SCOPE_EXECUTE,
  API_KEY_SCOPE_GTM_EMAIL,
  API_KEY_SCOPE_KNOWLEDGE_DELETE,
  API_KEY_SCOPE_KNOWLEDGE_WRITE,
  API_KEY_SCOPE_MEMORY_ORG,
  API_KEY_SCOPE_CONTENT_PUBLISH,
  API_KEY_SCOPE_READ,
  API_KEY_SCOPE_SMARTLEAD_CONTROL,
  API_KEY_SCOPE_SMARTLEAD_READ,
  API_KEY_SCOPE_LEMLIST_READ,
} from "../mcp/server/apiKeyScopes";

/** Same bound as the admin route (adminKnowledgeApiKeys.ts), which imports this module, so the value lives here. */
export const CLIENT_CONSENT_REF_MAX_CHARS = 500;

const GRANTABLE_API_KEY_SCOPES: readonly string[] = [
  API_KEY_SCOPE_READ,
  API_KEY_SCOPE_EXECUTE,
  API_KEY_SCOPE_EMAIL_READ,
  API_KEY_SCOPE_SMARTLEAD_READ,
  API_KEY_SCOPE_SMARTLEAD_CONTROL,
  API_KEY_SCOPE_LEMLIST_READ,
  API_KEY_SCOPE_MEMORY_ORG,
  API_KEY_SCOPE_GTM_EMAIL,
  API_KEY_SCOPE_CONTENT_PUBLISH,
  API_KEY_SCOPE_KNOWLEDGE_WRITE,
  API_KEY_SCOPE_KNOWLEDGE_DELETE,
];

/** Highest per-minute rate a key may be minted with: ten times the default of 60, far above what any agent has used (prod: 60 and 10). */
export const MAX_API_KEY_RATE_LIMIT_PER_MIN = 600;

/** `undefined` or `null` means "use the default"; anything else must be a whole number from 1 to the maximum. */
export function checkRateLimitPerMin(value: unknown): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_API_KEY_RATE_LIMIT_PER_MIN) {
    return { ok: false, error: `rateLimitPerMin must be a whole number from 1 to ${MAX_API_KEY_RATE_LIMIT_PER_MIN} (the default is 60).` };
  }
  return { ok: true, value };
}

/** `undefined` or `null` means "no expiry"; anything else must be a date in the future, as text. A key with any other value never works (ENG-3780). */
export function checkExpiresAt(value: unknown): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string" || !(Date.parse(value) > Date.now())) return { ok: false, error: "expiresAt must be a future ISO date" };
  return { ok: true, value };
}

const router = Router();

// ─── Key Management (JWT auth - for logged-in users) ───

router.post(
  "/api-keys",
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const { keyName, scopes, rateLimitPerMin, expiresAt, clientConsentRef } = req.body;
      const authReq = req as AuthenticatedRequest;

      if (!keyName) {
        return res.status(400).json({ error: "keyName is required" });
      }

      // The limiter trusts this number, so a key minted with a huge (or NaN, negative, text) rate would have no limit at all.
      const rate = checkRateLimitPerMin(rateLimitPerMin);
      if (!rate.ok) {
        return res.status(400).json({ error: rate.error });
      }
      const expiry = checkExpiresAt(expiresAt);
      if (!expiry.ok) {
        return res.status(400).json({ error: expiry.error });
      }

      // Scopes are a closed set: an unknown string would be stored verbatim and
      // later read as an opt-in scope, so reject it here rather than at use.
      if (scopes !== undefined) {
        if (
          !Array.isArray(scopes) ||
          scopes.length === 0 ||
          scopes.some((s: unknown) => typeof s !== "string" || !GRANTABLE_API_KEY_SCOPES.includes(s))
        ) {
          return res.status(400).json({
            error: `scopes must be a non-empty array of: ${GRANTABLE_API_KEY_SCOPES.join(", ")}`,
          });
        }
        // Mailbox read is a personal grant: an admin acting through delegated
        // access may not mint a key that reads the customer's email.
        if (scopes.includes(API_KEY_SCOPE_EMAIL_READ) && authReq.delegateInfo?.isDelegated) {
          return res.status(403).json({
            error: `The '${API_KEY_SCOPE_EMAIL_READ}' scope cannot be granted from a delegated session.`,
          });
        }
        // Org memory is written into every member's prompt: the account owner grants it, not someone acting for them.
        if (scopes.includes(API_KEY_SCOPE_MEMORY_ORG) && authReq.delegateInfo?.isDelegated) {
          return res.status(403).json({
            error: `The '${API_KEY_SCOPE_MEMORY_ORG}' scope cannot be granted from a delegated session.`,
          });
        }
        // A GTM report is emailed from AgentWeb to the people on the customer's plan: the account owner grants that, not someone acting for them.
        if (scopes.includes(API_KEY_SCOPE_GTM_EMAIL) && authReq.delegateInfo?.isDelegated) {
          return res.status(403).json({
            error: `The '${API_KEY_SCOPE_GTM_EMAIL}' scope cannot be granted from a delegated session.`,
          });
        }
        // A live post under the customer's name cannot be taken back: the account owner grants that, not someone acting for them.
        if (scopes.includes(API_KEY_SCOPE_CONTENT_PUBLISH) && authReq.delegateInfo?.isDelegated) {
          return res.status(403).json({
            error: `The '${API_KEY_SCOPE_CONTENT_PUBLISH}' scope cannot be granted from a delegated session.`,
          });
        }
        // ENG-3250: what a knowledge key writes is read by Emma for the whole org: the account owner grants it, or an admin through the
        // admin route that records the customer's consent (adminKnowledgeApiKeys.ts), never someone acting for the owner here.
        const knowledgeScope = [API_KEY_SCOPE_KNOWLEDGE_WRITE, API_KEY_SCOPE_KNOWLEDGE_DELETE].find((s) => scopes.includes(s));
        if (knowledgeScope && authReq.delegateInfo?.isDelegated) {
          return res.status(403).json({
            error: `The '${knowledgeScope}' scope cannot be granted from a delegated session.`,
          });
        }
        // Same for the customer's own Smartlead or Lemlist account: the customer grants it, not someone acting for them.
        const outreachScope = [API_KEY_SCOPE_SMARTLEAD_READ, API_KEY_SCOPE_SMARTLEAD_CONTROL, API_KEY_SCOPE_LEMLIST_READ].find((s) => scopes.includes(s));
        if (outreachScope && authReq.delegateInfo?.isDelegated) {
          return res.status(403).json({
            error: `The '${outreachScope}' scope cannot be granted from a delegated session.`,
          });
        }
      }

      // ENG-3250: a knowledge key records the org it was minted in and who approved it (the owner), the same fields the admin route
      // stores. What it writes is read by Emma for the whole org, so only an owner of that org mints one here (an admin or member is
      // refused; the admin route is the path for anyone else). kbWriteGate refuses a knowledge write from a key without orgId, and refuses
      // one once the user has left the org the key names. Any other key is created exactly as before: no user read, no provenance.
      const requestedKnowledgeScope = Array.isArray(scopes)
        ? [API_KEY_SCOPE_KNOWLEDGE_WRITE, API_KEY_SCOPE_KNOWLEDGE_DELETE].find((s) => scopes.includes(s))
        : undefined;
      let provenance: ApiKeyProvenance | undefined;
      if (requestedKnowledgeScope) {
        // Optional for the owner (they are approving their own key), but stored as given, so it is bounded like the admin route's.
        if (
          clientConsentRef !== undefined && clientConsentRef !== null &&
          (typeof clientConsentRef !== "string" || clientConsentRef.length > CLIENT_CONSENT_REF_MAX_CHARS)
        ) {
          return res.status(400).json({ error: `clientConsentRef must be text of at most ${CLIENT_CONSENT_REF_MAX_CHARS} characters` });
        }
        const { userDb, orgDb } = await import("../services/db");
        // A consistent read: a user who was just removed from the org, or demoted, must not mint on a stale index row.
        const owner = await userDb.getUserByIdConsistent(authReq.user.userId);
        const orgId = typeof owner?.orgId === "string" && owner.orgId ? owner.orgId : undefined;
        if (!orgId) {
          return res.status(400).json({
            error: `The '${requestedKnowledgeScope}' scope is granted only to an organization member, and this account is not in an organization.`,
          });
        }
        const org = await orgDb.getOrgById(orgId, undefined, true);
        if (!org || roleOf({ userId: authReq.user.userId, orgId, orgRole: owner?.orgRole }, org) !== "owner") {
          return res.status(403).json({
            error: `The '${requestedKnowledgeScope}' scope is granted only by an owner of the organization.`,
          });
        }
        const consentRef = typeof clientConsentRef === "string" && clientConsentRef.trim() ? clientConsentRef.trim() : undefined;
        provenance = { approvedBy: authReq.user.userId, orgId, ...(consentRef && { clientConsentRef: consentRef }) };
      }

      // API key access is available to all authenticated users.
      // Usage is controlled via per-key rate limiting (rateLimitPerMin)
      // and token usage tracking at the session level.

      const keyScopes = scopes === undefined ? undefined : Array.from(new Set<string>(scopes));
      const { rawKey, keyRecord } = provenance
        ? await agentApiKeyService.generateKey(authReq.user.userId, keyName, keyScopes, rate.value, expiry.value, provenance)
        : await agentApiKeyService.generateKey(authReq.user.userId, keyName, keyScopes, rate.value, expiry.value);

      // Knowledge-scoped keys are not minted for Zoma. Only pass the DB identifier, never the credential.
      if (!requestedKnowledgeScope && !authReq.delegateInfo?.isDelegated &&
          (keyScopes === undefined || keyScopes.some(scope => scope === "tools:read" || scope === "tools:execute"))) {
        void recordSignupLiveKey({ accountId: authReq.user.userId, keyId: keyRecord.keyId });
      }

      // Strip hash from response
      const { keyHash, ...safeRecord } = keyRecord;

      return res.status(201).json({ rawKey, key: safeRecord });
    } catch (error: any) {
      // ENG-3250: a knowledge key may hold only tools:read besides (enforced in generateKey).
      if (error instanceof ApiKeyScopeConflictError) {
        return res.status(400).json({ error: error.message });
      }
      console.error("Error generating API key:", error);
      return res.status(500).json({ error: "Failed to generate API key" });
    }
  }
);

router.get(
  "/api-keys",
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const keys = await agentApiKeyService.getKeysByUserId(
        authReq.user.userId
      );

      // Strip hashes from all keys. ENG-3250: who approved a key is not shown to whoever lists keys (clientConsentRef stays).
      const safeKeys = keys.map(({ keyHash, approvedBy, ...rest }) => rest);

      return res.status(200).json({ keys: safeKeys });
    } catch (error: any) {
      console.error("Error listing API keys:", error);
      return res.status(500).json({ error: "Failed to list API keys" });
    }
  }
);

router.delete(
  "/api-keys/:keyId",
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      await agentApiKeyService.revokeKey(
        req.params.keyId,
        authReq.user.userId
      );
      return res.status(200).json({ message: "API key revoked" });
    } catch (error: any) {
      if (error.message === "API key not found") {
        return res.status(404).json({ error: "API key not found" });
      }
      if (error.message === "Unauthorized") {
        return res.status(403).json({ error: "Not authorized to revoke this key" });
      }
      console.error("Error revoking API key:", error);
      return res.status(500).json({ error: "Failed to revoke API key" });
    }
  }
);

export default router;
