import express from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth';
import { actorFromRequest, cleanReason, getPauseStatus, pauseOutreach, publicChange, unpauseAllowance, unpauseOutreach, type Actor, type PauseStatus } from '../services/outreachPause';

/**
 * ENG-3401: the account-level outreach pause (services/outreachPause.ts has the rules).
 *   GET  /api/outreach-pause          status, the last changes, and whether this caller may resume
 *   POST /api/outreach-pause/pause    { reason }: anyone acting for the account, agents included (MCP, API keys, Emma's own calls)
 *   POST /api/outreach-pause/unpause  { reason }: only the account owner (or an org owner or admin) in their own login session
 * A share-link visitor (a restricted self-call) can do none of these: they act under the owner's id but are not acting for the owner.
 */
const router = express.Router();
router.use(authenticateToken);

const perUser = (req: any) => `${String(req.user?.userId ?? 'anonymous')}:${req.isSelfCall === true ? 'agent' : req.delegateInfo?.isDelegated === true ? 'delegate' : 'ui'}`; // a delegate session never uses up the owner's changes
const changeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: perUser, validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many changes. Try again in a few minutes.', code: 'rate_limited' },
});

/** Who is changing it, as the audit records it. A delegate session is recorded as the staff member behind it. */
export const actorOf = (req: AuthenticatedRequest): Actor => actorFromRequest(req as any);

const caller = (req: AuthenticatedRequest) => ({
  userId: req.user.userId,
  isSelfCall: req.isSelfCall === true,
  isDelegated: req.delegateInfo?.isDelegated === true,
  restrictionProfile: req.restrictionProfile,
  isOutsideAgentCall: req.isOutsideAgentCall === true,
});

const view = (status: PauseStatus, extra: Record<string, unknown> = {}) => ({
  paused: status.paused,
  scope: status.scope.kind,
  changedAt: status.changedAt ?? null,
  ...(status.unreadable ? { unreadable: true } : {}),
  recentChanges: status.audit.slice(0, 20).map(publicChange),
  ...extra,
});

const wrap = (fn: (req: AuthenticatedRequest, res: express.Response) => Promise<unknown>) => async (req: express.Request, res: express.Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (authReq.restrictionProfile) return void res.status(403).json({ error: 'Not available in a shared session.', code: 'restricted' });
    await fn(authReq, res);
  } catch (error) {
    console.error('[outreachPause] route error:', (error as Error)?.message);
    if (!res.headersSent) res.status(503).json({ error: 'Could not read or change the outreach pause. Check whether it is on, then try again.', code: 'outreach_pause_unavailable' });
  }
};

router.get('/', wrap(async (req, res) => {
  const status = await getPauseStatus(req.user.userId); // the pause state itself: when it cannot be read, 503 (wrap)
  // Whether this caller may resume is a second question (the org and the caller's role). When only that cannot be read, the pause state is still
  // reported as it is, with canResume false and canResumeUnknown, never as a 503 that would show sending as held when it is not.
  let canResume = false;
  let canResumeUnknown = false;
  try {
    canResume = (await unpauseAllowance(caller(req))).ok;
  } catch (error) {
    canResumeUnknown = true;
    console.error('[outreachPause] could not tell whether the caller may resume:', (error as Error)?.message);
  }
  res.json(view(status, { canResume, ...(canResumeUnknown ? { canResumeUnknown: true } : {}) }));
}));

router.post('/pause', changeLimiter, wrap(async (req, res) => {
  const reason = cleanReason(req.body?.reason);
  if (!reason) return void res.status(400).json({ error: 'Say why outreach is being paused (reason).', code: 'reason_required' });
  const status = await pauseOutreach(req.user.userId, actorOf(req), reason);
  res.json(view(status, { changed: status.changed }));
}));

router.post('/unpause', changeLimiter, wrap(async (req, res) => {
  const allowance = await unpauseAllowance(caller(req));
  if (!allowance.ok) {
    const actor = actorOf(req);
    console.warn('[outreachPause] unpause refused', JSON.stringify({ account: req.user.userId, actorUserId: actor.userId, kind: actor.kind, via: actor.via }));
    return void res.status(403).json({ error: allowance.message, code: 'unpause_not_allowed' });
  }
  const reason = cleanReason(req.body?.reason);
  if (!reason) return void res.status(400).json({ error: 'Say why outreach is being resumed (reason).', code: 'reason_required' });
  const status = await unpauseOutreach(req.user.userId, actorOf(req), reason, allowance.scopes);
  res.json(view(status, { changed: status.changed }));
}));

export default router;
