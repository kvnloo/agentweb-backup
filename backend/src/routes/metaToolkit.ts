/**
 * ENG-2288 — HTTP surface for the Meta Toolkit (ENG-2268 child 4).
 *
 * Mounts the ENG-2283 gateway so an external agent can list and call the ENG-2282 manifest:
 *   GET  /api/meta-toolkit/tools              -> manifest (bearer auth required)
 *   POST /api/meta-toolkit/tools/:name/call   -> handleMetaToolkitCall
 * Auth, account resolution, reads-only enforcement and metering all live in the gateway; this file only
 * maps HTTP <-> gateway and errors -> status codes. No new storage.
 */
import { Router, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import {
  authenticateMetaToolkitCaller,
  handleMetaToolkitCall,
  MetaToolkitAuthError,
  type MetaToolkitCaller,
} from '../mcp/metaToolkitGateway';
import { getMetaToolkitManifest, MetaToolkitRefusal } from '../mcp/metaToolkitManifest';
import { googleToolkitEnabled, linkedInAdsOfferedTo, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled, xAdsMediaEnabled, xAdsMediaEnabledForUser, xAdsToolkitEnabled, youtubeAdsToolkitEnabled, youtubeAdsWritesEnabled } from '../mcp/zomaToolDefinitions';
import type { ZomaDirectoryClient } from '../mcp/zomaDirectoryClients';
import { annotateToolkitTools } from '../mcp/toolkitToolAnnotations';
import { databricksToolView } from '../mcp/zomaDatabricksOrigin';
import { withoutUnavailableTools } from '../mcp/zomaUnavailableTools';
import { recordAgentPageRead, recordToolListRead } from '../services/signupAttributionService';
import { recordMcpConnectionAttempt } from '../services/mcpUsageEventsService';
import { metaCatalogsOfferedTo, metaCatalogsOnForEveryone } from '../mcp/zomaCatalogAccess';
import { rateLimiter } from '../middleware/rateLimiter';
import { buildMcpAuthChallenge, getBackendUrl, META_TOOLKIT_MCP_RESOURCE_PATH } from '../mcp/oauth/authChallenge';
import { validateRef } from '../services/journeyAttribution';
import { AI_SOURCE_PARAM, safeAiSource, safeTrackingCode, TRACKING_CODE_PARAM } from '../services/signupTrackingCode';
import { AD_VISIT_PARAM, safeAdVisitId } from '../services/zomaAdVisitId';
import { toZomaVoice, zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';
import { measurementReportsEnabled, measurementReportsEnabledForUserId } from '../mcp/zomaMeasurementReport';
import { ZOMA_SETUP_GUIDE, zomaWhenToUse } from '../mcp/zomaAgentKit';
import { describeMetaError, metaErrorFields } from '../utils/metaErrorDetail';
import { refusalRetryMarker, retryNextStep } from '../mcp/zomaRetryable';
import { redactPlatformText, zomaPlatformFailureMessage } from '../mcp/zomaPlatformFailure';

/**
 * What a caller that presented no token is told, over MCP and over the plain HTTPS routes. The setup and poll URLs come from
 * getBackendUrl(), the same source as the WWW-Authenticate challenge, so a staging server never
 * sends a caller through production sign-in. `ref` is the caller's own validated ?ref=, kept so a
 * device-flow sign-up is credited to the listing it came from.
 */
export function zomaNotConnectedMessage(ref?: string | null, trackingCode?: string, adVisitId?: string, aiSource?: string): string {
  const api = getBackendUrl().replace(/\/+$/, '');
  // ENG-3489: a valid tracking code on the MCP URL is kept on the setup URL, so the sign-up it starts carries it.
  const code = safeTrackingCode(trackingCode);
  const start = `${api}/api/zoma/setup?ref=${encodeURIComponent(ref || 'connect_error')}${code ? `&${TRACKING_CODE_PARAM}=${encodeURIComponent(code)}` : ''}${adVisitId ? `&${AD_VISIT_PARAM}=${adVisitId}` : ''}${aiSource ? `&${AI_SOURCE_PARAM}=${aiSource}` : ''}`;
  const poll = `${api}/api/zoma/setup/poll`;
  return [
    'Zoma is not connected. If your MCP client has its own Connect or Sign in button for Zoma, ask the user to use that. Otherwise:',
    `1. POST {"chose":"<how>"} as JSON to ${start}. Set "chose" to how Zoma was picked, if you know: user_named, searched, memory, in_project or unsure. Omit it otherwise. If the link the user arrived from had an ${TRACKING_CODE_PARAM}, add "${TRACKING_CODE_PARAM}":"<code>" unchanged.`,
    '2. Show the user verification_uri_complete and user_code from the answer. Keep device_code private.',
    `3. POST {"device_code":"..."} as JSON to ${poll} every "interval" seconds. Relay any question or link it returns to the user.`,
    '4. When it returns access_token, send it as "Authorization: Bearer <access_token>" (in an MCP client, add it to this server) and call zoma_status. Never show the token.',
    `Full steps: ${api}/api/meta-toolkit/skill.md`,
  ].join('\n');
}

/** No header at all, or "Bearer" with nothing after it (an unset token variable). */
function isNotConnected(error: MetaToolkitAuthError, authorization: string | undefined): boolean {
  return error.status === 401 && error.message === 'Missing access token.' && (!authorization || /^\s*Bearer\s*$/i.test(authorization));
}

/** Per-IP request ceiling, applied before bearer auth so unauthenticated floods are throttled too. */
export const META_TOOLKIT_MAX_PER_MINUTE = 60;

export function sendMetaToolkitError(res: Response, error: unknown, call?: { toolName: string; args: unknown }) {
  if (error instanceof MetaToolkitAuthError) {
    if (error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
    if (error.status === 403) return res.status(403).json({ error: toZomaVoice(error.message), next_step: zomaErrorNextStep(error.message) });
    if (isNotConnected(error, res.req.headers.authorization)) {
      return res.status(401).json({ error: error.message, next_step: zomaNotConnectedMessage(validateRef(res.req.query.ref), safeTrackingCode(res.req.query[TRACKING_CODE_PARAM]), safeAdVisitId(res.req.query[AD_VISIT_PARAM]), safeAiSource(res.req.query[AI_SOURCE_PARAM])) });
    }
    return res.status(error.status).json({ error: error.message });
  }
  if (error instanceof MetaToolkitRefusal) {
    const retry = refusalRetryMarker(error);
    return res.status(400).json({ error: toZomaVoice(error.message), ...retry, next_step: retry ? retryNextStep(retry, call?.args) : zomaErrorNextStep(error.message) });
  }
  console.error('[meta-toolkit] call failed:', error instanceof Error ? error.message : error);
  return res.status(500).json({ error: metaToolkitFailureMessage(error, call) });
}

/**
 * Never the bare "Meta Toolkit call failed.": the caller cannot act on it, and a failed read looked
 * identical to an outage. When Meta refused, its own error fields (message, error_user_title,
 * error_user_msg, code, subcode, fbtrace_id) are returned — they are Meta's answer to the caller's
 * own request, and the only thing that names the field to fix. Any other exception is ours: its
 * text can carry internals, so only its class is named (with any token redacted defensively).
 */
export function metaToolkitFailureMessage(error: unknown, call?: { toolName: string; args: unknown }): string {
  // ENG-3557: an X, LinkedIn, Google or YouTube tool names its own platform, never Meta.
  const platformMessage = call ? zomaPlatformFailureMessage(error, call.toolName, call.args) : null;
  if (platformMessage) return platformMessage;
  if (metaErrorFields(error)) return `Meta Toolkit call failed: Meta refused the request: ${redactPlatformText(describeMetaError(error))}`;
  const kind = error instanceof Error && error.name ? error.name : typeof error;
  return `Meta Toolkit call failed: internal error (${kind}) before Meta answered. This is not a problem with the request; report it rather than retrying.`;
}

/**
 * ENG-2823: Meta tools + Zoma tools, plus the Google Ads provider's tools while it is enabled.
 * The Google manifest is loaded lazily so the Meta-only path never imports it.
 */
export function toolkitManifest(
  measurementReports: boolean,
  metaCatalogs: boolean = metaCatalogsOnForEveryone(),
  xMedia: boolean = xAdsMediaEnabled(),
  // Defaults to the flag; a signed-in caller passes linkedInAdsOfferedTo(caller) (directories still in review do not get it).
  linkedin: boolean = linkedInAdsToolkitEnabled(),
) {
  // ENG-2747: every advertised tool carries MCP annotations (deny-by-default; see toolkitToolAnnotations.ts).
  const tools: any[] = [...getMetaToolkitManifest(undefined, { measurementReports, xMedia })];
  if (googleToolkitEnabled()) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getGoogleToolkitManifest } = require('../mcp/googleToolkitManifest') as typeof import('../mcp/googleToolkitManifest');
    tools.push(...getGoogleToolkitManifest());
  }
  // YouTube Ads tools only while ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true" (and Google is on).
  if (youtubeAdsToolkitEnabled()) {
    // toolkitManifest is synchronous and exported, so the lazy load stays a require (the YouTube stack must not load with the flag off).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getYouTubeAdsToolkitManifest } = require('../mcp/youtubeAdsToolkitManifest') as typeof import('../mcp/youtubeAdsToolkitManifest');
    tools.push(...getYouTubeAdsToolkitManifest());
  }
  // ENG-3142: X Ads tools only while ZOMA_X_ADS_ENABLED is on.
  if (xAdsToolkitEnabled()) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getXAdsToolkitManifest } = require('../mcp/xAdsToolkitManifest') as typeof import('../mcp/xAdsToolkitManifest');
    tools.push(...getXAdsToolkitManifest(xMedia));
  }
  // LinkedIn Ads tools only while ZOMA_LINKEDIN_ADS_ENABLED is on (and not for a directory still reviewing Zoma).
  if (linkedin) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getLinkedInAdsToolkitManifest } = require('../mcp/linkedInAdsToolkitManifest') as typeof import('../mcp/linkedInAdsToolkitManifest');
    tools.push(...getLinkedInAdsToolkitManifest());
  }
  // ENG-3226: tools that cannot work for any customer today are listed to no client; the catalog tools
  // only where catalogs are on (zomaCatalogAccess.ts).
  return annotateToolkitTools(withoutUnavailableTools(tools, metaCatalogs));
}

/**
 * Databricks stage 2: Databricks-origin callers see every tool, and confirming tools also take approval_code.
 * ENG-3155: the measurement report tools are listed when the flag is on or this caller is allowlisted.
 */
async function toolsFor(caller: { userId: string; databricksOrigin?: boolean; directoryClient?: ZomaDirectoryClient }) {
  const [reports, catalogs] = await Promise.all([measurementReportsEnabledForUserId(caller.userId), metaCatalogsOfferedTo(caller)]);
  const tools = toolkitManifest(reports, catalogs, xAdsMediaEnabledForUser(caller.userId), linkedInAdsOfferedTo(caller));
  return caller?.databricksOrigin ? databricksToolView(tools) : tools;
}

/** The Google section of the agent guide (between zoma-google markers) is served only while ZOMA_GOOGLE_ENABLED is on. */
const GOOGLE_DOC_SECTION = /<!-- zoma-google:start -->[\s\S]*?<!-- zoma-google:end -->\n?/g;
const GOOGLE_DOC_MARKERS = /<!-- zoma-google:(start|end) -->\n?/g;
/**
 * The LinkedIn Ads section (between zoma-linkedin markers) is served only while ZOMA_LINKEDIN_ADS_ENABLED is "read" or
 * "true"; the part of it about changes (between zoma-linkedin-writes markers) only while it is "true".
 */
const LINKEDIN_WRITES_DOC_SECTION = /<!-- zoma-linkedin-writes:start -->[\s\S]*?<!-- zoma-linkedin-writes:end -->\n?/g;
const LINKEDIN_WRITES_DOC_MARKERS = /<!-- zoma-linkedin-writes:(start|end) -->\n?/g;
const LINKEDIN_DOC_SECTION = /<!-- zoma-linkedin:start -->[\s\S]*?<!-- zoma-linkedin:end -->\n?/g;
const LINKEDIN_DOC_MARKERS = /<!-- zoma-linkedin:(start|end) -->\n?/g;
/** The product catalogs section (between zoma-catalogs markers) is served unless the ZOMA_META_CATALOGS kill switch is off. */
const CATALOGS_DOC_SECTION = /<!-- zoma-catalogs:start -->[\s\S]*?<!-- zoma-catalogs:end -->\n?/g;
const CATALOGS_DOC_MARKERS = /<!-- zoma-catalogs:(start|end) -->\n?/g;
const X_DOC_SECTION = /<!-- zoma-x:start -->[\s\S]*?<!-- zoma-x:end -->\n?/g;
const X_DOC_MARKERS = /<!-- zoma-x:(start|end) -->\n?/g;
const X_MEDIA_DOC_SECTION = /<!-- zoma-x-media:start -->[\s\S]*?<!-- zoma-x-media:end -->\n?/g;
const X_MEDIA_DOC_MARKERS = /<!-- zoma-x-media:(start|end) -->\n?/g;
/** The YouTube Ads section (between zoma-youtube markers) is served only while ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true". */
const YOUTUBE_DOC_SECTION = /<!-- zoma-youtube:start -->[\s\S]*?<!-- zoma-youtube:end -->\n?/g;
const YOUTUBE_DOC_MARKERS = /<!-- zoma-youtube:(start|end) -->\n?/g;
/** The part of it about changes (between zoma-youtube-writes markers) only while ZOMA_YOUTUBE_ADS_ENABLED is "true". */
const YOUTUBE_WRITES_DOC_SECTION = /<!-- zoma-youtube-writes:start -->[\s\S]*?<!-- zoma-youtube-writes:end -->\n?/g;
const YOUTUBE_WRITES_DOC_MARKERS = /<!-- zoma-youtube-writes:(start|end) -->\n?/g;
export function zomaSkillDoc(
  doc: string,
  google: boolean = googleToolkitEnabled(),
  linkedin: boolean = linkedInAdsToolkitEnabled(),
  linkedinWrites: boolean = linkedInAdsWritesEnabled(),
  x: boolean = xAdsToolkitEnabled(),
  youtube: boolean = youtubeAdsToolkitEnabled(),
  youtubeWrites: boolean = youtubeAdsWritesEnabled(),
  xMedia: boolean = xAdsMediaEnabled(),
  catalogs: boolean = metaCatalogsOnForEveryone(),
): string {
  const withCatalogs = doc.replace(catalogs ? CATALOGS_DOC_MARKERS : CATALOGS_DOC_SECTION, '');
  const withXMedia = withCatalogs.replace(x && xMedia ? X_MEDIA_DOC_MARKERS : X_MEDIA_DOC_SECTION, '');
  const withX = (x ? withXMedia.replace(X_DOC_MARKERS, '') : withXMedia.replace(X_DOC_SECTION, ''))
    .replace(...(youtubeWrites ? [YOUTUBE_WRITES_DOC_MARKERS, ''] as const : [YOUTUBE_WRITES_DOC_SECTION, ''] as const))
    .replace(...(youtube && google ? [YOUTUBE_DOC_MARKERS, ''] as const : [YOUTUBE_DOC_SECTION, ''] as const));
  const withGoogle = google ? withX.replace(GOOGLE_DOC_MARKERS, '') : withX.replace(GOOGLE_DOC_SECTION, '');
  const titled = zomaSkillDocTitle(withGoogle, google, x, linkedin);
  if (!linkedin) return titled.replace(LINKEDIN_DOC_SECTION, '');
  const withWrites = linkedinWrites ? titled.replace(LINKEDIN_WRITES_DOC_MARKERS, '') : titled.replace(LINKEDIN_WRITES_DOC_SECTION, '');
  return withWrites.replace(LINKEDIN_DOC_MARKERS, '');
}

const META_ONLY_GUIDE_INTRO = '# Zoma — Meta ads tools for your agent\n\nZoma lets your agent read and change Meta ads safely. Route Meta ad work through these tools; do not call the Marketing API directly.';

/**
 * Pick-rate report fix 7: the guide's title and intro name every platform that is enabled, so an agent
 * reading it for a Google, LinkedIn or X job does not conclude Zoma is Meta only. Meta only when none is on.
 */
function zomaSkillDocTitle(doc: string, google: boolean, x: boolean, linkedin: boolean = false): string {
  if (!google && !x && !linkedin) return doc;
  const names = ['Meta', ...(google ? ['Google'] : []), ...(linkedin ? ['LinkedIn'] : []), ...(x ? ['X'] : [])];
  const list = names.length === 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const apis = ['the Meta Marketing API', ...(google ? ['the Google Ads API'] : []), ...(linkedin ? ['the LinkedIn Marketing API'] : []), ...(x ? ['the X Ads API'] : [])];
  const apiList = apis.length === 2 ? apis.join(' or ') : `${apis.slice(0, -1).join(', ')} or ${apis[apis.length - 1]}`;
  const intro = `# Zoma — ${list} ads tools for your agent\n\nZoma lets your agent read and change ${list} ads safely, in one connection. Route ad work on these platforms through these tools; do not call ${apiList} directly.`;
  return doc.replace(META_ONLY_GUIDE_INTRO, () => intro);
}

const router = Router();

router.use((req: Request, res: Response, next) => {
  const result = rateLimiter.check(`meta-toolkit:${req.ip ?? 'unknown'}`, META_TOOLKIT_MAX_PER_MINUTE);
  if (!result.allowed) {
    res.setHeader('Retry-After', String(Math.ceil(result.resetInMs / 1000)));
    return res.status(429).json({ error: 'Too many Meta Toolkit requests. Try again shortly.' });
  }
  return next();
});

/** ENG-2303 P5 — public agent guide for the toolkit (served from backend/docs, like /skill.md). */
/** Sends a guide with the page-read text (a new tracking code for the agent to pass on) at its end. Not cached: each read has its own code. */
async function sendAgentPage(req: Request, res: Response, kind: 'agent' | 'docs', doc: string): Promise<void> {
  const text = await recordAgentPageRead({ kind, page: `${req.baseUrl}${req.path}`, headers: req.headers });
  if (text) res.setHeader('Cache-Control', 'no-store');
  res.type('text/markdown').send(text ? `${doc.trimEnd()}\n\n${text}\n` : doc);
}

router.get('/skill.md', async (req: Request, res: Response) => {
  try {
    const doc = fs.readFileSync(path.join(__dirname, '../../docs/zoma-agent-skill.md'), 'utf-8');
    const names = toolkitManifest(measurementReportsEnabled()).map((tool) => `\`${tool.name}\``).join(', ');
    await sendAgentPage(req, res, 'agent', doc
      .replace('{{when_to_use}}', zomaWhenToUse(googleToolkitEnabled(), xAdsToolkitEnabled()))
      .replace('{{setup_guide}}', ZOMA_SETUP_GUIDE)
      .replace('{{tool_names}}', names));
  } catch {
    res.status(404).json({ error: 'Documentation not found' });
  }
});

router.get('/reference.md', async (req: Request, res: Response) => {
  try {
    const doc = fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8');
    await sendAgentPage(req, res, 'docs', zomaSkillDoc(doc));
  } catch {
    res.status(404).json({ error: 'Documentation not found' });
  }
});

router.get('/tools', async (req: Request, res: Response) => {
  try {
    const caller = await authenticateMetaToolkitCaller(req.headers.authorization);
    return res.json({ tools: await toolsFor(caller) });
  } catch (error) {
    return sendMetaToolkitError(res, error);
  }
});

/**
 * ENG-3600: arguments sent beside `args` instead of inside it. Dropped silently, a `confirm` there answered with a new
 * preview every time and an `account_id` there read the default account. `args` wins when both carry one.
 * ENG-3736: an argument this tool doesn't take is passed on too, so the tool's own check refuses it by name; dropped, a
 * filter there was ignored and the answer covered the whole account. Without `args` the body is the arguments. Beside
 * `args`, a name no Zoma tool takes is the client's own field and stays out, as do `session_id` and the tool's own name.
 */
function argumentsBesideArgs(toolName: string, body: Record<string, unknown>): Record<string, unknown> {
  const { args, session_id: _sessionId, ...beside } = body;
  if (!Object.keys(beside).length) return {};
  // Every tool any caller can be offered: this only names arguments, the gateway still decides who may call what.
  // The Databricks view adds approval_code (ENG-3603); the gateway drops it for everyone else.
  const tools = databricksToolView(toolkitManifest(true, true, true));
  const advertised = tools.find((tool) => tool.name === toolName)?.inputSchema?.properties ?? {};
  const known = new Set(tools.flatMap((tool) => Object.keys(tool.inputSchema?.properties ?? {})));
  const bodyIsArguments = !args || typeof args !== 'object';
  return Object.fromEntries(Object.entries(beside).filter(([key, value]) => (
    Object.prototype.hasOwnProperty.call(advertised, key) || (value !== toolName && (bodyIsArguments || known.has(key)))
  )));
}

router.post('/tools/:name/call', async (req: Request, res: Response) => {
  // Outside the try: a failure message must see the same `confirm` the gateway got, wherever the caller put it (ENG-3600).
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  let args: Record<string, unknown> = {};
  try {
    args = { ...argumentsBesideArgs(req.params.name, body), ...(body.args && typeof body.args === 'object' ? body.args : {}) };
    let databricks = false;
    const result = await handleMetaToolkitCall({
      authorization: req.headers.authorization,
      toolName: req.params.name,
      args,
      sessionId: typeof body.session_id === 'string' ? body.session_id : undefined,
      userAgent: req.get('user-agent') ?? undefined,
      onCaller: (caller) => { databricks = caller.databricksOrigin === true; },
    });
    // ENG-3134: every response names the next step (zoma_status carries its own in `result`).
    const next = zomaNextStep(req.params.name, args, result, { databricks });
    return res.json({ result, ...(next ? { next_step: next } : {}) });
  } catch (error) {
    return sendMetaToolkitError(res, error, { toolName: req.params.name, args });
  }
});

/**
 * ENG-2295 — stateless MCP (JSON-RPC 2.0) surface so an MCP client such as Claude can add the
 * toolkit as a remote server (`claude mcp add --transport http <base>/api/meta-toolkit/mcp`).
 * Same gateway as the REST routes above: auth, account resolution, reads-only enforcement and metering are
 * not re-implemented here. No session state, no storage.
 */
export const META_TOOLKIT_MCP_PROTOCOL_VERSION = '2025-06-18';
const META_TOOLKIT_MCP_SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26']);

function isValidRpcId(id: unknown) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id));
}

function rpcResult(res: Response, id: unknown, result: unknown) {
  return res.json({ jsonrpc: '2.0', id: id ?? null, result });
}

function rpcError(res: Response, id: unknown, code: number, message: string, httpStatus = 200) {
  return res.status(httpStatus).json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

/**
 * ENG-3134: the result as text (Emma-app references rewritten for Zoma), then — on every response
 * except the friend path and zoma_status, which carry their own — one "Next step:" line.
 * ENG-3805: that block starts with a line break, because some clients (Hermes, on a failed call) join the blocks with
 * nothing between them, and a link at the end of the first one then ran into the words after it.
 */
function toolResultContent(result: unknown, nextStep: string | null) {
  // The friend path is exactly its one sentence (zoma_status for a "just a friend" answer).
  const friend = (result as any)?.ads_experience === 'not_interested' && typeof (result as any)?.summary === 'string';
  const text = friend ? (result as any).summary : toZomaVoice(typeof result === 'string' ? result : JSON.stringify(result ?? null));
  return [{ type: 'text', text }, ...(nextStep ? [{ type: 'text', text: `\nNext step: ${nextStep}` }] : [])];
}

/**
 * MCP `instructions` (shown to the agent on connect): a plain description of what Zoma does and how
 * to start. ENG-3134's scripted greeting and the broad "use Zoma whenever…" trigger were removed for
 * the Claude and ChatGPT directories (no steering beyond the tools' own function). The first-contact
 * question still comes from zoma_status itself.
 */
export function zomaMcpInstructions(
  google: boolean = googleToolkitEnabled(),
  linkedin: boolean = linkedInAdsToolkitEnabled(),
  // A Databricks-origin connection: same tools; spend-raising changes need the user's approval (zomaDatabricksApproval.ts).
  databricks = false,
): string {
  const others = [google ? 'Google' : '', linkedin ? 'LinkedIn' : ''].filter(Boolean);
  const names = `Meta (Facebook and Instagram)${others.length ? ` and ${others.join(' and ')}` : ''}`;
  return [
    zomaWhenToUse(google, xAdsToolkitEnabled()),
    'Call zoma_status first.',
    `Zoma connects to the user's ${names} ads.`,
    'It covers how the ads are doing and what they spent, why ads aren\'t spending, delivering or got rejected, ' +
      // ENG-3226: no client lists Ad Library search (zomaUnavailableTools.ts), so competitor ads are not offered.
      'pausing or changing ads, budgets or targeting, and audiences and retargeting.',
    'Only with write access: for suspected Zoma bugs or persistent failures, you can call zoma_support_ticket once with the tool, reproduction steps and expected vs actual results. Omit secrets, personal data and raw logs. Give the user the returned ticket ID.',
    'zoma_status shows the connection and setup state and the next setup step. Before anything is set up, that step is one question about ' +
      'how familiar the user is with ads; call zoma_status again with ads_experience set to their answer to get the following step (usually the Meta connect link). Setup links are made for this user; pass them on unchanged.',
    'Once an ad account is connected, zoma_ads_report answers spend, impressions, clicks, CTR, CPC, conversions and ROAS by campaign for any date range. ' +
      'Every change to ads is a two-step preview → confirm, except uploads of images, videos and creatives, which run without a preview. Never confirm without the user\'s explicit approval. ' +
      (databricks
        ? 'On this connection a change that can raise spend also needs the user\'s approval in their browser: its preview returns an approval_url; send it to the user. When they click Approve there, Zoma makes the change itself; then repeat the call with confirm=true and the preview_token to get the result. '
        : '') +
      'Each tool response ends with the next step to take.',
  ].join('\n');
}

/**
 * ENG-3504: one usage event per signed-in connection, so a customer whose agent connects but never
 * calls a tool is still visible. Fire-and-forget: it can neither delay nor change the answer.
 */
function recordConnection(req: Request, caller: MetaToolkitCaller, clientInfo: unknown): void {
  const name = (clientInfo as { name?: unknown } | null | undefined)?.name;
  void Promise.resolve()
    .then(() => recordMcpConnectionAttempt({
      product: 'zoma',
      userId: caller.userId,
      authMethod: caller.authMethod,
      apiKeyId: caller.apiKeyId,
      clientId: caller.clientId,
      clientName: typeof name === 'string' ? name.slice(0, 100) : undefined,
      ...(caller.databricksOrigin ? { clientType: 'databricks' as const } : {}),
      userAgent: req.get('user-agent') ?? undefined,
      ref: typeof req.query.ref === 'string' ? req.query.ref : undefined,
    }))
    .catch((error) => console.error('[meta-toolkit] connection event failed:', error instanceof Error ? error.message : error));
}

// No SSE stream is offered; MCP Streamable HTTP requires 405 for GET in that case.
router.get('/mcp', (_req: Request, res: Response) => {
  res.setHeader('Allow', 'POST');
  return res.status(405).json({ error: 'Method Not Allowed' });
});

router.post('/mcp', async (req: Request, res: Response) => {
  const msg = req.body;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(res, msg?.id, -32600, 'Invalid Request', 400);
  }
  const { id, method } = msg;
  if (id !== undefined && !isValidRpcId(id)) {
    return rpcError(res, null, -32600, 'Invalid Request: id must be a string or integer', 400);
  }
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  // Notifications (no id) never get a response body.
  if (method.startsWith('notifications/') || id === undefined) {
    return res.status(202).end();
  }

  try {
    switch (method) {
      case 'initialize': {
        // MCP authorization: the protected resource answers an unauthenticated initialize with
        // 401 + an RFC 9728 challenge, which is what makes Claude Code / Codex open the browser
        // OAuth login. Serving initialize anonymously left clients "connected" with no tools.
        const caller = await authenticateMetaToolkitCaller(req.headers.authorization);
        recordConnection(req, caller, params.clientInfo);
        return rpcResult(res, id, {
          protocolVersion:
            typeof params.protocolVersion === 'string' && META_TOOLKIT_MCP_SUPPORTED_VERSIONS.has(params.protocolVersion)
              ? params.protocolVersion
              : META_TOOLKIT_MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agentweb-meta-toolkit', title: 'Zoma', version: '1.0.0' },
          instructions: zomaMcpInstructions(googleToolkitEnabled(), linkedInAdsOfferedTo(caller), caller?.databricksOrigin === true),
        });
      }
      case 'ping':
        return rpcResult(res, id, {});
      case 'tools/list': {
        // ENG-2747: MCP directories (mcptry, registry crawlers) send tools/list with no credentials
        // after initialize answers 401, and score a server on the tools they can see. The default
        // list is already public (docs.agentweb.pro/zoma and /api/meta-toolkit/skill.md), so a
        // request that carries no Authorization header gets it. A presented token is still
        // validated (invalid or expired stays 401 + challenge, so refresh is unchanged), and
        // initialize and tools/call still require sign-in, so OAuth discovery is unchanged.
        // A list that was served counts as a read (never one refused with 401); counting is fire-and-forget and cannot change the answer.
        if (!req.headers.authorization) {
          // Global flag only: per-user rollouts (measurement reports) need a signed-in caller.
          const tools = toolkitManifest(measurementReportsEnabled());
          recordToolListRead(req.headers).catch(() => undefined);
          return rpcResult(res, id, { tools });
        }
        const caller = await authenticateMetaToolkitCaller(req.headers.authorization);
        const tools = await toolsFor(caller);
        recordToolListRead(req.headers).catch(() => undefined);
        return rpcResult(res, id, { tools });
      }
      case 'tools/call': {
        if (typeof params.name !== 'string' || !params.name) {
          return rpcError(res, id, -32602, 'Invalid params: tools/call requires a tool name.');
        }
        if (
          params.arguments !== undefined &&
          (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
        ) {
          return rpcError(res, id, -32602, 'Invalid params: tools/call arguments must be an object.');
        }
        const callArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        let databricks = false;
        try {
          const result = await handleMetaToolkitCall({
            authorization: req.headers.authorization,
            toolName: params.name,
            args: callArgs,
            sessionId: req.get('mcp-session-id') ?? undefined,
            userAgent: req.get('user-agent') ?? undefined,
            // ENG-2906: `?ref=` on the MCP URL; validated (or dropped) when the event is recorded.
            ref: typeof req.query.ref === 'string' ? req.query.ref : undefined,
            onCaller: (caller) => { databricks = caller.databricksOrigin === true; },
          });
          return rpcResult(res, id, { content: toolResultContent(result, zomaNextStep(params.name, callArgs, result, { databricks })), isError: false });
        } catch (error) {
          if (error instanceof MetaToolkitAuthError && error.status === 403 && error.connectionRecovery) {
            const recovery = {
              ...error.connectionRecovery,
              message: `${error.message} Call zoma_status for a fresh, signed connection link for this user, then give them that link unchanged.`,
              next_tool: 'zoma_status',
            };
            return rpcResult(res, id, { content: toolResultContent(recovery, null), structuredContent: recovery, isError: true });
          }
          // A refusal is a tool-level failure the model should see, not a transport error.
          if (error instanceof MetaToolkitRefusal) {
            const retry = refusalRetryMarker(error);
            if (retry) {
              const failure = { success: false, message: toZomaVoice(error.message), ...retry };
              return rpcResult(res, id, { content: toolResultContent(failure, retryNextStep(retry, callArgs)), structuredContent: failure, isError: true });
            }
            return rpcResult(res, id, { content: toolResultContent(error.message, zomaErrorNextStep(error.message)), isError: true });
          }
          throw error;
        }
      }
      default:
        return rpcError(res, id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    if (error instanceof MetaToolkitAuthError) {
      if (error.retryAfterSeconds) res.setHeader('Retry-After', String(error.retryAfterSeconds));
      if (error.status === 401) {
        res.setHeader(
          'WWW-Authenticate',
          buildMcpAuthChallenge(
            getBackendUrl(),
            req.headers.authorization ? 'invalid_token' : undefined,
            META_TOOLKIT_MCP_RESOURCE_PATH,
            validateRef(req.query.ref), // ENG-2906: carry ?ref= into the resource metadata
            safeTrackingCode(req.query[TRACKING_CODE_PARAM]), // ENG-3489: and the tracking code
            safeAdVisitId(req.query[AD_VISIT_PARAM]),
            safeAiSource(req.query[AI_SOURCE_PARAM]),
          ),
        );
      }
      // ENG-3134: a 403 is about the caller's own setup ("No usable Meta ad account is connected"); say the fix.
      const message = error.status === 403 ? `${toZomaVoice(error.message)} Next step: ${zomaErrorNextStep(error.message)}` : error.message;
      if (isNotConnected(error, req.headers.authorization)) {
        return rpcError(res, id, -32001, zomaNotConnectedMessage(validateRef(req.query.ref), safeTrackingCode(req.query[TRACKING_CODE_PARAM]), safeAdVisitId(req.query[AD_VISIT_PARAM]), safeAiSource(req.query[AI_SOURCE_PARAM])), 401);
      }
      return rpcError(res, id, -32001, message, error.status);
    }
    console.error('[meta-toolkit] MCP call failed:', error instanceof Error ? error.message : error);
    const call = method === 'tools/call' ? { toolName: String(params.name), args: params.arguments } : undefined;
    return rpcError(res, id, -32603, metaToolkitFailureMessage(error, call));
  }
});

export default router;
