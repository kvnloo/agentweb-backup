/**
 * ENG-3295: POST /api/agentsuite/claim — agent reply claim lock.
 * Service-to-service auth via the `x-service-secret` header (same pattern as middleware/serviceAuth),
 * secret from AGENTSUITE_CLAIM_SERVICE_SECRET. Fails closed: 503 when the secret is unset or the
 * feature flag is off, 401 on mismatch.
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { timingSafeEqual } from "crypto";
import { claimReply, InMemoryClaimStore, InvalidClaimError, type ClaimStore } from "../services/agentSuiteReplyClaim";

export const AGENTSUITE_CLAIM_SECRET_ENV = "AGENTSUITE_CLAIM_SERVICE_SECRET";

function safeEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  if (x.length !== y.length) {
    timingSafeEqual(y, y);
    return false;
  }
  return timingSafeEqual(x, y);
}

export function requireAgentSuiteServiceSecret(req: Request, res: Response, next: NextFunction) {
  if (process.env.SLACK_START_PROVISION_ENABLED !== "true") return res.status(503).json({ error: "disabled" });
  const expected = process.env[AGENTSUITE_CLAIM_SECRET_ENV];
  if (!expected) return res.status(503).json({ error: "service secret not configured" });
  const provided = req.header("x-service-secret");
  if (typeof provided !== "string" || !safeEquals(provided, expected)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  return next();
}

export function createAgentSuiteClaimRouter(store: ClaimStore = new InMemoryClaimStore()): Router {
  const router = Router();
  router.post("/claim", requireAgentSuiteServiceSecret, async (req: Request, res: Response, next: NextFunction) => {
    const { channel, ts, agent, ttlMs } = req.body ?? {};
    try {
      const result = await claimReply({ channel, ts, agent, ttlMs }, store);
      return res.status(result.claimed ? 200 : 409).json(result);
    } catch (error) {
      if (error instanceof InvalidClaimError) return res.status(400).json({ error: error.message });
      return next(error); // Express 4 doesn't answer when an async handler fails
    }
  });
  return router;
}

export default createAgentSuiteClaimRouter();
