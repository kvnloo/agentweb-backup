import express from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateToken } from '../middleware/auth';
import { LEMLIST_DISABLED_MESSAGE, lemlistEnabled } from '../services/lemlistFlags';
import { getLemlistAccountService, getLemlistPushService } from '../services/lemlistRuntime';
import { scrubLemlistSecrets } from '../services/lemlistService';
import { lemlistCampaignArg, lemlistPushArgs, replySettingsChangeArg } from '../services/lemlistToolShared';

/**
 * The Lemlist integration's REST surface (the portal and the MCP tools call it). Thin: every rule lives in the services; this authenticates,
 * rate limits and translates results to HTTP. Off (404) unless LEMLIST_INTEGRATION_ENABLED=true. Starting a push also needs the kill switch
 * LEMLIST_PUSH_ENABLED=true (503 otherwise).
 *
 * Changing campaign settings and starting a push are person-only actions: a self-call from an outside agent over MCP is refused here, the
 * same as the MCP tool set never offering them.
 */
const router = express.Router();

router.use((_req, res, next) => (lemlistEnabled() ? next() : res.status(404).json({ error: LEMLIST_DISABLED_MESSAGE })));

const perUser = (req: any) => `${String(req.user?.userId ?? 'anonymous')}:${req.isSelfCall === true ? 'agent' : 'ui'}`;
const limiter = (limit: number, message: string) =>
  rateLimit({ windowMs: 15 * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: perUser, validate: { keyGeneratorIpFallback: false }, message: { error: message, code: 'rate_limited' } });
// Every read spends the customer's own Lemlist API budget, which a push also needs.
const readLimiter = limiter(60, 'Too many requests. Try again in a few minutes.');
const previewLimiter = limiter(30, 'Too many previews. Try again in a few minutes.');
const writeLimiter = limiter(10, 'Too many attempts. Try again in a few minutes.');

function send(res: express.Response, result: { ok: boolean; [k: string]: any }) {
  if (result.ok) {
    const { ok: _ok, ...body } = result;
    return res.status(200).json(body);
  }
  const { status, message, code, details } = result;
  return res.status(status ?? 500).json({ error: message, code, ...(details !== undefined ? { details } : {}) });
}

const wrap = (fn: (req: any, res: express.Response) => Promise<unknown>) => async (req: any, res: express.Response) => {
  try {
    await fn(req, res);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Argument checks throw plain Errors with a message for the caller.
    if (/must be|is required|Give |Invalid/.test(message)) return res.status(400).json({ error: message, code: 'invalid_request' });
    console.error('[Lemlist] route error:', scrubLemlistSecrets(message));
    if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Nothing was changed.', code: 'internal_error' });
  }
};

const accountIdOf = (req: any): string | undefined => (typeof req.query.accountId === 'string' && req.query.accountId ? req.query.accountId : typeof req.body?.accountId === 'string' ? req.body.accountId : undefined);
const personOnly = (req: any, res: express.Response): boolean => {
  if (req.isSelfCall === true) {
    res.status(403).json({ error: 'This changes what the customer\'s Lemlist sends, so the person who owns the account must do it.', code: 'person_only' });
    return false;
  }
  return true;
};

router.get('/campaigns', authenticateToken, readLimiter, wrap(async (req, res) => {
  send(res, await getLemlistPushService().campaigns(req.user.userId, accountIdOf(req)));
}));

router.get('/campaigns/:campaignId/sequences', authenticateToken, readLimiter, wrap(async (req, res) => {
  send(res, await getLemlistAccountService().sequences(req.user.userId, lemlistCampaignArg(req.params.campaignId), accountIdOf(req)));
}));

router.get('/campaigns/:campaignId/stats', authenticateToken, readLimiter, wrap(async (req, res) => {
  send(res, await getLemlistAccountService().stats(req.user.userId, lemlistCampaignArg(req.params.campaignId), accountIdOf(req)));
}));

router.get('/campaigns/:campaignId/settings', authenticateToken, readLimiter, wrap(async (req, res) => {
  send(res, await getLemlistAccountService().replySettings(req.user.userId, lemlistCampaignArg(req.params.campaignId), accountIdOf(req)));
}));

router.patch('/campaigns/:campaignId/settings', authenticateToken, writeLimiter, wrap(async (req, res) => {
  if (!personOnly(req, res)) return;
  const change = replySettingsChangeArg(req.body ?? {});
  send(res, await getLemlistAccountService().updateReplySettings(req.user.userId, lemlistCampaignArg(req.params.campaignId), change, accountIdOf(req)));
}));

router.get('/senders', authenticateToken, readLimiter, wrap(async (req, res) => {
  const campaignId = typeof req.query.campaignId === 'string' ? lemlistCampaignArg(req.query.campaignId) : undefined;
  send(res, await getLemlistAccountService().mailboxes(req.user.userId, { campaignId, accountId: accountIdOf(req) }));
}));

router.post('/push/preview', authenticateToken, previewLimiter, wrap(async (req, res) => {
  const result = await getLemlistPushService().preview(req.user.userId, lemlistPushArgs(req.body ?? {}));
  // The signed token is for the portal's own start call, never for an agent.
  if (result.ok && req.isSelfCall === true) {
    const { token: _token, ...preview } = result.preview;
    return res.status(200).json({ preview });
  }
  send(res, result);
}));

router.post('/push/start', authenticateToken, writeLimiter, wrap(async (req, res) => {
  if (!personOnly(req, res)) return;
  send(res, await getLemlistPushService().start(req.user.userId, { token: req.body?.token, acknowledgements: req.body?.acknowledgements }));
}));

router.post('/webhooks/sync', authenticateToken, writeLimiter, wrap(async (req, res) => {
  send(res, await getLemlistAccountService().syncWebhooks(req.user.userId, accountIdOf(req)));
}));

export default router;
