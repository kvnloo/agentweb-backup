import { EvaluationDenied, isEvaluationUser, requireActiveEvaluation } from '../services/evaluationPolicy';
import { Request, Response, NextFunction } from 'express';
import { userDb } from '../services/db';
import { verifyLoginToken } from '../utils/loginToken';
import { normalizeRestrictionClaim, type RestrictionProfileId } from '../services/toolRestrictionProfiles';

export interface AuthenticatedRequest extends Request {
  user: {
    userId: string;
    email: string;
    isAdmin: boolean;
    roles?: ('partner' | 'customer' | 'free')[];
  };
  delegateInfo?: {
    adminUserId: string;
    adminEmail: string;
    isDelegated: boolean;
    isContractor?: boolean;
    /**
     * True only when the verified delegate token carries `delegateAccess.via = 'staff_portal'` (minted by the admin route's browser flow,
     * mintStaffPortalDelegateToken) AND the delegator is still an admin and not a contractor (read on this request). Agents' `client_id`
     * tokens, contractor tokens, evaluation tokens and older tokens never have it.
     */
    viaStaffPortal?: boolean;
  };
  /**
   * ENG-2962: true when the login token is a self-call token (`_svc`), which only mcpFetch mints: the request was made by an MCP
   * tool on someone's behalf, not by a person in the app. Routes that need a person's own action (approving an outward action) check it.
   */
  isSelfCall?: boolean;
  /**
   * ENG-2816 (step 3): the restriction the person or run behind a SELF-CALL acts under (a share-link visitor, or a scheduled run of
   * a schedule a visitor wrote), carried as the `_rp` claim of the self-call token mcpFetch mints. Set ONLY from a verified `_svc`
   * token (see `restrictionProfileOfToken`); never from a header, a body or an ordinary login. A schedule write that arrives with it
   * is a visitor's write.
   */
  restrictionProfile?: RestrictionProfileId;
  /**
   * ENG-2840: the id of the outside caller's API key when this is a self-call made while it publishes or rolls a publish back (the `_opk`
   * claim). Set ONLY from a verified `_svc` token. The route reads the key again immediately before it changes anything live.
   */
  outsidePublishKeyId?: string;
  /**
   * ENG-2840: true when this is a self-call made for an outside agent (the `_ext` claim). Set ONLY from a verified `_svc` token.
   * Page creation uses it to refuse building over a page that may be live.
   */
  isOutsideAgentCall?: boolean;
}

export interface UserPayload {
  userId: string;
  email: string;
  isAdmin: boolean;
  roles?: ('partner' | 'customer' | 'free')[];
  /**
   * Session version the token was minted with. Compared against the user's current
   * `sessionVersion` in the DB; a mismatch means the password was changed after this
   * token was issued, so the token is rejected (other-device logout). Absent = 0.
   */
  sv?: number;
  /** Marks short-lived service-to-service self-call tokens — isAdmin claim is trusted directly */
  _svc?: boolean;
  /** ENG-2816 (step 3): the restriction profile the self-call acts under. Only meaningful on a `_svc` token; see `restrictionProfileOfToken`. */
  _rp?: unknown;
  /** ENG-2840: API key id of an outside publish. Only meaningful on a `_svc` token; see `outsidePublishKeyOfToken`. */
  _opk?: unknown;
  /** ENG-2840: the self-call is made for an outside agent. Only meaningful on a `_svc` token; see `isOutsideAgentToken`. */
  _ext?: unknown;
  // Delegation fields
  delegateAccess?: {
    scope?: 'evaluation';
    /** Set only by mintStaffPortalDelegateToken (admin route, staff browser flow). */
    via?: 'staff_portal';
    adminUserId: string;
    adminEmail: string;
    targetUserId: string;
    targetEmail: string;
  };
  /**
   * Delegate-token epoch (ENG-1506). Stamped from the TARGET user's
   * `delegateTokenEpoch` at mint time and compared against the stored value on
   * every request, so an admin can cut off outstanding support access without
   * waiting for the token to expire. Absent = 0.
   */
  dte?: number;
}

// Common function to extract user from request token (returns null if no token or invalid)
// Also returns the decoded payload for delegate info if needed
// `rethrowErrors` is for a caller that must tell a refusal from a failure: whatever threw reaches it instead of reading as "no user".
export async function getUserFromToken(req: Request, { rethrowErrors = false }: { rethrowErrors?: boolean } = {}): Promise<{
  user: { userId: string; email: string; isAdmin: boolean; roles?: ('partner' | 'customer' | 'free')[] } | null;
  decoded?: UserPayload;
  adminUser?: { userId: string; email: string; isContractor?: boolean; isAdmin?: boolean };
}> {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return { user: null };
  }

  try {
    const decoded = verifyLoginToken<UserPayload>(token);

    // Evaluation Access Portal delegation stays a candidate principal; generic delegation remains denied.
    if (isEvaluationUser(decoded.userId) || isEvaluationUser(decoded.delegateAccess?.targetUserId) || isEvaluationUser(decoded.delegateAccess?.adminUserId)) {
      if (decoded._svc || decoded.isAdmin || !isEvaluationUser(decoded.userId)) return { user: null };
      const delegate = decoded.delegateAccess;
      if (delegate && (delegate.scope !== 'evaluation' || delegate.targetUserId !== decoded.userId ||
          delegate.targetEmail !== decoded.email || isEvaluationUser(delegate.adminUserId))) return { user: null };
      const evaluation = await requireActiveEvaluation(decoded.userId);
      if (decoded.email !== evaluation.email) return { user: null };
      const account = await userDb.getUserByEmailConsistent(evaluation.email);
      if (!account || account.userId !== decoded.userId || account.isActive !== true || account.isAdmin || account.orgId ||
          (decoded.sv ?? 0) < (account.sessionVersion ?? 0)) return { user: null };
      let adminUser;
      if (delegate) {
        if (!Number.isSafeInteger(decoded.dte) || !Number.isSafeInteger(decoded.sv) ||
            decoded.dte !== (account.delegateTokenEpoch ?? 0) || decoded.sv !== (account.sessionVersion ?? 0)) return { user: null };
        adminUser = await userDb.getUserByIdConsistent(delegate.adminUserId);
        if (!adminUser || adminUser.userId !== delegate.adminUserId || adminUser.email !== delegate.adminEmail ||
            adminUser.isAdmin !== true || adminUser.isActive !== true) return { user: null };
      }
      return { user: { userId: account.userId, email: account.email, isAdmin: false, roles: ['customer'] }, decoded,
        ...(adminUser ? { adminUser: { userId: adminUser.userId, email: adminUser.email } } : {}) };
    }

    // Handle delegate access tokens
    if (decoded.delegateAccess) {
      // This is a delegate token - admin or contractor accessing as another user
      const adminUser = await userDb.getUserById(decoded.delegateAccess.adminUserId);
      const targetUser = await userDb.getUserById(decoded.delegateAccess.targetUserId);

      // A frozen delegator (a contractor; admins can't be frozen) loses access. A frozen target stays open to support.
      if (!adminUser || adminUser.isActive === false || !targetUser) {
        return { user: null };
      }

      const isAdmin = adminUser.isAdmin;
      const isContractor = adminUser.roles?.includes('contractor');

      // Contractors may only delegate to users in their assigned list
      if (!isAdmin && isContractor) {
        const assignedIds: string[] = (adminUser as any).contractorAssignedUserIds || [];
        if (!assignedIds.includes(decoded.delegateAccess.targetUserId)) {
          return { user: null };
        }
      } else if (!isAdmin && !isContractor) {
        return { user: null };
      }

      // ENG-1506. Two independent kill switches for a delegate token, because
      // until now there were none: the only thing standing between a leaked
      // support token and the customer's account was the clock.
      //
      // Same `<` (token behind server) comparison as the sessionVersion check
      // below, and for the same eventual-consistency reason: getUserById reads
      // an eventually-consistent GSI, so a freshly-minted token can legitimately
      // carry a value the read has not caught up to yet. A strict `!==` would
      // reject the token the admin just created.
      //
      // 1. delegateTokenEpoch — revokes support access on demand, without
      //    logging the customer out of their own devices.
      if ((decoded.dte ?? 0) < (targetUser.delegateTokenEpoch ?? 0)) {
        return { user: null };
      }
      // 2. the TARGET user's sessionVersion — a customer changing their password
      //    should end delegate sessions too. This branch used to return before
      //    reaching the sessionVersion check further down, so a delegate token
      //    outlived the password change that was supposed to kill every session.
      if ((decoded.sv ?? 0) < (targetUser.sessionVersion ?? 0)) {
        return { user: null };
      }

      return {
        user: {
          userId: targetUser.userId,
          email: targetUser.email,
          isAdmin: targetUser.isAdmin || false,
          roles: (targetUser.roles && targetUser.roles.length > 0 ? targetUser.roles : ['customer']) as ('partner' | 'customer' | 'free')[]
        },
        decoded,
        adminUser: {
          userId: adminUser.userId,
          email: adminUser.email,
          isContractor: !!isContractor && !isAdmin,
          isAdmin: isAdmin === true,
        }
      };
    } else if (decoded._svc) {
      // Service-to-service self-call token (generated by mcpFetch/generateSelfCallToken).
      // Trust the JWT claims directly — DB lookup would overwrite isAdmin with the real
      // user's DB value, defeating the purpose of elevating privileges for admin delegation.
      return {
        user: {
          userId: decoded.userId,
          email: decoded.email,
          isAdmin: decoded.isAdmin || false,
          roles: (decoded.roles && decoded.roles.length > 0 ? decoded.roles : ['partner']) as ('partner' | 'customer' | 'free')[]
        },
        decoded
      };
    } else {
      // Normal token - get the user data
      if (decoded.userId?.startsWith("deleted_")) {
        return { user: null };
      }

      const user = await userDb.getUserById(decoded.userId);

      // ENG-3620: a frozen account's logins stop at the next request; they work again after an unfreeze.
      if (!user || user.isActive === false) {
        return { user: null };
      }

      // Reject tokens minted before the user's most recent password change.
      // A bumped sessionVersion invalidates every token carrying an older `sv`,
      // logging out all other devices. Both sides default to 0 for backward compat.
      //
      // Use `<` (token behind server), NOT `!==`: getUserById reads the
      // UserIdIndex GSI, which is eventually consistent. Right after a password
      // change the GSI can still return the stale (lower) sessionVersion while
      // the freshly-issued token already carries the new (higher) `sv`. A strict
      // `!==` would then reject that brand-new token and log the user out of the
      // very device they just used. A token's `sv` can only exceed the stored
      // value because the server legitimately signed it, so accepting `>=` is safe.
      if ((decoded.sv ?? 0) < (user.sessionVersion ?? 0)) {
        return { user: null };
      }

      return {
        user: {
          userId: user.userId,
          email: user.email,
          isAdmin: user.isAdmin || false,
          roles: (user.roles && user.roles.length > 0 ? user.roles : ['partner']) as ('partner' | 'customer' | 'free')[]
        },
        decoded
      };
    }
  } catch (error) {
    if (rethrowErrors) throw error;
    return { user: null };
  }
}

/**
 * `refused` is a definite no: the token is not a good login (expired included), or the accounts were read and say no. `unchecked` means they
 * could not be read: nothing may be done on the token's authority then, but nothing has refused it either.
 */
export type DelegateStanding = 'stands' | 'refused' | 'unchecked';

/**
 * Where a delegate token stands by the account checks HTTP makes on every request (the delegator is still an admin, or a contractor
 * assigned to the target; neither a revoke nor the target's password change has happened since it was issued). Sockets use it too.
 */
export async function delegateTokenStanding(token: string): Promise<DelegateStanding> {
  try {
    const req = { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
    return (await getUserFromToken(req, { rethrowErrors: true })).user ? 'stands' : 'refused';
  } catch (error) {
    if (isRefusal(error, token)) return 'refused';
    console.warn('[auth] a delegate token could not be checked:', (error as Error)?.message);
    return 'unchecked';
  }
}

/** Whether what `getUserFromToken` threw says no to this login. Anything else means the accounts could not be read. */
function isRefusal(error: unknown, token: string): boolean {
  return error instanceof EvaluationDenied || !isLoginToken(token);
}

function isLoginToken(token: string): boolean {
  try {
    verifyLoginToken(token);
    return true;
  } catch {
    return false;
  }
}

export async function delegateTokenStillStands(token: string): Promise<boolean> {
  return (await delegateTokenStanding(token)) === 'stands';
}

/**
 * ENG-2816 (step 3): the restriction profile a verified token carries, or undefined.
 *
 * Trusted ONLY on a self-call token (`_svc`), which only mcpFetch mints and signs with the server secret: an ordinary login, a
 * delegate token or any other token that happens to carry an `_rp` field is ignored, so nothing a caller controls can set (or
 * strip) it. A claim that is present but not a known profile id reads as the strictest known profile, not as no claim.
 */
export function restrictionProfileOfToken(decoded: UserPayload | undefined): RestrictionProfileId | undefined {
  if (!decoded || decoded._svc !== true || decoded.delegateAccess) return undefined;
  return normalizeRestrictionClaim(decoded._rp);
}

/** ENG-2840: the outside publishing key a verified self-call token names, or undefined. Trusted only on `_svc`, like `_rp` above. */
export function outsidePublishKeyOfToken(decoded: UserPayload | undefined): string | undefined {
  if (!decoded || decoded._svc !== true || decoded.delegateAccess) return undefined;
  return typeof decoded._opk === 'string' && decoded._opk ? decoded._opk : undefined;
}

/** ENG-2840: whether a verified self-call token was minted for an outside agent. Trusted only on `_svc`, like `_rp` above. */
export function isOutsideAgentToken(decoded: UserPayload | undefined): boolean {
  return !!decoded && decoded._svc === true && !decoded.delegateAccess && decoded._ext === true;
}

export async function authenticateToken(req: Request, res: Response, next: NextFunction) {
  let result: Awaited<ReturnType<typeof getUserFromToken>>;
  try {
    result = await getUserFromToken(req, { rethrowErrors: true });
  } catch (error) {
    // ENG-3889: the portal ends the session on a 401 `session_invalid`, and accounts that can't be read say nothing about the login.
    if (!isRefusal(error, req.headers['authorization']?.split(' ')[1] ?? '')) {
      console.error('[auth] a login could not be checked:', (error as Error)?.message);
      return res.status(503).json({ message: 'Service temporarily unavailable' });
    }
    result = { user: null };
  }

  if (!result.user) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }
    // `code` lets the frontend distinguish a dead app session (token expired,
    // signature invalid, user gone, or session version bumped by a password
    // change) from the many route-level 401s that signal a disconnected
    // third-party integration. Only this code should trigger a global logout.
    return res.status(401).json({ message: 'Invalid token', code: 'session_invalid' });
  }

  // Set user properties to the request object
  const authReq = req as AuthenticatedRequest;
  authReq.user = result.user;
  authReq.isSelfCall = result.decoded?._svc === true;
  authReq.restrictionProfile = restrictionProfileOfToken(result.decoded);
  authReq.outsidePublishKeyId = outsidePublishKeyOfToken(result.decoded);
  authReq.isOutsideAgentCall = isOutsideAgentToken(result.decoded);

  // Handle delegate info if needed (for backward compatibility)
  if (result.decoded?.delegateAccess && result.adminUser) {
    authReq.delegateInfo = {
      adminUserId: result.adminUser.userId,
      adminEmail: result.adminUser.email,
      isDelegated: true,
      isContractor: result.adminUser.isContractor,
      viaStaffPortal: result.decoded.delegateAccess.via === 'staff_portal' && result.adminUser.isAdmin === true && result.adminUser.isContractor !== true,
    };
  }

  next();
}

/**
 * Returns true only if the request represents a real (non-delegated) admin session.
 * When an admin delegates to another admin user, the delegated session should NOT
 * inherit admin privileges — it should operate as the target user only.
 * Use this helper instead of checking `req.user.isAdmin` directly.
 */
export function isRealAdmin(req: Request): boolean {
  const authReq = req as AuthenticatedRequest;
  if (!authReq.user?.isAdmin) return false;
  // Delegated sessions must not get admin powers, even if target is also an admin
  if (authReq.delegateInfo?.isDelegated) return false;
  return true;
}

/**
 * ENG-3401 (design v2.4, section 1.3): true only when a person made this request in the app, signed in as themselves: their own login token, not a self-call
 * an MCP tool made for an agent, a schedule or a share-link visitor (`_svc`, with or without a restriction), not an outside agent's call, and not staff signed
 * in as the customer (delegate access). REST actions that only the account's own person may take (continuing a held lead, and later resume and bring-back)
 * check it.
 */
export function personRequest(req: Request): boolean {
  const authReq = req as AuthenticatedRequest;
  return !!authReq.user?.userId
    && authReq.isSelfCall !== true
    && !authReq.delegateInfo?.isDelegated
    && !authReq.restrictionProfile
    && authReq.isOutsideAgentCall !== true;
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;

  if (!authReq.user) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  // Delegated sessions must not get admin powers, even if target user is an admin
  if (!isRealAdmin(req)) {
    return res.status(403).json({ message: 'Admin access required' });
  }

  next();
}

export async function isAdmin(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;

  // Check if user exists in request (should be added by authenticateToken)
  if (!authReq.user) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  // Delegated sessions must not get admin powers, even if target user is an admin
  if (!isRealAdmin(req)) {
    return res.status(403).json({ message: 'Admin access required' });
  }

  next();
}
