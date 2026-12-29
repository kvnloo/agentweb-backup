/**
 * ENG-3142 — X (Twitter) Ads OAuth 1.0a connect routes (logic in mcp/zomaXAdsConnect.ts).
 *
 *   GET /api/oauth/x-ads/start?t=<signed link from zoma_status>  → redirect to X authorize
 *   GET /api/oauth/x-ads/callback?oauth_token&oauth_verifier     → page that names the Zoma account
 *   POST /api/oauth/x-ads/select                                 → store the chosen accounts, result page
 *
 * All 404 while ZOMA_X_ADS_ENABLED is off. The callback URL must be registered on X app 33152933.
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { rateLimiter } from '../middleware/rateLimiter';
import { ShownConfirmPages } from '../mcp/zomaConnectConfirm';
import { renderStep } from './zoma';
import { zomaMessageParts, zomaPageDocument } from '../services/zomaBrandKit';
import { completeXAdsConnect, defaultZomaXAdsConnectDeps, selectXAdsAccounts, startXAdsConnect, type XConnectStep, type ZomaXAdsConnectDeps } from '../mcp/zomaXAdsConnect';

export const X_ADS_AUTH_MAX_PER_MINUTE = 20;

function send(res: Response, step: XConnectStep) {
  if (step.kind === 'redirect') return res.redirect(302, step.url);
  if (step.kind === 'pick_account') return renderStep(res, step);
  const { body, next } = zomaMessageParts(step.body);
  return res
    .status(step.status)
    .type('html')
    .send(zomaPageDocument(step.title, `${body}${next}`));
}

export function createXAdsAuthRouter(deps: () => ZomaXAdsConnectDeps = defaultZomaXAdsConnectDeps) {
  const router = Router();
  const shownPages = new ShownConfirmPages();
  router.use((req: Request, res: Response, next: NextFunction) => {
    const result = rateLimiter.check(`x-ads-auth:${req.ip ?? 'unknown'}`, X_ADS_AUTH_MAX_PER_MINUTE);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.resetInMs / 1000))));
      return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
    }
    return next();
  });

  const handle = (run: (req: Request) => Promise<XConnectStep>) => async (req: Request, res: Response) => {
    try {
      return send(res, await run(req));
    } catch (error) {
      console.error('[x-ads-auth] connect failed:', error instanceof Error ? error.message : error);
      return send(res, { kind: 'page', status: 502, title: 'X Ads connect failed', body: 'X did not complete the connection.\n\nPlease go back to your agent and ask it for a fresh connect link.' });
    }
  };

  router.get('/start', handle((req) => startXAdsConnect(req.query.t, deps())));
  router.get('/callback', handle((req) => shownPages.open(req.query, () => completeXAdsConnect(req.query as any, deps()))));
  router.post('/select', handle((req) => selectXAdsAccounts({ t: req.body?.t, account_id: req.body?.account_id }, deps())));
  return router;
}

export default createXAdsAuthRouter();
