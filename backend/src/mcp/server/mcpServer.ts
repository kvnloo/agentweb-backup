import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express, { Request, Response, NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { createMcpServer } from './mcpServerCore';
import { agentApiKeyService } from '../../services/agentApiKeyService';
import { mcpOAuthService } from '../oauth/oauthService';
import { RateLimiter, type RateLimitResult } from '../../middleware/rateLimiter';
import {
  classifyMcpClient,
  McpAuthMethod,
  McpClientType,
  recordMcpConnectionAttempt,
} from '../../services/mcpUsageEventsService';
import {
  McpSessionStore,
  McpSessionRecord,
  createMcpSessionStore,
} from './mcpSessionStore';
import { rehydrateAndServe } from './mcpSessionRehydration';
import { buildMcpAuthChallenge, MCP_RESOURCE_PATH } from '../oauth/authChallenge';
import { validateRef } from '../../services/journeyAttribution';

export { buildMcpAuthChallenge };
import { anonymousUserIdForSession, isAnonymousDiscoveryEnabled, isAnonymouslyPermitted } from "./anonymousTransport";
import { isCronEnabled } from '../../utils/instanceState';
import { effectiveApiKeyScopes, findApiKeyOnlyToolCall, findApiKeyOnlyToolCallForNonKey, findScopeDenial } from './apiKeyScopes';
import { auditKbWriteBoundaryRefusal } from './kbWriteGate';
import { KB_TEXT_FILE_MAX_BYTES } from './apiTools';
import { mcpToolRegistry } from './registry';

// Rate limiter for MCP requests authenticated via aw_* API keys
const mcpRateLimiter = new RateLimiter();

/**
 * A JSON-RPC batch is one HTTP request but N calls, and the limiter counts requests: a batch of 100 calls used to cost one count. After
 * the request's own count, charge the other N-1 members. A batch that does not fit in what is left is refused whole, before any member
 * runs (the limiter has already counted the request itself).
 *
 * Called only when the request is about to be SERVED (`admitBatchMembers`): a batch answered 404 (its session expired), 403 or 503 costs
 * only its own request, so a client that reconnects after a 404 is not refused for the minute the stale batch would have used.
 */
export function chargeBatchMembers(limiterKey: string, maxPerMinute: number, first: RateLimitResult, body: unknown): RateLimitResult {
  const extra = (Array.isArray(body) ? body.length : 1) - 1;
  if (!first.allowed || extra <= 0) return first;
  // Written so that a `remaining` that is not a number (a key stored with a non-numeric rate) fails closed instead of comparing false.
  if (!(extra <= first.remaining)) return { allowed: false, remaining: first.remaining, resetInMs: first.resetInMs };
  let last = first;
  for (let i = 0; i < extra; i++) last = mcpRateLimiter.check(limiterKey, maxPerMinute);
  return last;
}

/**
 * ENG-3559: the most a signed-in caller may send in one POST /mcp. JSON can write one byte of file text as six (`\u0022`), so this fits the
 * largest knowledge base file in any encoding, plus room for the rest of the call. A file over the tools' own limit is refused by the tool.
 */
export const MCP_MAX_BODY_BYTES = KB_TEXT_FILE_MAX_BYTES * 6 + 256 * 1024;

const parseUnverifiedMcpBody = express.json(); // Express's default, 100 KB
const parseVerifiedMcpBody = express.json({ limit: MCP_MAX_BODY_BYTES });

/**
 * Check the credential, then parse. A request without an Authorization header is parsed first, because anonymous discovery is decided on the
 * method it names, and only with the small limit. A header alone buys nothing: a bad key is answered 401 before any of the body is parsed.
 */
const authenticateAndParseMcpBody: express.RequestHandler[] = [
  (req, res, next) => (req.headers.authorization ? next() : parseUnverifiedMcpBody(req, res, next)),
  validateMcpAccessToken,
  // Skips a body the first step already parsed.
  parseVerifiedMcpBody,
];

/** A body over the limit is the caller's to fix: say so as JSON-RPC and name the limit, which the app-wide answer does not. */
const answerMcpBodyTooLarge: express.ErrorRequestHandler = (err, _req, res, next) => {
  if (err?.type !== 'entity.too.large' || res.headersSent) return next(err);
  res.status(413).json({
    jsonrpc: '2.0',
    error: { code: -32600, message: `Request is too large; the maximum is ${err.limit} bytes. Send less in one request.` },
    id: null,
  });
};

type McpRateLimitState = { key: string; max: number; first: RateLimitResult };

/**
 * Charge the other members of a JSON-RPC batch, at the point where the request is about to be handed to a transport. Answers 429 itself and
 * returns false when the batch does not fit in what the key (or OAuth user) has left; a request without limiter state (internal, anonymous)
 * is admitted.
 */
function admitBatchMembers(req: Request, res: Response): boolean {
  const limit = (req as any)._mcpRateLimit as McpRateLimitState | undefined;
  if (!limit) return true;
  const result = chargeBatchMembers(limit.key, limit.max, limit.first, req.body);
  if (result.allowed) return true;
  res.status(429).json({ error: 'Rate limit exceeded', retryAfterMs: result.resetInMs });
  return false;
}

// Session timeout in milliseconds (default: 1 hour)
const SESSION_TIMEOUT_MS = parseInt(process.env.MCP_SESSION_TIMEOUT_MS || '3600000', 10);
// Cleanup interval (default: 1 hour)
const CLEANUP_INTERVAL_MS = parseInt(process.env.MCP_CLEANUP_INTERVAL_MS || '3600000', 10);

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  lastActivity: number;
  agentUserId?: string;           // User ID from API key auth
  isInternal: boolean;            // Internal clients can override userId
  authMethod?: McpAuthMethod;
  apiKeyId?: string;
  oauthClientId?: string;
  oauthClientName?: string;
  clientType?: McpClientType;
  userAgent?: string;
}

/**
 * Middleware to validate MCP access token.
 * Authentication is REQUIRED. Accepts:
 * 1. Agent API keys (aw_ prefix) — per-user keys for external agents
 * 2. MCP_ACCESS_TOKEN (static env token) — for internal backend-to-backend clients
 * 3. OAuth 2.1 access tokens — for OAuth-authenticated clients
 */
export async function validateMcpAccessToken(req: Request, res: Response, next: NextFunction) {
  const baseUrl = `${req.protocol}://${req.get("host")}`;
  const authHeader = req.headers.authorization;

  // No token provided at all
  if (!authHeader) {
    // ENG-984 lazy auth: a stranger may discover the surface before signing up.
    // Only discovery methods (and, once one ships, an explicitly allowlisted
    // demo tool) get through — everything else falls to the 401 below, which
    // carries the WWW-Authenticate challenge a client turns into a Connect card.
    if (isAnonymousDiscoveryEnabled() && isAnonymouslyPermitted(req.body)) {
      // Stable per session, not per request — see anonymousUserIdForSession.
      (req as any)._agentApiUserId = anonymousUserIdForSession(req.headers['mcp-session-id']);
      (req as any)._mcpIsInternal = false;
      (req as any)._mcpAuthMethod = 'anonymous';
      (req as any)._mcpClientType = classifyMcpClient({ userAgent: req.get('user-agent') });
      return next();
    }

    console.error("[MCP] Access denied: Missing Authorization header");
    setMcpAuthChallenge(req, res, baseUrl);
    return res.status(401).json({
      error: "Unauthorized: Missing access token",
      hint: `Authentication is required. Use OAuth sign-in from your MCP client, or pass your API key as: Authorization: Bearer aw_YOUR_KEY`,
      setup: `Get an API key at https://agentweb.pro (Settings > API Keys). Full guide: ${baseUrl}/skill.md`,
    });
  }

  // Extract token from Bearer header
  const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const providedToken = tokenMatch ? tokenMatch[1] : authHeader;

  if (!providedToken) {
    setMcpAuthChallenge(req, res, baseUrl, "invalid_token");
    return res.status(401).json({
      error: "Unauthorized: Empty access token",
      hint: `Use OAuth sign-in from your MCP client, or pass your API key as: Authorization: Bearer aw_YOUR_KEY`,
      setup: `Get an API key at https://agentweb.pro (Settings > API Keys). Full guide: ${baseUrl}/skill.md`,
    });
  }

  // 1. Check if this is an Agent API key (aw_ prefix)
  if (providedToken.startsWith("aw_")) {
    try {
      const keyRecord = await agentApiKeyService.validateKey(providedToken);
      if (!keyRecord) {
        console.error("[MCP] Access denied: Invalid agent API key");
        setMcpAuthChallenge(req, res, baseUrl, "invalid_token");
        return res.status(401).json({
          error: "Unauthorized: Invalid API key",
          hint: "This API key is not recognized. It may have been revoked or is incorrect.",
          setup: `Generate a new key at https://agentweb.pro (Settings > API Keys). Full guide: ${baseUrl}/skill.md`,
        });
      }
      // Enforce per-key rate limit
      const rateLimitResult = mcpRateLimiter.check(keyRecord.keyId, keyRecord.rateLimitPerMin);
      if (!rateLimitResult.allowed) {
        return res.status(429).json({
          error: "Rate limit exceeded",
          retryAfterMs: rateLimitResult.resetInMs,
        });
      }

      // The other members of a batch are charged later, once the request is going to be served (admitBatchMembers).
      (req as any)._mcpRateLimit = { key: keyRecord.keyId, max: keyRecord.rateLimitPerMin, first: rateLimitResult } satisfies McpRateLimitState;

      // Store the userId from the API key on the request for downstream use
      (req as any)._agentApiUserId = keyRecord.userId;
      (req as any)._mcpIsInternal = false;  // External client
      (req as any)._mcpAuthMethod = 'api_key';
      (req as any)._mcpApiKeyId = keyRecord.keyId;
      (req as any)._mcpApiKeyScopes = effectiveApiKeyScopes(keyRecord.scopes);
      (req as any)._mcpClientType = classifyMcpClient({ authMethod: 'api_key', userAgent: req.get('user-agent') });
      return next();
    } catch (error) {
      console.error("[MCP] Error validating agent API key:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  // 2. Check static MCP_ACCESS_TOKEN (internal backend-to-backend)
  const expectedToken = process.env.MCP_ACCESS_TOKEN;
  if (expectedToken && providedToken === expectedToken) {
    (req as any)._mcpIsInternal = true;  // Internal client
    (req as any)._mcpAuthMethod = 'internal_token';
    (req as any)._mcpClientType = 'unknown';
    return next();
  }

  // 3. Try OAuth 2.1 access token validation
  try {
    const tokenRecord = await mcpOAuthService.validateAccessToken(providedToken);
    if (tokenRecord) {
      const client = await mcpOAuthService.getClient(tokenRecord.clientId).catch(() => null);
      // Rate limit OAuth tokens by userId
      const rateLimitResult = mcpRateLimiter.check(`oauth:${tokenRecord.userId}`, 60);
      if (!rateLimitResult.allowed) {
        return res.status(429).json({
          error: "Rate limit exceeded",
          retryAfterMs: rateLimitResult.resetInMs,
        });
      }
      (req as any)._mcpRateLimit = { key: `oauth:${tokenRecord.userId}`, max: 60, first: rateLimitResult } satisfies McpRateLimitState;
      (req as any)._agentApiUserId = tokenRecord.userId;
      (req as any)._mcpIsInternal = false;  // External client
      (req as any)._mcpAuthMethod = 'oauth';
      (req as any)._mcpOAuthClientId = tokenRecord.clientId;
      (req as any)._mcpOAuthClientName = client?.clientName;
      (req as any)._mcpClientType = classifyMcpClient({ clientName: client?.clientName, userAgent: req.get('user-agent') });
      return next();
    }
  } catch (error) {
    console.error("[MCP] Error validating OAuth token:", error);
    return res.status(500).json({ error: "Internal server error" });
  }

  // All auth methods failed
  console.error("[MCP] Access denied: No valid credentials");
  setMcpAuthChallenge(req, res, baseUrl, "invalid_token");
  return res.status(401).json({
    error: "Unauthorized: Invalid access token",
    hint: `The provided token is not a valid API key, MCP token, or OAuth token.`,
    setup: `Get an API key at https://agentweb.pro (Settings > API Keys). Full guide: ${baseUrl}/skill.md`,
  });
}

function setMcpAuthChallenge(req: Request, res: Response, baseUrl: string, error?: string) {
  // ENG-2906: `?ref=` on the MCP URL rides the challenge into the protected-resource metadata.
  res.setHeader("WWW-Authenticate", buildMcpAuthChallenge(baseUrl, error, MCP_RESOURCE_PATH, validateRef(req.query.ref)));
}

export function setupMcpServer(
  app: express.Express,
  // Durable session-metadata store (ENG-114). Defaults to the in-memory store
  // (single-instance, behavior-preserving); `MCP_SESSION_STORE=dynamo` selects
  // the shared DynamoDB store so sessions resolve across instances. Injectable
  // for tests.
  sessionStore: McpSessionStore = createMcpSessionStore(SESSION_TIMEOUT_MS),
) {
  // Map to store sessions with their transports and last activity timestamp.
  // Holds the LIVE, process-local transports; the durable metadata mirror lives
  // in `sessionStore`.
  const sessions = new Map<string, SessionEntry>();

  /**
   * Update the last activity timestamp for a session, in the local map and in
   * the shared store (best-effort; a store failure never breaks the request).
   */
  const touchSession = (sessionId: string) => {
    const session = sessions.get(sessionId);
    if (session) {
      session.lastActivity = Date.now();
    }
    void sessionStore.touch(sessionId).catch((err) => {
      console.error(`[MCP] Session store touch failed for ${sessionId}:`, err);
    });
  };

  /**
   * Cleanup stale sessions that have been inactive beyond the timeout
   */
  const cleanupStaleSessions = async () => {
    const now = Date.now();
    const staleSessionIds: string[] = [];

    for (const [sessionId, session] of sessions.entries()) {
      if (now - session.lastActivity > SESSION_TIMEOUT_MS) {
        staleSessionIds.push(sessionId);
      }
    }

    for (const sessionId of staleSessionIds) {
      const session = sessions.get(sessionId);
      if (session) {
        try {
          await session.transport.close();
        } catch (error) {
          console.error(`[MCP] Error closing stale session ${sessionId}:`, error);
        }
        sessions.delete(sessionId);
      }
    }

  };

  // Start periodic cleanup
  const cleanupInterval = setInterval(cleanupStaleSessions, CLEANUP_INTERVAL_MS);
  
  /**
   * Gracefully shutdown all MCP sessions
   */
  const shutdownAllSessions = async () => {
    clearInterval(cleanupInterval);
    
    const closePromises: Promise<void>[] = [];
    for (const [sessionId, session] of sessions.entries()) {
      closePromises.push(
        session.transport.close()
          .catch((err) => console.error(`[MCP] Error closing session ${sessionId}:`, err))
      );
    }
    
    await Promise.allSettled(closePromises);
    sessions.clear();
  };

  // Export shutdown function for use by main server
  (app as any).mcpShutdown = shutdownAllSessions;
  
  // Main server.ts owns SIGTERM/SIGINT ordering. MCP exports mcpShutdown above
  // but must not race the global drain by closing transports directly on signals.

  // Use shared server factory from core module, passing session context
  const createServer = (req?: Request, sessionId?: string) => {
    const sessionEntry = sessionId ? sessions.get(sessionId) : undefined;
    return createMcpServer("Emma - GTM Automation Specialist", {
      agentUserId: sessionEntry?.agentUserId || (req as any)?._agentApiUserId,
      sessionId: sessionId,
      isInternal: sessionEntry?.isInternal || (req as any)?._mcpIsInternal || false,
      authMethod: sessionEntry?.authMethod || (req as any)?._mcpAuthMethod,
      apiKeyId: sessionEntry?.apiKeyId || (req as any)?._mcpApiKeyId,
      oauthClientId: sessionEntry?.oauthClientId || (req as any)?._mcpOAuthClientId,
      oauthClientName: sessionEntry?.oauthClientName || (req as any)?._mcpOAuthClientName,
      clientType: sessionEntry?.clientType || (req as any)?._mcpClientType,
      userAgent: sessionEntry?.userAgent || req?.get('user-agent'),
      clientIp: req?.ip,
      apiKeyScopes: (req as any)?._mcpApiKeyScopes,
    });
  };

  // Local transports retain their original execution identity. Bind every reuse
  // to that identity before dispatch, just as the durable rehydration path does.
  // The identity includes the credential: a tool's context (auth method, key id,
  // key scopes) is the one of the request that OPENED the session, so another key
  // or sign-in of the same user must open its own (ENG-2840: it would otherwise
  // act with the opener's scopes). A refused caller gets 404 and reinitializes.
  const ownsLocalSession = (req: Request, owner: SessionEntry): boolean => {
    if (owner.isInternal) return (req as any)._mcpIsInternal === true;
    if (owner.agentUserId?.startsWith('anon_')) return (req as any)._mcpAuthMethod === 'anonymous';
    if (!owner.agentUserId || owner.agentUserId !== (req as any)._agentApiUserId) return false;
    if (owner.authMethod !== (req as any)._mcpAuthMethod) return false;
    // Managed draft grants are client-bound, not just user-bound.
    if ((process.env.MANAGED_WORK_DB || process.env.MANAGED_WORK_DYNAMO === '1') && owner.authMethod === 'oauth') {
      return owner.oauthClientId === (req as any)._mcpOAuthClientId;
    }
    return owner.authMethod !== 'api_key' || owner.apiKeyId === (req as any)._mcpApiKeyId;
  };

  // POST handler - handles all JSON-RPC messages including initialization
  // Note: the body is parsed here because MCP routes are mounted before global body parser
  app.post("/mcp", authenticateAndParseMcpBody, answerMcpBodyTooLarge, async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    // A-019: once this instance starts draining, refuse NEW external tool work
    // before it can enter a transport/handler. Internal self-calls from an
    // already-tracked AgentWeb turn are deliberately exempt: runDrain keeps
    // this listener open specifically so those calls can finish.
    const mcpMessages = Array.isArray(req.body) ? req.body : [req.body];
    if (
      mcpMessages.some((message: any) => message?.method === 'tools/call') &&
      (req as any)._mcpIsInternal !== true &&
      !isCronEnabled()
    ) {
      return res.status(503).json({ message: 'Instance draining — retry on new instance' });
    }

    // ENG-1083: API key scopes are enforced. Checked per request (the auth
    // middleware re-validates the key on every POST), so a reused or
    // rehydrated session cannot outlive a scope restriction.
    if ((req as any)._mcpAuthMethod === 'api_key') {
      const denial = findScopeDenial(req.body, (req as any)._mcpApiKeyScopes ?? [], (name) => mcpToolRegistry.getTool(name));
      if (denial) {
        // ENG-3250: a refused knowledge-base write is audited like one the tool refuses.
        auditKbWriteBoundaryRefusal(denial.tool, (req as any)._mcpApiKeyId, (req as any)._agentApiUserId);
        return res.status(403).json({
          jsonrpc: '2.0',
          error: {
            code: -32003,
            message: `Forbidden: API key lacks scope '${denial.requiredScope}' required for tool '${denial.tool}'. Create a key with that scope at https://agentweb.pro (Settings > API Keys).`,
          },
          id: Array.isArray(req.body) ? null : (req.body?.id ?? null),
        });
      }
    }
    // Smartlead tools and other `apiKeyOnly` tools: only an aw_ key holding the scope (checked above) may call them. Every other
    // external caller, OAuth included, is refused here on the request's own auth method.
    if ((req as any)._mcpIsInternal !== true && (req as any)._mcpAuthMethod !== 'api_key') {
      const denial = findApiKeyOnlyToolCallForNonKey(req.body, (name) => mcpToolRegistry.getTool(name));
      if (denial) {
        return res.status(403).json({
          jsonrpc: '2.0',
          error: {
            code: -32003,
            message: `Forbidden: tool '${denial.tool}' needs an AgentWeb API key that holds the '${denial.requiredScope}' scope (Settings > API Keys at https://agentweb.pro).`,
          },
          id: Array.isArray(req.body) ? null : (req.body?.id ?? null),
        });
      }
    }
    // Opt-in-scope tools (e.g. read_email / email:read): aw_ keys need the scope
    // explicitly (checked above); signed-in OAuth users get the same access as a
    // fully scoped key (OAuth parity, 2026-10-31). Anonymous callers are refused.
    if ((req as any)._mcpIsInternal !== true && !['api_key', 'oauth'].includes((req as any)._mcpAuthMethod)) {
      const denial = findApiKeyOnlyToolCall(req.body, (name) => mcpToolRegistry.getTool(name));
      if (denial) {
        return res.status(403).json({
          jsonrpc: '2.0',
          error: {
            code: -32003,
            message: `Forbidden: tool '${denial.tool}' requires signing in to Emma (OAuth).`,
          },
          id: Array.isArray(req.body) ? null : (req.body?.id ?? null),
        });
      }
    }

    // Log all incoming requests
    console.log(`[MCP-SERVER-DEBUG] POST request - sessionId header: ${sessionId || 'MISSING'}, method: ${typeof req.body?.method === 'string' ? req.body.method : 'unknown'}, has session: ${sessionId ? sessions.has(sessionId) : 'N/A'}`);

    try {
      let transport: StreamableHTTPServerTransport;

      if (sessionId && sessions.has(sessionId)) {
        if (!ownsLocalSession(req, sessions.get(sessionId)!)) {
          res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found. Please reinitialize.' }, id: null });
          return;
        }
        // Reuse existing transport for established session
        transport = sessions.get(sessionId)!.transport;
        touchSession(sessionId);
        console.log(`[MCP-SERVER-DEBUG] Using existing session: ${sessionId}`);
      } else if (!sessionId && isInitializeRequest(req.body)) {
        // New initialization request - create new transport
        console.log("[MCP] New Streamable HTTP connection - initializing session");

        // Create session state that will be shared between server and session entry
        const sharedState = {
          agentUserId: (req as any)._agentApiUserId,
          isInternal: (req as any)._mcpIsInternal || false,
          authMethod: (req as any)._mcpAuthMethod as McpAuthMethod | undefined,
          apiKeyId: (req as any)._mcpApiKeyId,
          oauthClientId: (req as any)._mcpOAuthClientId,
          oauthClientName: (req as any)._mcpOAuthClientName,
          clientType: (req as any)._mcpClientType as McpClientType | undefined,
          userAgent: req.get('user-agent'),
          apiKeyScopes: (req as any)._mcpApiKeyScopes as string[] | undefined,
          sessionId: undefined as string | undefined,
        };

        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId: string) => {
            console.log(`[MCP-SERVER-DEBUG] New MCP session created: ${newSessionId}`);
            sharedState.sessionId = newSessionId;
            sessions.set(newSessionId, {
              transport,
              lastActivity: Date.now(),
              agentUserId: sharedState.agentUserId,
              isInternal: sharedState.isInternal,
              authMethod: sharedState.authMethod,
              apiKeyId: sharedState.apiKeyId,
              oauthClientId: sharedState.oauthClientId,
              oauthClientName: sharedState.oauthClientName,
              clientType: sharedState.clientType,
              userAgent: sharedState.userAgent,
            });
            // Persist the minimal metadata another instance needs to rehydrate
            // this session (ENG-114). Best-effort: a store failure only forfeits
            // cross-instance durability (→ the client falls back to a reinit),
            // never the session itself.
            void sessionStore
              .set({
                sessionId: newSessionId,
                agentUserId: sharedState.agentUserId,
                isInternal: sharedState.isInternal,
              })
              .catch((err) => {
                console.error(`[MCP] Session store persist failed for ${newSessionId}:`, err);
              });
            if (!sharedState.isInternal) {
              void recordMcpConnectionAttempt({
                product: 'emma_mcp',
                ref: typeof req.query.ref === 'string' ? req.query.ref : undefined,
                userId: sharedState.agentUserId,
                authMethod: sharedState.authMethod,
                apiKeyId: sharedState.apiKeyId,
                clientId: sharedState.oauthClientId,
                clientName: sharedState.oauthClientName,
                clientType: sharedState.clientType,
                sessionId: newSessionId,
                userAgent: sharedState.userAgent,
                requestId: req.get('x-request-id') || newSessionId,
              }).catch((err) => {
                console.error('[MCP] Failed to record connection attempt:', err);
              });
            }
          }
        });

        // Set up cleanup on close
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && sessions.has(sid)) {
            sessions.delete(sid);
          }
        };

        // Connect server to transport BEFORE handling request
        const server = createMcpServer("Emma - GTM Automation Specialist", sharedState);
        await server.connect(transport);
        
        // Handle the initialization request
        await transport.handleRequest(req, res, req.body);
        return;
      } else if (sessionId) {
        // Session ID provided but unknown to THIS instance's local transport map.
        // Two cases:
        //  (a) Multi-instance deploy (MCP_SESSION_STORE=dynamo): the session was
        //      initialized on another instance. Rehydrate it locally from the
        //      shared store and serve the request — no client-visible 404/reinit
        //      round-trip (ENG-114 AC #1).
        //  (b) Single-instance / genuine miss (server restart wiped the map, the
        //      session was cleaned up as stale, or the default in-memory store
        //      has no record): fall through to 404 so the SDK auto-reinitializes.
        //      With the in-memory store the store mirrors the local map, so this
        //      is always case (b) — behavior is unchanged.
        let rehydrated: McpSessionRecord | null = null;
        try {
          rehydrated = await sessionStore.get(sessionId);
        } catch (err) {
          console.error(`[MCP] Session store lookup failed for ${sessionId}:`, err);
        }

        // The session id is a bearer capability. Only rehydrate for the SAME
        // principal that owns the session — never hand one caller another user's
        // session (IDOR guard). Internal (backend-to-backend) sessions require an
        // internal caller; external sessions require a matching authenticated user.
        const reqUserId = (req as any)._agentApiUserId as string | undefined;
        const reqIsInternal = (req as any)._mcpIsInternal === true;
        // Anonymous discovery sessions (ENG-984) are owned by a per-request
        // `anon_` id, so an exact-match check can never succeed once a follow-up
        // request lands on a different instance (each request mints a fresh id).
        // An anon-owned session may be rehydrated by any anonymous-permitted
        // request: the middleware has already confined it to discovery methods,
        // which grant nothing a brand-new anonymous session wouldn't. Real user
        // sessions still require an exact principal match (IDOR guard).
        const reqIsAnonymous = (req as any)._mcpAuthMethod === 'anonymous';
        const rehydratedIsAnonymous =
          !!rehydrated?.agentUserId && rehydrated.agentUserId.startsWith('anon_');
        const samePrincipal = rehydrated
          ? rehydrated.isInternal
            ? reqIsInternal
            : rehydratedIsAnonymous
              ? reqIsAnonymous
              : !!rehydrated.agentUserId && rehydrated.agentUserId === reqUserId
          : false;

        if (rehydrated && samePrincipal) {
          console.log(`[MCP-SERVER-DEBUG] Rehydrating cross-instance session ${sessionId}`);
          if (!admitBatchMembers(req, res)) return;
          await rehydrateAndServe(req, res, sessionId, rehydrated, req.body);
          void sessionStore.touch(sessionId).catch(() => {
            /* best-effort ttl refresh */
          });
          return;
        }

        // Return 404 (not 400) so the StreamableHTTPClientTransport in the MCP SDK
        // treats this as "session expired" and automatically re-initializes a new
        // session on the next request. Returning 400 caused the SDK to treat the
        // error as terminal — forcing every caller to manually reconnect.
        console.log(`[MCP-SERVER-DEBUG] Unknown session ID ${sessionId} — returning 404 so client auto-reinitializes`);
        res.status(404).json({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: 'Session not found. Please reinitialize.'
          },
          id: null
        });
        return;
      } else {
        // No session ID AND not an initialization request.
        // This happens when a client's session was evicted (cleanupStaleSessions /
        // server restart / multi-instance deploy with no shared session store) and its
        // transport has since dropped or never re-set the mcp-session-id header, so the
        // next non-initialize call arrives bare.
        //
        // Return 404 / -32001 (matching the unknown-session branch above), NOT 400 /
        // -32000. The MCP SDK's StreamableHTTPClientTransport treats 404 as "session
        // expired" and transparently re-runs the initialize handshake, then retries the
        // call with a fresh session; it treats 400 as terminal and forces a manual
        // reconnect. Returning the terminal 400 here was the root cause of
        // emma_create_session (and every subsequent tool call) permanently failing with
        // -32000 'Bad Request: No valid session ID provided' until a manual reconnect.
        // This reuses the same recovery contract established in commit 9799b23b for the
        // unknown-session path (MCP spec / SDK status-code semantics: 404 = recoverable
        // session-expired, mirrored by the Claude Code MCP transport handling).
        console.log('[MCP-SERVER-DEBUG] No session ID on non-init request — returning 404 so client auto-reinitializes');
        res.status(404).json({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: 'Session not found. Please reinitialize.'
          },
          id: null
        });
        return;
      }

      // Handle the request with existing transport. A batch is charged for its other members only now that it will be served.
      if (!admitBatchMembers(req, res)) return;
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[MCP] Error handling POST request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Internal server error'
          },
          id: null
        });
      }
    }
  });

  // GET handler - opens SSE stream for server-to-client notifications
  app.get("/mcp", validateMcpAccessToken, async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (!sessionId) {
      res.status(400).send('Missing session ID');
      return;
    }
    if (!sessions.has(sessionId) || !ownsLocalSession(req, sessions.get(sessionId)!)) {
      // Session expired/unknown — return 404 so MCP SDK client auto-reinitializes.
      res.status(404).send('Session not found. Please reinitialize.');
      return;
    }

    touchSession(sessionId);
    
    // Disable timeout for SSE connections to prevent premature termination
    res.setTimeout(0);
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    const transport = sessions.get(sessionId)!.transport;
    await transport.handleRequest(req, res);
  });

  // DELETE handler - terminates session
  app.delete("/mcp", validateMcpAccessToken, async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (!sessionId) {
      res.status(400).send('Missing session ID');
      return;
    }

    // The session id is a bearer capability — a caller may only terminate a
    // session it OWNS. Never let one principal evict another user's session,
    // locally or from the shared store (which any instance can reach). Respond
    // 204 for a non-owned / already-gone session so we neither error nor leak
    // whether it exists (IDOR guard; mirrors the rehydrate path above).
    const reqUserId = (req as any)._agentApiUserId as string | undefined;
    const reqIsInternal = (req as any)._mcpIsInternal === true;
    const ownsSession = (owner: { agentUserId?: string; isInternal: boolean }): boolean =>
      owner.isInternal ? reqIsInternal : !!owner.agentUserId && owner.agentUserId === reqUserId;

    const local = sessions.get(sessionId);
    if (!local) {
      // Not live here. Evict from the shared store ONLY if the caller owns it,
      // so termination stays globally consistent (ENG-114 AC #3) without
      // becoming a cross-user eviction primitive.
      let record: McpSessionRecord | null = null;
      try {
        record = await sessionStore.get(sessionId);
      } catch (err) {
        console.error(`[MCP] Session store lookup failed for ${sessionId}:`, err);
      }
      if (record && ownsSession(record)) {
        await sessionStore.delete(sessionId).catch((err) => {
          console.error(`[MCP] Session store delete failed for ${sessionId}:`, err);
        });
      }
      res.status(204).send();
      return;
    }

    // Live on this instance — only the owner may terminate it, and with the credential that opened it (ENG-2840: another key of the
    // same account could otherwise end it). Both checks: ownsLocalSession alone would let any anonymous caller end an anonymous session.
    if (!ownsSession(local) || !ownsLocalSession(req, local)) {
      res.status(204).send();
      return;
    }

    try {
      const transport = local.transport;
      await transport.handleRequest(req, res);
      // Evict from the shared store too so no other instance rehydrates it.
      await sessionStore.delete(sessionId).catch((err) => {
        console.error(`[MCP] Session store delete failed for ${sessionId}:`, err);
      });
    } catch (error) {
      console.error('[MCP] Error handling session termination:', error);
      if (!res.headersSent) {
        res.status(500).send('Error processing session termination');
      }
    }
  });

  const isSecured = !!process.env.MCP_ACCESS_TOKEN;
  console.log(`[MCP] HTTP Server initialized (secured: ${isSecured})`);
}
