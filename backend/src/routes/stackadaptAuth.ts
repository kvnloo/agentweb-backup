import express from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateToken } from '../middleware/auth';
import { createAccount, deleteAccountById, getAccountsByUserId, StackAdaptConfig } from '../services/connectedAccountsDb';
import { scrubStackAdaptSecrets, StackAdaptError } from '../services/stackadapt/stackadaptGraphqlClient';
import { runStackAdaptAction } from '../services/stackadapt/stackadaptReporting';
import {
  resolveStackAdapt,
  stackAdaptAccountId,
  STACKADAPT_PLATFORM,
  teammateStackAdaptConnections,
} from '../services/stackadapt/stackadaptConnection';
import { orgDb, userDb } from '../services/db';
import { canInOrg } from '../services/orgAuthz';
import { redactAccountSecrets } from '../utils/accountSecretRedaction';
import { encryptPassword } from '../utils/crypto';
import { NON_EXPIRING_TOKEN_TIMESTAMP } from '../utils/tokenUtils';

/**
 * StackAdapt connection endpoints (ENG-2491), backend only — a portal Settings card calls these:
 *   POST   /api/oauth/stackadapt/connect     { api_token } -> validates by listing advertisers, stores it encrypted; with an
 *                                             org, shared with that org and bound to it (409 if a teammate already connected)
 *   POST   /api/oauth/stackadapt/validate    -> re-checks the org's saved token by listing advertisers
 *   DELETE /api/oauth/stackadapt/disconnect  -> removes the caller's own connection; with none, an org owner/admin removes
 *                                             every teammate connection in the org (403 anyone else, 404 nothing to remove)
 * The token is never returned or logged. Reporting itself is the read-only `call_stackadapt_reporting_api` tool.
 */
const router = express.Router();

// connect and validate make an outbound call; without a limit /connect is a free StackAdapt-token validator.
const outboundLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => String(req.user?.userId ?? 'anonymous'),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many StackAdapt connection attempts. Try again in a few minutes.' },
});

/** Lists advertisers (first page) with the token: the validity check for both connect and validate. */
async function countAdvertisers(token: string): Promise<number> {
  const result = await runStackAdaptAction(token, { action: 'list_advertisers', first: 100 });
  return (result.advertisers as unknown[]).length;
}

function sendStackAdaptFailure(res: express.Response, error: unknown, token: string, rejectedStatus: number) {
  if (error instanceof StackAdaptError && error.kind === 'unauthorized') {
    return res.status(rejectedStatus).json({ error: 'StackAdapt rejected this API token. Check it is a current StackAdapt GraphQL API token.' });
  }
  if (error instanceof StackAdaptError && error.kind === 'rate_limited') {
    return res.status(429).json({ error: 'StackAdapt is rate-limiting requests. Try again in a minute.' });
  }
  console.error('[StackAdapt] token check failed:', scrubStackAdaptSecrets(error instanceof Error ? error.message : String(error), token));
  return res.status(502).json({ error: 'Could not verify the token with StackAdapt. Try again shortly.' });
}

router.post('/connect', authenticateToken, outboundLimiter, async (req: any, res) => {
  const userId = req.user.userId;
  const token = typeof req.body?.api_token === 'string' ? req.body.api_token.trim() : '';
  if (!token) return res.status(400).json({ error: 'A StackAdapt API token is required.' });
  if (token.length > 512 || /\s/.test(token)) {
    return res.status(400).json({ error: 'That does not look like a StackAdapt API token. Paste only the token.' });
  }

  // One connection per org: a second one would make every lookup ambiguous and hide the tool for the whole org.
  // Checked before the outbound call, so nothing is validated or stored.
  let orgId: string | undefined;
  try {
    if ((await teammateStackAdaptConnections(userId)).length > 0) {
      return res.status(409).json({
        error: 'A teammate already connected StackAdapt for your organization. They, or an org owner or admin, must disconnect it before a new token can be connected.',
      });
    }
    orgId = (await userDb.getUserByIdConsistent(userId))?.orgId || undefined;
  } catch (error) {
    console.error('[StackAdapt] failed to check existing connections:', error instanceof Error ? error.message : String(error));
    return res.status(500).json({ error: 'Failed to save the StackAdapt connection.' });
  }

  let advertiserCount: number;
  try {
    advertiserCount = await countAdvertisers(token);
  } catch (error) {
    return sendStackAdaptFailure(res, error, token, 422);
  }

  try {
    const config: StackAdaptConfig = {
      account_type: 'api_key',
      access_token: encryptPassword(token, userId),
      token_expires_at: NON_EXPIRING_TOKEN_TIMESTAMP,
      advertiser_count: advertiserCount,
      ...(orgId ? { org_id: orgId } : {}),
    };
    // With an org, an org-level credential bound to that org: its members may run reports with it while the connector
    // is still in it (stackadaptConnection.ts). Without one it is private, and a reconnect after leaving an org
    // un-shares the old row.
    const account = await createAccount(userId, STACKADAPT_PLATFORM, {
      account_id: stackAdaptAccountId(userId),
      account_name: 'StackAdapt',
      config,
    }, orgId ? { shareWithOrg: true } : { resetSharing: true });
    return res.json({
      success: true,
      account: redactAccountSecrets(account),
      advertiser_count: advertiserCount,
      ...(advertiserCount === 0 ? { warning: 'The token works but sees no advertisers yet.' } : {}),
    });
  } catch (error) {
    console.error('[StackAdapt] failed to save the connection:', scrubStackAdaptSecrets(error instanceof Error ? error.message : String(error), token));
    return res.status(500).json({ error: 'Failed to save the StackAdapt connection.' });
  }
});

router.post('/validate', authenticateToken, outboundLimiter, async (req: any, res) => {
  const resolved = await resolveStackAdapt(req.user.userId);
  if (!resolved.ok) {
    return res.status(resolved.reason === 'not_connected' ? 404 : 409).json({ valid: false, error: resolved.message });
  }
  try {
    const advertiserCount = await countAdvertisers(resolved.token);
    return res.json({ valid: true, advertiser_count: advertiserCount, shared_by_teammate: resolved.ownerUserId !== req.user.userId });
  } catch (error) {
    if (error instanceof StackAdaptError && error.kind === 'unauthorized') {
      return res.json({ valid: false, error: 'StackAdapt rejected the saved API token. Reconnect StackAdapt.' });
    }
    return sendStackAdaptFailure(res, error, resolved.token, 422);
  }
});

router.delete('/disconnect', authenticateToken, async (req: any, res) => {
  const userId = req.user.userId;
  try {
    const own = (await getAccountsByUserId(userId)).find((a) => a.platform === STACKADAPT_PLATFORM);
    if (own) {
      await deleteAccountById(userId, STACKADAPT_PLATFORM, own.account_id);
      return res.json({ success: true });
    }
    // Offboarding: an org owner or admin removes every teammate connection in the org — exactly the ones connect
    // refuses on — whether or not the lookup could use them (ambiguous, unreadable). Consistent reads (here and in
    // teammateStackAdaptConnections) so a just-demoted admin or a connector who just left is not judged on a stale row.
    const teammates = await teammateStackAdaptConnections(userId);
    const caller = await userDb.getUserByIdConsistent(userId);
    const org = caller?.orgId ? await orgDb.getOrgById(caller.orgId, undefined, true) : null;
    const mayManage = !!caller && !!org
      && canInOrg({ userId, orgId: caller.orgId, orgRole: caller.orgRole }, org, 'org:accounts:manage');
    if (teammates.length === 0) return res.status(404).json({ error: 'StackAdapt is not connected.' });
    if (!mayManage) {
      return res.status(403).json({ error: 'This StackAdapt connection was added by a teammate; only they or an org owner or admin can disconnect it.' });
    }
    for (const account of teammates) {
      await deleteAccountById(account.userId, STACKADAPT_PLATFORM, account.account_id);
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('[StackAdapt] failed to disconnect:', error instanceof Error ? error.message : String(error));
    return res.status(500).json({ error: 'Failed to disconnect StackAdapt.' });
  }
});

export default router;
