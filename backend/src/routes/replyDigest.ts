import express from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateToken, type AuthenticatedRequest } from '../middleware/auth';
import { accountOfUser, canManage, defaultConfig, readConfig, removeRecipient, validateChange, writeConfig } from '../services/replyDigestConfig';
import { digestsSwitchedOff, digestView, realRunDeps, sendTestDigest } from '../services/replyDigestService';
import { readStopToken } from '../services/replyDigestStopLink';
import { renderConfirmPage } from '../services/subscriberSignup';

/**
 * The daily reply digest (services/replyDigestService.ts).
 *   GET  /api/reply-digest        the settings, next run and last result (members' addresses only for someone who may change them). ?tz= suggests a default zone.
 *   PUT  /api/reply-digest        change them: a solo user, or an org owner or admin, in a person's session (own or staff delegate). Agents and share-link visitors cannot.
 *   POST /api/reply-digest/test   send the caller's own digest to the caller only, now (a person's session only).
 * A share-link visitor (restricted self-call) can do none of these.
 *
 * Public (the signed link in each digest is the credential; no login):
 *   GET  /api/reply-digest/stop?token=   a page with a button: opening the link changes nothing (mail scanners and link previews open every link)
 *   POST /api/reply-digest/stop          the button (token in the form), or a mail program's one-click unsubscribe (RFC 8058: token in the URL): takes
 *                                        that one recipient off that account's list. Using it again changes nothing.
 */
const router = express.Router();

const sendStopPage = (res: express.Response, status: number, title: string, message: string, form?: { token: string }) =>
  res.status(status).set({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
    // Not the API's usual no-referrer: under it a browser labels the form post `Origin: null` (see routes/tasks.ts, the subscriber confirmation page).
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  }).type('html').send(renderConfirmPage({ title, message, ...(form ? { form: { action: '/api/reply-digest/stop', token: form.token, button: 'Stop sending me this digest' } } : {}) }));
const INVALID_LINK = ['This link is not valid', 'This link could not be read, or it has expired (links work for 60 days; each digest has a new one). To stop getting the daily reply digest, ask an owner or admin of your account to take you off the list in Settings > Preferences.'] as const;

// Generous: mail scanners and link previews open every link in a message, often from one shared gateway address.
const stopLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => sendStopPage(res, 429, 'Too many requests', 'There have been a lot of requests from your connection. Please try again in a little while.'),
});

router.get('/stop', stopLimiter, (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!readStopToken(token)) return void sendStopPage(res, 400, ...INVALID_LINK);
  sendStopPage(res, 200, 'Stop the daily reply digest?', 'You will no longer get the AgentWeb daily reply digest for this account. An owner or admin can add you back in Settings > Preferences.', { token });
});

router.post('/stop', stopLimiter, async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : typeof req.query.token === 'string' ? req.query.token : '';
  const claim = readStopToken(token);
  if (!claim) return void sendStopPage(res, 400, ...INVALID_LINK);
  try {
    const outcome = await removeRecipient(claim.scope, claim.userId, new Date().toISOString());
    if (outcome === 'conflict') return void sendStopPage(res, 503, 'Please try again', 'The digest settings were being changed at the same moment. Please use the link again.');
    if (outcome === 'removed') console.log('[replyDigest] a recipient stopped their digest', JSON.stringify({ scope: `${claim.scope.kind}:${claim.scope.id}`, userId: claim.userId }));
    sendStopPage(res, 200, 'You will no longer get this digest', 'You are off the list for the AgentWeb daily reply digest. An owner or admin of your account can add you back in Settings > Preferences.');
  } catch (error) {
    console.error('[replyDigest] stop link failed:', (error as Error)?.message);
    sendStopPage(res, 503, 'Something went wrong', 'We could not take you off the list just now. Please use the link again in a moment.');
  }
});

router.use(authenticateToken);

const perUser = (req: any) => String(req.user?.userId ?? 'anonymous');
const changeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: perUser, validate: { keyGeneratorIpFallback: false }, message: { error: 'Too many changes. Try again in a few minutes.', code: 'rate_limited' } });
const testLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 3, standardHeaders: true, legacyHeaders: false, keyGenerator: perUser, validate: { keyGeneratorIpFallback: false }, message: { error: 'You can send 3 test digests every 15 minutes. Try again shortly.', code: 'rate_limited' } });

const wrap = (fn: (req: AuthenticatedRequest, res: express.Response) => Promise<unknown>) => async (req: express.Request, res: express.Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (authReq.restrictionProfile) return void res.status(403).json({ error: 'Not available in a shared session.', code: 'restricted' });
    await fn(authReq, res);
  } catch (error) {
    console.error('[replyDigest] route error:', (error as Error)?.message);
    if (!res.headersSent) res.status(503).json({ error: 'Could not read or change the reply digest. Try again shortly.', code: 'reply_digest_unavailable' });
  }
};

/** A person acting in the app (their own session or a staff delegate), not an agent's self-call or an outside agent's key. */
const isPerson = (req: AuthenticatedRequest) => req.isSelfCall !== true && req.isOutsideAgentCall !== true;

router.get('/', wrap(async (req, res) => {
  const tz = typeof req.query.tz === 'string' ? req.query.tz.slice(0, 64) : undefined;
  res.json(await digestView(req.user.userId, await realRunDeps(), tz));
}));

router.put('/', changeLimiter, wrap(async (req, res) => {
  if (!isPerson(req)) return void res.status(403).json({ error: 'Only a person signed in to AgentWeb can change the reply digest.', code: 'person_required' });
  const userId = req.user.userId;
  for (let attempt = 0; attempt < 3; attempt++) {
    const account = await accountOfUser(userId);
    if (!canManage(account, userId)) return void res.status(403).json({ error: 'Only an owner or admin of your organization can change the reply digest.', code: 'not_allowed' });
    const stored = await readConfig(account.scope);
    const tz = typeof req.body?.timeZone === 'string' ? req.body.timeZone : 'UTC';
    const current = stored.config ?? defaultConfig(tz, userId);
    const by = req.delegateInfo?.isDelegated ? `delegate:${req.delegateInfo.adminUserId ?? ''}` : userId;
    const result = validateChange(req.body, current, { memberIds: new Set(account.members.keys()), now: new Date().toISOString(), by });
    if (!result.ok) return void res.status(400).json({ error: result.message, code: result.code });
    if (await writeConfig(account.scope, result.config, stored.exists ? stored.raw : undefined, by)) {
      console.log('[replyDigest] settings changed', JSON.stringify({ scope: `${account.scope.kind}:${account.scope.id}`, by, enabled: result.config.enabled }));
      return void res.json(await digestView(userId, await realRunDeps()));
    }
  }
  res.status(409).json({ error: 'The digest settings were changed at the same time. Reload and try again.', code: 'conflict' });
}));

router.post('/test', testLimiter, wrap(async (req, res) => {
  if (!isPerson(req)) return void res.status(403).json({ error: 'Only a person signed in to AgentWeb can send a test digest.', code: 'person_required' });
  // A staff member viewing a customer's account gets the test at their own address, never the customer's. Any other delegated session cannot send one.
  const delegate = req.delegateInfo?.isDelegated ? req.delegateInfo : undefined;
  if (delegate && !delegate.viaStaffPortal) return void res.status(403).json({ error: 'Only a person signed in to AgentWeb can send a test digest.', code: 'person_required' });
  if (await digestsSwitchedOff()) return void res.status(503).json({ error: 'The daily reply digest is paused for everyone right now. Try again later.', code: 'switched_off' });
  const outcome = await sendTestDigest(req.user.userId, await realRunDeps(), delegate ? { toEmail: delegate.adminEmail } : {});
  if (outcome.sent) return void res.json(outcome);
  const messages: Record<string, string> = {
    not_a_member: 'Could not find you in this account.',
    no_address: 'Your account has no email address to send to.',
    address_bounced: 'Email to your address bounced before, so the test was not sent. Check your address in your profile.',
    send_failed: 'The test digest could not be sent. Try again shortly.',
  };
  res.status(outcome.code === 'send_failed' ? 502 : 400).json({ error: messages[outcome.code], code: outcome.code });
}));

export default router;
