/**
 * ENG-2496 — HTTP surface for Zoma device-flow onboarding. Logic lives in
 * mcp/zomaDeviceFlow.ts; this file maps HTTP <-> flow and throttles per IP.
 *
 *   POST /api/zoma/setup              (unauthenticated) start; RFC 8628 device authorization response
 *                                     optional `ref` (body or query, /^[a-z0-9_-]{1,64}$/) for attribution
 *                                     optional `chose` (user_named|searched|memory|in_project|unsure): how the assistant picked Zoma
 *                                     optional TRACKING_CODE_PARAM (body or query): signup tracking code, carried unchanged into sign-up
 *   POST /api/zoma/attribution        a measurable zomamcp.com visit (services/zomaAdEvents.ts); CORS for that site only, set in app.ts
 *   POST /api/zoma/setup/poll         {device_code[, ads_experience]} -> RFC errors, then next_step + link, then the token once
 *   POST /api/zoma/ads-experience     ENG-3128 "How familiar are you with ads?" form submit
 *   GET  /api/zoma/activate           verification page; ?user_code= -> AgentWeb sign-in + consent
 *   GET  /api/zoma/activate/callback  consent result; binds the device code, then continues the journey
 *   GET  /api/zoma/meta/callback      Meta OAuth result for a Zoma setup or an MCP user's zoma_status link (forwarded by /api/oauth/meta/callback)
 *   POST /api/zoma/meta/select        server-rendered ad-account picker submit
 *   GET  /api/zoma/google/callback    ENG-3135 Google Ads OAuth result for an MCP user's zoma_status link (forwarded by /api/oauth/google-ads/callback)
 *   POST /api/zoma/google/select      server-rendered Google Ads account picker submit
 *   GET  /api/zoma/linkedin/callback  LinkedIn Ads OAuth result for an MCP user's zoma_status link (forwarded by /api/oauth/linkedin-ads/callback); not routed (falls through like an unknown route) unless ZOMA_LINKEDIN_ADS_ENABLED is read/true
 *   POST /api/zoma/linkedin/select    server-rendered LinkedIn ad account picker submit (same gate)
 *   GET  /api/zoma/continue           resume the journey from a signed link
 *   GET  /api/zoma/done               Stripe Checkout success/cancel return -> "You're set" (?mcp=1: zoma_status card link)
 *   POST /api/zoma/token/revoke       Authorization: Bearer zoma_... -> revoked (idempotent)
 *   GET  /api/zoma/billing/checkout/:id  ENG-3131 pay link: records checkout_started, then -> Stripe Checkout
 *   GET  /api/zoma/billing/done       Stripe Checkout return for the $1 trial -> plain result page
 *   GET  /api/zoma/plan/start         "Start your plan" on zomamcp.com -> Zoma sign-in (mcp/zomaPlanStart.ts)
 *   GET  /api/zoma/plan/callback      sign-in result -> the same Stripe Checkout, or a page saying no plan is needed
 *   GET  /api/zoma/approve            Databricks change-approval link -> Zoma sign-in (mcp/zomaDatabricksApproval.ts)
 *   GET  /api/zoma/approve/callback   sign-in result -> the change to approve (the signed-in user must own it)
 *   POST /api/zoma/approve/decision   Approve -> makes the change (or the approval code); Reject -> nothing changed
 *
 * None of these read the browser's AgentWeb session: the setup's user always comes from the
 * device item (bound at approval), named by a signed state/link.
 */
import { zomaMessageParts, zomaPageDocument, type ZomaResultIcon } from '../services/zomaBrandKit';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { rateLimiter } from '../middleware/rateLimiter';
import { AI_SOURCE_PARAM, CHOICE_PARAM, safeAiSource, safeChoice, safeTrackingCode, TRACKING_CODE_PARAM } from '../services/signupTrackingCode';
import { AD_VISIT_PARAM, safeAdVisitId } from '../services/zomaAdVisitId';
import { recordAdVisit } from '../services/zomaAdEvents';
import {
  answerAdsExperience,
  beginVerification,
  completeMetaConnect,
  completeVerification,
  continueInBrowser,
  defaultZomaDeviceFlowDeps,
  finishPayment,
  pollSetup,
  resumeInBrowser,
  revokeZomaToken,
  selectMetaAccounts,
  startSetup,
  type BrowserStep,
  type ZomaDeviceFlowDeps,
  ZOMA_DEVICE_EXPIRES_SEC,
  ZOMA_ONBOARDING_WINDOW_SEC,
} from '../mcp/zomaDeviceFlow';
import { completeGoogleConnect, defaultZomaGoogleDeps, selectGoogleAccounts, type ZomaGoogleDeps } from '../mcp/zomaGoogleConnect';
import { completeLinkedInAdsConnect, defaultZomaLinkedInAdsDeps, selectLinkedInAdsAccounts, type ZomaLinkedInAdsDeps } from '../mcp/zomaLinkedInAdsConnect';
import { readSetupCookie, setupCookie, ShownConfirmPages } from '../mcp/zomaConnectConfirm';
import { logZomaSetup } from '../mcp/zomaSetupLog';
import { linkedInAdsToolkitEnabled } from '../mcp/zomaToolDefinitions';
import { openZomaCheckout, recordZomaCheckoutCanceled } from '../mcp/zomaBilling';
import {
  beginApproval,
  completeApprovalSignIn,
  defaultApprovalPageDeps,
  readCookie,
  zomaApprovalCookie,
  ZOMA_APPROVAL_REQUEST_COOKIE,
  ZOMA_APPROVAL_STATE_COOKIE,
  ZOMA_APPROVAL_STATE_TTL_SEC,
  type ApprovalPageDeps,
  type ApprovalPageResult,
} from '../mcp/zomaDatabricksApproval';
import { approveAndMakeChange, defaultApprovalExecutionDeps, type ApprovalExecutionDeps } from '../mcp/zomaApprovalExecution';
import {
  beginZomaPlanStart,
  completeZomaPlanStart,
  defaultZomaPlanStartDeps,
  readZomaPlanCookie,
  ZOMA_PLAN_STATE_TTL_SEC,
  zomaPlanCookie,
  type ZomaPlanStartDeps,
} from '../mcp/zomaPlanStart';
import { recordWeeklyReportOptOut, verifyUnsubscribeToken } from '../mcp/zomaWeeklyReport';
import { MEASUREMENT_UNSUBSCRIBE_CONTEXT, stopAllReportSchedules } from '../mcp/zomaReportSchedule';

export const ZOMA_SETUP_MAX_PER_MINUTE = 10;
export const ZOMA_POLL_MAX_PER_MINUTE = 60;
export const ZOMA_ATTRIBUTION_MAX_PER_MINUTE = 30;
export const ZOMA_ACTIVATE_MAX_PER_MINUTE = 20;

function throttle(bucket: string, maxPerMinute: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = rateLimiter.check(`zoma-${bucket}:${req.ip ?? 'unknown'}`, maxPerMinute);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.resetInMs / 1000))));
      return res.status(429).json({ error: 'Too many requests. Try again shortly.' });
    }
    return next();
  };
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

// Step text carries provider URLs the user must open; plain text is not clickable, so https URLs become links.
export function linkifyHttps(text: string): string {
  return text
    .split(/(https:\/\/[^\s<>"']+)/)
    .map((part, i) => {
      if (i % 2 === 0) return escapeHtml(part);
      const url = part.replace(/[.,;:!?)\]]+$/, '');
      return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>${escapeHtml(part.slice(url.length))}`;
    })
    .join('');
}

// Browsers enforce form-action on the redirect chain a form submit starts, and the picker's
// submit continues on to Stripe Checkout (or back to Meta), so that page allows those hops.
const PICKER_FORM_ACTION = "'self' https://checkout.stripe.com https://www.facebook.com";

function page(res: Response, status: number, title: string, body: string, formAction = "'self'", icon?: ZomaResultIcon) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}`);
  // Not no-referrer: under that policy browsers send `Origin: null` on the picker's form POST, and
  // the global CORS check rejects it with 403 Forbidden. same-origin still never leaks a referrer
  // off api.agentweb.pro (to Meta or Stripe).
  res.setHeader('Referrer-Policy', 'same-origin');
  return res
    .status(status)
    .type('html')
    .send(zomaPageDocument(title, body, icon));
}

// Meta ad account status, labelled and coloured as Emma's portal picker does (MetaAdAccountModal):
// active is good, disabled and closed are bad, everything else (including unknown codes) is a caution.
const META_ACCOUNT_STATUS_LABELS: Record<number, string> = {
  1: 'Active',
  2: 'Disabled',
  3: 'Unsettled',
  7: 'Pending Review',
  8: 'Pending Settlement',
  9: 'In Grace Period',
  100: 'Pending Closure',
  101: 'Closed',
};
const META_ACCOUNT_ACTIVE = 1;

function accountStatusHtml(status: number | undefined): string {
  if (typeof status !== 'number') return '';
  const label = META_ACCOUNT_STATUS_LABELS[status] ?? 'Unknown';
  const tone = status === META_ACCOUNT_ACTIVE ? 'good' : status === 2 || status === 101 ? 'bad' : 'other';
  return ` · <span class="status status-${tone}">${escapeHtml(label)}</span>`;
}

function codeForm(message?: string) {
  return (
    (message ? `<p>${escapeHtml(message)}</p>` : '<p>Enter the code your agent showed you to connect Zoma to your account.</p>') +
    `<form method="get" action="activate"><input class="code" name="user_code" placeholder="XXXX-XXXX" autocomplete="off" autofocus required><button type="submit">Continue</button></form>`
  );
}

export function renderStep(res: Response, step: BrowserStep, req?: Request) {
  if (step.kind === 'redirect') return res.redirect(req?.method === 'POST' ? 303 : 302, step.url);
  if (step.kind === 'ask_ads_experience') {
    // One click answers: each option is a submit button carrying the same `answer` field the radios used.
    const options = step.options
      .map((o) => `<button type="submit" class="choice" name="answer" value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</button>`)
      .join('');
    return page(
      res,
      200,
      step.question,
      (step.message ? `<p><strong>${escapeHtml(step.message)}</strong></p>` : '<p>So Zoma can set you up the right way.</p>') +
        `<form method="post" action="${escapeHtml(step.action)}"><input type="hidden" name="t" value="${escapeHtml(step.token)}">${options}</form>`,
      // A "runs_ads" answer continues on to Meta (or Stripe) from this submit.
      PICKER_FORM_ACTION,
    );
  }
  if (step.kind === 'pick_account') {
    // Pre-check the first active account so a disabled or closed one is never picked by default;
    // with none active, the first account as before. Every account stays selectable.
    const chosenBySource = step.accounts.some((a) => a.checked);
    const preChecked = Math.max(0, step.accounts.findIndex((a) => a.account_status === META_ACCOUNT_ACTIVE));
    const options = step.accounts
      .map(
        (a, i) =>
          `<label><input type="checkbox" name="account_id" value="${escapeHtml(a.account_id)}"${(chosenBySource ? a.checked : i === preChecked) ? ' checked' : ''}> ` +
          `<span>${escapeHtml(a.name || a.account_id)} <small>(${escapeHtml(a.account_id)}${a.currency ? `, ${escapeHtml(a.currency)}` : ''})${accountStatusHtml(a.account_status)}</small></span></label>`,
      )
      .join('');
    const lead = step.message ?? (step.confirm ? '' : 'Pick the Meta ad account(s) Zoma should manage.');
    // A page that connects into a named Zoma account shows the name on its own, then the warning, then the list.
    const confirm = step.confirm
      ? `<p>To this Zoma account</p><p class="account">${escapeHtml(step.confirm.zomaAccount)}</p>` +
        `<p class="warn">${escapeHtml(step.confirm.warning)}</p><p class="group">Ad accounts to connect</p>`
      : '';
    return page(
      res,
      200,
      step.title ?? 'Choose your ad account',
      (lead ? `<p${step.alert ? ' class="alert"' : ''}>${escapeHtml(lead)}</p>` : '') +
        confirm +
        `<form method="post" action="${escapeHtml(step.action)}"><input type="hidden" name="t" value="${escapeHtml(step.token)}">${options}` +
        `<p><button type="submit">${escapeHtml(step.submitLabel ?? 'Continue')}</button></p></form>` +
        (step.note ? `<p class="fine">${escapeHtml(step.note)}</p>` : ''),
      PICKER_FORM_ACTION,
    );
  }
  const { body, next } = zomaMessageParts(step.message);
  const retry = step.retryUrl ? `<p><a class="button" href="${escapeHtml(step.retryUrl)}">${escapeHtml(step.retryLabel ?? 'Try again')}</a></p>` : '';
  const steps = step.steps?.length ? `<ol>${step.steps.map((s) => `<li>${linkifyHttps(s)}</li>`).join('')}</ol>` : '';
  return page(res, step.status, step.title, `${body}${steps}${retry}${next}`);
}

function failPage(res: Response, step: string, error: unknown) {
  logZomaSetup({ step, outcome: 'error', reason: error });
  return page(res, 500, 'Zoma setup', '<p>Something went wrong. Try again in a moment, or ask your agent to start Zoma setup again.</p>');
}

export function createZomaRouter(
  deps: ZomaDeviceFlowDeps = defaultZomaDeviceFlowDeps,
  googleDeps: ZomaGoogleDeps = defaultZomaGoogleDeps,
  billingDeps?: Parameters<typeof openZomaCheckout>[1],
  linkedInDeps: ZomaLinkedInAdsDeps = defaultZomaLinkedInAdsDeps,
  planDeps: ZomaPlanStartDeps = defaultZomaPlanStartDeps,
  approvalDeps: ApprovalPageDeps = defaultApprovalPageDeps,
  approvalExecutionDeps: ApprovalExecutionDeps = { ...defaultApprovalExecutionDeps, now: approvalDeps.now, secret: approvalDeps.secret },
): Router {
  const router = Router();
  const shownPages = new ShownConfirmPages();
  const signedInSetup = (req: Request) => readSetupCookie(req.headers.cookie, 'zoma_setup_browser', deps.backendUrl());

  router.post('/setup', throttle('setup', ZOMA_SETUP_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      // ENG-2906: optional attribution ref (body or ?ref=); invalid values are dropped, never rejected.
      // The tracking code (signupTrackingCode.ts) is shape-checked and dropped when malformed; it never rejects setup.
      return res.json(await startSetup(deps, {
        ref: req.body?.ref ?? req.query.ref,
        // The agent pages ask for the answer under CHOICE_PARAM, the setup steps under `chose`; an unusable one never hides a usable one.
        chose: [req.body?.chose, req.body?.[CHOICE_PARAM], req.query.chose, req.query[CHOICE_PARAM]].map(safeChoice).find(Boolean),
        // ENG-3489: a blank or malformed body code must not hide the one the MCP link put on this URL.
        trackingCode: safeTrackingCode(req.body?.[TRACKING_CODE_PARAM]) ?? req.query[TRACKING_CODE_PARAM],
        adVisitId: safeAdVisitId(req.body?.[AD_VISIT_PARAM]) ?? req.query[AD_VISIT_PARAM],
        aiSource: safeAiSource(req.body?.[AI_SOURCE_PARAM]) ?? req.query[AI_SOURCE_PARAM],
      }));
    } catch (error) {
      logZomaSetup({ step: 'setup_started', outcome: 'error', reason: error });
      return res.status(500).json({ error: 'server_error', error_description: 'Could not start Zoma setup.' });
    }
  });

  router.post('/attribution', throttle('attribution', ZOMA_ATTRIBUTION_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return res.status(await recordAdVisit(req.body, { ip: req.ip, userAgent: req.get('user-agent'), gpc: req.get('sec-gpc') === '1' })).end();
    } catch (error) {
      console.warn('[zoma-ad-events] visit not recorded:', error instanceof Error ? error.name : 'UnknownError');
      return res.status(503).end();
    }
  });

  router.post('/setup/poll', throttle('poll', ZOMA_POLL_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const result = await pollSetup(req.body?.device_code, deps, { adsExperience: req.body?.ads_experience });
      return res.status(result.status).json(result.body);
    } catch (error) {
      logZomaSetup({ step: 'poll', outcome: 'error', reason: error });
      return res.status(500).json({ error: 'server_error', error_description: 'Could not check Zoma setup right now; poll again.' });
    }
  });

  router.get('/activate', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    if (req.query.user_code === undefined) return page(res, 200, 'Set up Zoma', codeForm());
    try {
      const start = await beginVerification(req.query.user_code, deps);
      if (!start.ok) return page(res, 400, 'Set up Zoma', codeForm(start.message));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Set-Cookie', setupCookie('zoma_setup_start', start.state, ZOMA_DEVICE_EXPIRES_SEC, deps.backendUrl()));
      return res.redirect(302, start.redirect);
    } catch (error) {
      return failPage(res, 'activate_visited', error);
    }
  });

  router.get('/activate/callback', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const result = await completeVerification({ code: req.query.code, state: req.query.state, error: req.query.error }, deps);
      if (!result.ok) return page(res, 400, 'Zoma setup', `<p>${escapeHtml(result.message)}</p>`);
      // ENG-3808: only the browser that began this very sign-in is marked as signed in to the setup.
      if (readSetupCookie(req.headers.cookie, 'zoma_setup_start', deps.backendUrl()) === req.query.state) {
        res.setHeader('Set-Cookie', [
          setupCookie('zoma_setup_start', '', 0, deps.backendUrl()),
          setupCookie('zoma_setup_browser', result.deviceId, ZOMA_ONBOARDING_WINDOW_SEC, deps.backendUrl()),
        ]);
      }
      // Approved: go straight on to the next unfinished step (Meta, then payment) in this browser.
      return renderStep(res, await continueInBrowser(result.deviceId, deps));
    } catch (error) {
      return failPage(res, 'approval', error);
    }
  });

  router.get('/meta/callback', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const q = req.query;
      const params = { code: q.code, state: q.state, error: q.error, error_reason: q.error_reason, signedInSetup: signedInSetup(req) };
      return renderStep(res, await shownPages.open(['meta', params], () => completeMetaConnect(params, deps)));
    } catch (error) {
      return failPage(res, 'meta_callback', error);
    }
  });

  router.post('/meta/select', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return renderStep(res, await selectMetaAccounts({ t: req.body?.t, account_id: req.body?.account_id, signedInSetup: signedInSetup(req) }, deps), req);
    } catch (error) {
      return failPage(res, 'meta_connect', error);
    }
  });

  router.get('/google/callback', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const q = req.query;
      const params = { code: q.code, state: q.state, error: q.error };
      return renderStep(res, await shownPages.open(['google', params], () => completeGoogleConnect(params, googleDeps)));
    } catch (error) {
      return failPage(res, 'google_callback', error);
    }
  });

  router.post('/google/select', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return renderStep(res, await selectGoogleAccounts({ t: req.body?.t, account_id: req.body?.account_id }, googleDeps), req);
    } catch (error) {
      return failPage(res, 'google_connect', error);
    }
  });

  // LinkedIn off (ZOMA_LINKEDIN_ADS_ENABLED not read/true): these routes do not exist. Fall through BEFORE the
  // shared throttle so an off deployment answers like any unknown route and a probe uses none of its bucket.
  const linkedInOffered = (_req: Request, _res: Response, next: NextFunction) =>
    ((linkedInDeps.enabled ?? linkedInAdsToolkitEnabled)() ? next() : next('route'));

  router.get('/linkedin/callback', linkedInOffered, throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const q = req.query;
      return renderStep(res, await completeLinkedInAdsConnect({ code: q.code, state: q.state, error: q.error }, linkedInDeps));
    } catch (error) {
      return failPage(res, 'linkedin_callback', error);
    }
  });

  router.post('/linkedin/select', linkedInOffered, throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return renderStep(res, await selectLinkedInAdsAccounts({ t: req.body?.t, account_id: req.body?.account_id }, linkedInDeps), req);
    } catch (error) {
      return failPage(res, 'linkedin_connect', error);
    }
  });

  router.post('/ads-experience', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return renderStep(res, await answerAdsExperience({ t: req.body?.t, answer: req.body?.answer }, deps), req);
    } catch (error) {
      return failPage(res, 'ads_experience', error);
    }
  });

  router.get('/continue', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return renderStep(res, await resumeInBrowser(req.query.t, deps));
    } catch (error) {
      return failPage(res, 'continue', error);
    }
  });

  router.get('/done', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const q = req.query;
      return renderStep(res, await finishPayment({ t: q.t, session_id: q.session_id, canceled: q.canceled, mcp: q.mcp }, deps));
    } catch (error) {
      return failPage(res, 'checkout_completed', error);
    }
  });

  router.get('/billing/checkout/:id', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const opened = await openZomaCheckout(String(req.params.id ?? ''), billingDeps);
      if (opened.kind === 'redirect') return res.redirect(302, opened.url);
      if (opened.kind === 'gone') {
        return page(res, 410, 'Zoma plan', '<p>This payment link has expired or was already used. Ask your agent for a new one.</p>');
      }
      return page(res, 404, 'Zoma plan', '<p>This payment link is not valid. Ask your agent for a new one.</p>');
    } catch (error) {
      return failPage(res, 'billing_checkout', error);
    }
  });

  router.get('/billing/done', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    if (req.query.result === 'paid') {
      return page(res, 200, "You're on the Zoma plan", '<p>Thank you. Your trial has started: $1 was charged today. After 7 days your card is charged $50/month automatically unless you cancel before then.</p><p class="next">You can now go back to your agent and ask it to try the launch again.</p>');
    }
    // Funnel only (ENG-3131 R5): a failed write must never change what the user sees.
    await recordZomaCheckoutCanceled(req.query, billingDeps).catch((e) => console.error('[zoma-billing] cancel record failed:', e));
    return page(res, 200, 'Zoma plan', '<p>Checkout was canceled and nothing was charged. Reads and drafts still work. Ask your agent for the link again whenever you want to go live.</p>');
  });

  // Start a plan from the website (ChatGPT callers get no checkout link in the chat).
  router.get('/plan/start', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const { redirect, state } = await beginZomaPlanStart(planDeps, { trackingCode: req.query[TRACKING_CODE_PARAM], aiSource: req.query[AI_SOURCE_PARAM] });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Set-Cookie', zomaPlanCookie(state, ZOMA_PLAN_STATE_TTL_SEC, planDeps));
      return res.redirect(302, redirect);
    } catch (error) {
      return failPage(res, 'plan_start', error);
    }
  });

  router.get('/plan/callback', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const q = req.query;
      const result = await completeZomaPlanStart(
        { code: q.code, state: q.state, error: q.error, cookieState: readZomaPlanCookie(req.headers.cookie) },
        planDeps,
      );
      // One use per sign-in: the state cookie is cleared whatever the outcome.
      res.setHeader('Set-Cookie', zomaPlanCookie('', 0, planDeps));
      if (result.kind === 'redirect') {
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, result.url);
      }
      return page(res, result.status, result.title, `<p>${linkifyHttps(result.text)}</p>`);
    } catch (error) {
      return failPage(res, 'plan_callback', error);
    }
  });

  // Databricks stage 2: a change that can raise spend, previewed from Databricks, is approved here by the signed-in
  // user (zomaDatabricksApproval.ts). GET checks the link and starts the Zoma sign-in; the callback shows the change;
  // the POST makes the change on Approve (zomaApprovalExecution.ts), or shows the approval code when the preview was not kept.
  const approvalPage = (res: Response, result: ApprovalPageResult) => {
    const title = 'Approve a change to your ads';
    if (result.kind === 'page') return page(res, result.status, result.title, `<p>${escapeHtml(result.text)}</p>`);
    if (result.kind === 'review') {
      const change = result.review
        ? `<section class="change"><h2>${escapeHtml(result.review.title)}</h2>` +
          (result.review.rows.length
            ? `<dl>${result.review.rows.map((r) => `<dt>${escapeHtml(r.label)}</dt><dd>${escapeHtml(r.value)}</dd>`).join('')}</dl>`
            : '') +
          '</section>' +
          result.review.notes.map((n) => `<p class="warn">${escapeHtml(n)}</p>`).join('')
        : `<section class="change"><p class="text">${escapeHtml(result.preview)}</p></section>`;
      return page(res, 200, title,
        '<p>Your assistant on Databricks wants to make this change. It can raise what you spend, so it needs your OK first.</p>' +
        change +
        `<form method="post" action="/api/zoma/approve/decision"><input type="hidden" name="d" value="${escapeHtml(result.sealed)}">` +
        `<input type="hidden" name="s" value="${escapeHtml(result.session)}">` +
        `<button type="submit" name="decision" value="approve">${result.executes ? 'Approve and make this change' : 'Approve'}</button>` +
        '<button type="submit" class="choice center" name="decision" value="reject">Reject</button></form>' +
        (result.executes
          ? '<p class="fine">Approving makes this change right away. Nothing changes if you reject it or close this page.</p>'
          : '<p class="fine">Nothing changes until your assistant uses the code you get after approving.</p>'));
    }
    if (result.kind === 'approved') {
      return page(res, 200, 'Change approved',
        '<p>Approved. Give your assistant this code:</p>' +
        `<p style="font-size:1.6em;font-weight:600;letter-spacing:.08em">${escapeHtml(result.code)}</p>` +
        '<p>Nothing has changed yet: your assistant makes the change after you give it the code. The code works once, for this change only, and expires 15 minutes after the preview.</p>');
    }
    if (result.kind === 'made') {
      const change = result.review
        ? `<section class="change"><h2>${escapeHtml(result.review.title)}</h2>` +
          (result.review.rows.length ? `<dl>${result.review.rows.map((r) => `<dt>${escapeHtml(r.label)}</dt><dd>${escapeHtml(r.value)}</dd>`).join('')}</dl>` : '') +
          '</section>'
        : `<section class="change"><p class="text">${escapeHtml(result.preview)}</p></section>`;
      return page(res, 200, result.unconfirmed ? 'Change not confirmed' : result.success ? 'Change made' : 'Change not made',
        `<p>${escapeHtml(result.message)}</p>` + change +
        '<p class="fine">You can close this page. Your assistant gets this result when it checks back.</p>',
        undefined, result.unconfirmed ? 'other' : result.success ? 'good' : 'bad');
    }
    if (result.kind === 'rejected') {
      return page(res, 200, 'Change rejected', '<p>Rejected. Nothing was changed. You can close this page and tell your assistant you said no.</p>');
    }
    return page(res, 500, title, '<p>Something went wrong, so nothing was changed. Open the approval link again.</p>');
  };

  router.get('/approve', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const result = await beginApproval(req.query.d, approvalDeps);
      if (result.kind !== 'redirect') return approvalPage(res, result);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Set-Cookie', [
        zomaApprovalCookie(ZOMA_APPROVAL_STATE_COOKIE, result.state, ZOMA_APPROVAL_STATE_TTL_SEC, approvalDeps),
        zomaApprovalCookie(ZOMA_APPROVAL_REQUEST_COOKIE, result.sealed, ZOMA_APPROVAL_STATE_TTL_SEC, approvalDeps),
      ]);
      return res.redirect(302, result.url);
    } catch (error) {
      return failPage(res, 'change_approval_start', error);
    }
  });

  router.get('/approve/callback', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      const q = req.query;
      const result = await completeApprovalSignIn(
        {
          code: q.code,
          state: q.state,
          error: q.error,
          cookieState: readCookie(req.headers.cookie, ZOMA_APPROVAL_STATE_COOKIE),
          cookieRequest: readCookie(req.headers.cookie, ZOMA_APPROVAL_REQUEST_COOKIE),
        },
        approvalDeps,
      );
      // One use per sign-in: both cookies are cleared whatever the outcome; the review form carries the request.
      res.setHeader('Set-Cookie', [
        zomaApprovalCookie(ZOMA_APPROVAL_STATE_COOKIE, '', 0, approvalDeps),
        zomaApprovalCookie(ZOMA_APPROVAL_REQUEST_COOKIE, '', 0, approvalDeps),
      ]);
      return approvalPage(res, result);
    } catch (error) {
      return failPage(res, 'change_approval_callback', error);
    }
  });

  router.post('/approve/decision', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    try {
      return approvalPage(res, await approveAndMakeChange({ d: req.body?.d, s: req.body?.s, decision: req.body?.decision }, approvalExecutionDeps));
    } catch (error) {
      return failPage(res, 'change_approval_decision', error);
    }
  });

  // ENG-3133: opt out of the weekly Zoma email. GET only shows a confirm button (a mail scanner that
  // opens the link must not unsubscribe anyone); POST records the opt-out, which is idempotent.
  router.get('/weekly-report/unsubscribe', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), (req: Request, res: Response) => {
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    if (!verifyUnsubscribeToken(token)) {
      return page(res, 400, 'Weekly Zoma email', '<p>This unsubscribe link is not valid. Write to support@agentweb.pro and we will stop the weekly email for you.</p>');
    }
    return page(
      res,
      200,
      'Weekly Zoma email',
      `<p>Stop the weekly Zoma ad report email?</p><form method="post" action="/api/zoma/weekly-report/unsubscribe"><input type="hidden" name="t" value="${escapeHtml(token)}"><button type="submit">Unsubscribe</button></form>`,
    );
  });

  router.post('/weekly-report/unsubscribe', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    const userId = verifyUnsubscribeToken(req.body?.t ?? req.query?.t);
    if (!userId) {
      return page(res, 400, 'Weekly Zoma email', '<p>This unsubscribe link is not valid. Write to support@agentweb.pro and we will stop the weekly email for you.</p>');
    }
    try {
      await recordWeeklyReportOptOut(userId);
      return page(res, 200, 'Unsubscribed', '<p>You will not get the weekly Zoma ad report any more. Zoma itself keeps working as before.</p>');
    } catch (error) {
      logZomaSetup({ step: 'weekly_report_opt_out', outcome: 'error', reason: error });
      return page(res, 500, 'Weekly Zoma email', '<p>We could not record that just now. Open the link again in a moment, or write to support@agentweb.pro and we will stop the weekly email for you.</p>');
    }
  });

  // ENG-3155: the measurement-report email's signed opt-out. GET only shows a button (mail scanners
  // that open links change nothing); POST stops every measurement-report schedule of the user.
  router.get('/measurement-report/unsubscribe', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), (req: Request, res: Response) => {
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    if (!verifyUnsubscribeToken(token, undefined, MEASUREMENT_UNSUBSCRIBE_CONTEXT)) {
      return page(res, 400, 'Zoma measurement report', '<p>This unsubscribe link is not valid. Write to support@agentweb.pro and we will stop the measurement report for you.</p>');
    }
    return page(
      res,
      200,
      'Zoma measurement report',
      `<p>Stop the Zoma measurement report emails?</p><form method="post" action="/api/zoma/measurement-report/unsubscribe"><input type="hidden" name="t" value="${escapeHtml(token)}"><button type="submit">Unsubscribe</button></form>`,
    );
  });

  router.post('/measurement-report/unsubscribe', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    const userId = verifyUnsubscribeToken(req.body?.t ?? req.query?.t, undefined, MEASUREMENT_UNSUBSCRIBE_CONTEXT);
    if (!userId) {
      return page(res, 400, 'Zoma measurement report', '<p>This unsubscribe link is not valid. Write to support@agentweb.pro and we will stop the measurement report for you.</p>');
    }
    try {
      await stopAllReportSchedules(userId);
      return page(res, 200, 'Unsubscribed', '<p>You will not get the Zoma measurement report any more. Your agent can turn it back on with zoma_report_schedule.</p>');
    } catch (error) {
      logZomaSetup({ step: 'measurement_report_opt_out', outcome: 'error', reason: error });
      return page(res, 500, 'Zoma measurement report', '<p>We could not record that just now. Open the link again in a moment, or write to support@agentweb.pro and we will stop it for you.</p>');
    }
  });

  router.post('/token/revoke', throttle('activate', ZOMA_ACTIVATE_MAX_PER_MINUTE), async (req: Request, res: Response) => {
    const match = (req.headers.authorization ?? '').match(/^Bearer\s+(\S+)\s*$/i);
    if (!match) return res.status(401).json({ error: 'Send the Zoma token as Authorization: Bearer <token>.' });
    try {
      await revokeZomaToken(match[1], deps);
      // RFC 7009 §2.2: unknown tokens are not an error, so the response never confirms existence.
      return res.json({ revoked: true });
    } catch (error) {
      logZomaSetup({ step: 'token_revoked', outcome: 'error', reason: error });
      return res.status(500).json({ error: 'Could not revoke the token right now.' });
    }
  });

  return router;
}

export default createZomaRouter();
