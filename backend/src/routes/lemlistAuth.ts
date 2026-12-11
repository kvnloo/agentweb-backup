import express from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateToken } from '../middleware/auth';
import { createAccount, deleteAccountById, type LemlistConfig } from '../services/connectedAccountsDb';
import { getTeam, LemlistApiError, LemlistUnexpectedResponseError, scrubLemlistSecrets } from '../services/lemlistService';
import { lemlistAccountId } from '../services/lemlistConnection';
import { lemlistDisplayName } from '../services/lemlistResult';
import { LEMLIST_DISABLED_MESSAGE, lemlistEnabled } from '../services/lemlistFlags';
import { getLemlistAccountService, removeLemlistWebhooksBeforeDisconnect } from '../services/lemlistRuntime';
import { redactAccountSecrets } from '../utils/accountSecretRedaction';
import { encryptPassword } from '../utils/crypto';
import { NON_EXPIRING_TOKEN_TIMESTAMP } from '../utils/tokenUtils';

/**
 * Connecting and disconnecting a customer's own Lemlist account with an API key. Mirrors routes/smartleadAuth.ts: the key is validated with one
 * cheap call (GET /team), stored encrypted as a connected account, and reconnecting replaces it. Off (404) unless LEMLIST_INTEGRATION_ENABLED,
 * except GET /status, which answers { enabled } to a signed-in user either way.
 */
const router = express.Router();

// The one route that answers while the integration is off, and says so: the portal needs "not available here" to look different from "not connected".
// Declared BEFORE the gate below. It tells a signed-in user the state of one switch and nothing else (no connection, key or team), which every other
// route here would refuse with a 404 while the switch is off.
// Not to be cached (the switch can change), and limited per user so that it cannot be hammered.
const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => String(req.user?.userId ?? 'anonymous'),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many requests. Try again in a minute.' },
});
router.get('/status', authenticateToken, statusLimiter, (_req, res) => res.set('Cache-Control', 'no-store').json({ enabled: lemlistEnabled() }));

router.use((_req, res, next) => (lemlistEnabled() ? next() : res.status(404).json({ error: LEMLIST_DISABLED_MESSAGE })));

// /connect makes an outbound call with a user-supplied key: without a limit it is a free Lemlist-key validator.
const connectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => String(req.user?.userId ?? 'anonymous'),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many attempts to connect a Lemlist key. Try again in a few minutes.' },
});

router.post('/connect', authenticateToken, connectLimiter, async (req: any, res) => {
  const userId = req.user.userId;
  const apiKey = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : '';
  if (!apiKey) return res.status(400).json({ error: 'A Lemlist API key is required.' });
  if (apiKey.length > 200 || /\s/.test(apiKey)) return res.status(400).json({ error: 'That does not look like a Lemlist API key. Paste only the key.' });

  let team: { id: string; name: string };
  try {
    // No retries: this waits on the user's screen.
    team = await getTeam(apiKey, { maxRetries: 0 });
  } catch (error) {
    const status = error instanceof LemlistApiError ? error.status : undefined;
    if (status === 401 || status === 403) return res.status(422).json({ error: 'Lemlist rejected this key. Check it is a current API key from Lemlist Settings, Integrations.' });
    if (status === 429) return res.status(429).json({ error: 'Lemlist is rate-limiting requests. Try again in a minute.' });
    if (error instanceof LemlistUnexpectedResponseError) return res.status(502).json({ error: 'Lemlist answered in a way we did not expect. Check the key, then try again.' });
    console.error('[Lemlist] Key validation failed:', scrubLemlistSecrets(error instanceof Error ? error.message : String(error), apiKey));
    return res.status(502).json({ error: 'Could not verify the key with Lemlist. Try again shortly.' });
  }

  // The team name is whatever the team owner typed (markup, line breaks, any length): stored as a short, plain label (at most 60 characters in all).
  const teamLabel = lemlistDisplayName(team.name, 49);

  let account;
  try {
    const config: LemlistConfig = {
      account_type: 'api_key',
      access_token: encryptPassword(apiKey, userId),
      token_expires_at: NON_EXPIRING_TOKEN_TIMESTAMP,
      team_id: team.id,
    };
    // resetSharing: a replaced key is a different credential, so it must be re-shared on purpose.
    account = await createAccount(userId, 'lemlist', { account_id: lemlistAccountId(userId), account_name: teamLabel ? `Lemlist (${teamLabel})` : 'Lemlist', config }, { resetSharing: true });
  } catch (error) {
    console.error('[Lemlist] Failed to save connected account:', scrubLemlistSecrets(error instanceof Error ? error.message : String(error), apiKey));
    return res.status(500).json({ error: 'Failed to save the Lemlist connection.' });
  }

  // Register the event webhooks (replies, bounces, unsubscribes). Best effort: the hourly poll covers a failure here, and the user can re-sync.
  let webhooks: unknown;
  try {
    const sync = await getLemlistAccountService().syncWebhooks(userId, lemlistAccountId(userId));
    webhooks = sync.ok ? sync.webhooks : { status: 'failed', error: sync.message };
  } catch (error) {
    webhooks = { status: 'failed' };
    console.warn('[Lemlist] Webhook registration failed:', scrubLemlistSecrets(error instanceof Error ? error.message : String(error), apiKey));
  }
  return res.json({ success: true, account: redactAccountSecrets(account), team: { id: team.id, name: lemlistDisplayName(team.name) }, webhooks });
});

// The caller's own connection only: its webhooks come off the Lemlist team first (best effort), then the stored key is deleted.
router.delete('/disconnect', authenticateToken, async (req: any, res) => {
  const userId = req.user.userId;
  const accountId = lemlistAccountId(userId);
  try {
    // The webhooks come off first (waited for, at most 10 seconds in all, with the key read before anything is deleted); the record is removed whatever happens there.
    await removeLemlistWebhooksBeforeDisconnect(userId, accountId);
    await deleteAccountById(userId, 'lemlist', accountId);
    return res.json({ success: true });
  } catch (error) {
    console.error('[Lemlist] Disconnect failed:', scrubLemlistSecrets(error instanceof Error ? error.message : String(error)));
    return res.status(500).json({ error: 'Failed to disconnect Lemlist.' });
  }
});

export default router;
