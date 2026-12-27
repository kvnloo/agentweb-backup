/**
 * Landing-page Workflow Tools — tranche 2 of the job-shaped MCP surface
 * (ENG-1004, child of ENG-463; tranche 1 was ENG-982 in workflowTools.ts).
 *
 * The heaviest orchestration in the whole set: ~11 granular landing-page
 * tools collapse into 2. Same design rules as tranche 1:
 *   - `emma_` prefix, verb + object, named for the OUTCOME. No `manage_*`,
 *     no `action:` enum.
 *   - descriptions say when NOT to use the tool.
 *   - every call goes through the JWT-authed REST layer via `mcpFetch`,
 *     exactly as apiTools.ts does. No direct service calls, so the IDOR
 *     boundary and ENG-973's quota gate both still apply.
 *   - `requiresUserAccount: true` on both — these generate/deploy/publish
 *     billable, customer-visible pages.
 *   - generation cost: `generate_landing_page` is the single most expensive
 *     tool on the surface (v0 generation + Vercel deploy). The usage check
 *     (`requireUsageAdmission`) is on the generate route, so an over-limit
 *     caller is refused before we pay v0 — this layer adds no bypass.
 *
 * Additive only: this file registers new tools and removes nothing. Unlisting
 * the granular catalogue behind tool search is ENG-983.
 */

import { mcpToolRegistry } from './registry';
import { mcpFetch } from './httpClient';
import { ctx, jsonResult, pageBuildCtx } from './toolHelpers';
import { publishWithdrawnMidFlight } from '../../utils/scheduledPublishConsentGuard';

/** The reusable staging branch preview deployments build from. */
const PREVIEW_BRANCH = 'draft/agentweb-preview';

// ─── 1. Generate + deploy a live landing page ───────────────────────────────

const CHECK_LATER =
  'Check it later with get_deployment_status and that page_id (if your client does not list that tool, find it with ' +
  'emma_search_tools), and do not create the page again.';

mcpToolRegistry.register({
  name: 'emma_create_landing_page',
  requiresUserAccount: true,
  definition: {
    name: 'emma_create_landing_page',
    description:
      'Generate and deploy a live landing page from a description, using this account\'s brand guidelines. Returns the live URL. ' +
      'One call generates the page and normally waits until it is deployed. ' +
      `If the page is still being built, the answer has status "building" and the page_id instead of a URL. ${CHECK_LATER} ` +
      'Do NOT use this to tweak an existing page — write the change with update_landing_page_files, then preview and publish it with emma_edit_landing_page. ' +
      'A failed deploy is reported as failed with the reason, not as a URL.',
    inputSchema: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'What the page should say and show — offer, sections, tone. Brand colors/fonts come from the account automatically.',
        },
        name: { type: 'string', description: 'Page name, used for the site title.' },
        lead_list_id: {
          type: 'string',
          description: 'Optional lead-list id for the contact form. Omit to use the default list.',
        },
      },
      required: ['description', 'name'],
    },
  },
  execute: async (args: any, context: any) => {
    const generated: any = await mcpFetch({
      method: 'POST',
      path: '/api/landing-pages/v0/generate',
      context: pageBuildCtx(context),
      body: {
        prompt: args?.description,
        name: args?.name,
        ...(args?.lead_list_id ? { lead_list_id: args.lead_list_id } : {}),
      },
    });
    const pageId = generated?.id;
    if (!pageId) {
      return { ...jsonResult({ status: 'failed', url: null, error: 'Generation did not return a page id.' }), isError: true };
    }
    // The job is generate → confirm deployment succeeded → return a URL the
    // caller can actually open. The status check happens inside this call so
    // the agent never has to chase an intermediate id with a second tool.
    const status: any = await mcpFetch({
      method: 'GET',
      path: `/api/landing-pages/v0/generated/${encodeURIComponent(pageId)}/deployment-status`,
      context: ctx(context),
    });
    if (status?.status === 'deployed' && status?.deployedUrl) {
      return jsonResult({ status: 'deployed', url: status.deployedUrl, page_id: pageId, launch_readiness: status?.launchReadiness ?? null });
    }
    // ENG-3881: a call that reuses a page another call is already building returns before that build ends. In `generating` the page
    // has not been pushed yet, so a build error there is of an older build of the site, not of this page.
    if (status?.status === 'generating' || (status?.status === 'deploying' && status?.buildStatus !== 'error')) {
      return jsonResult({ status: 'building', url: null, page_id: pageId, message: `The page is still being built. ${CHECK_LATER}` });
    }
    // ENG-3884: launch readiness says what is missing before launch (tracking, for example), not why a page failed.
    const reason =
      [generated.errorMessage, status?.buildError].find(text => typeof text === 'string' && text.trim() !== '') ??
      `deployment status: ${status?.status || 'unknown'}`;
    return { ...jsonResult({ status: 'failed', url: null, page_id: pageId, error: reason }), isError: true };
  },
});

// ─── 2. A page's staged draft: preview it, publish it, or undo a publish ────

/** How a change gets written: emma_edit_landing_page never writes one. */
// List and read default to the live branch, and the update writes whole files: without the branch, an agent
// would overwrite what is already staged with the live copy plus its own change.
const HOW_TO_EDIT =
  `Write the change with list_landing_page_files and read_landing_page_file (pass branch "${PREVIEW_BRANCH}" to both, ` +
  'so you start from what is already staged), then update_landing_page_files, then call emma_edit_landing_page with the ' +
  'page_id and the commit_sha it returned to preview it. If your client does not list those tools, find them ' +
  '(and list_landing_pages for the page_id) with emma_search_tools.';

mcpToolRegistry.register({
  name: 'emma_edit_landing_page',
  requiresUserAccount: true,
  definition: {
    name: 'emma_edit_landing_page',
    description:
      'Preview a landing page\'s staged changes, publish them, or undo the last publish. It does not write edits and takes no instructions. ' +
      `${HOW_TO_EDIT} ` +
      'Nothing goes live unless publish is explicitly true, and publishing puts live everything staged on the branch. ' +
      'build_status "building" means call again shortly; "not_found" usually means nothing is staged. ' +
      'Do NOT use this to create a new page — use emma_create_landing_page for that. ' +
      'Pass revert_last_publish true (and nothing else) to undo the most recent publish. ' +
      'An outside agent needs an API key with the content:publish scope to publish or to undo a publish.',
    inputSchema: {
      type: 'object',
      properties: {
        page_id: { type: 'string', description: 'The landing page id.' },
        branch: {
          type: 'string',
          description: 'Draft branch to preview or publish. Defaults to the shared preview branch.',
        },
        commit_sha: {
          type: 'string',
          description: 'The commit_sha returned by update_landing_page_files, so the preview is of that change and not an older build.',
        },
        publish: {
          type: 'boolean',
          description: 'Publish to production after preview. Defaults to false — preview only.',
        },
        revert_last_publish: {
          type: 'boolean',
          description: 'Undo the most recent publish. Ignores the other options.',
        },
      },
      required: ['page_id'],
    },
  },
  execute: async (args: any, context: any) => {
    const pageId = args?.page_id;
    const encodedPageId = encodeURIComponent(pageId);
    // Passing the text to the page generator's revise route is not a fix: that route does not write to the
    // draft branch, so a publish afterwards would put live whatever else the draft held, without the change.
    // Checked before the revert too: a call carrying both says two things, and one of them changes the live page.
    if (String(args?.instructions ?? '').trim() !== '') {
      return { ...jsonResult({
        status: 'failed',
        published: false,
        page_id: pageId ?? null,
        error: `This tool cannot write edits, so nothing was changed or published. To undo a publish, send revert_last_publish without instructions. ${HOW_TO_EDIT}`,
      }), isError: true };
    }
    if (args?.revert_last_publish === true) {
      const withdrawn = await publishWithdrawnMidFlight(context);
      if (withdrawn) return { ...jsonResult({ reverted: false, page_id: pageId, error: withdrawn.error }), isError: true };
      const reverted: any = await mcpFetch({
        method: 'POST',
        path: `/api/landing-pages/v0/generated/${encodedPageId}/revert-publish`,
        context: ctx(context),
      });
      return jsonResult({ reverted: true, page_id: pageId, message: reverted?.message ?? null });
    }
    const branch = args?.branch ?? PREVIEW_BRANCH;
    const preview: any = await mcpFetch({
      method: 'GET',
      path: `/api/landing-pages/v0/generated/${encodedPageId}/preview-url?branch=${encodeURIComponent(branch)}` +
        (args?.commit_sha ? `&commitSha=${encodeURIComponent(args.commit_sha)}` : ''),
      context: ctx(context),
    });
    const previewUrl = preview?.previewUrl ?? preview?.preview_url ?? null;
    if (args?.publish === true) {
      const withdrawn = await publishWithdrawnMidFlight(context);
      if (withdrawn) return { ...jsonResult({ published: false, page_id: pageId, preview_url: previewUrl, error: withdrawn.error }), isError: true };
      const published: any = await mcpFetch({
        method: 'POST',
        path: `/api/landing-pages/v0/generated/${encodedPageId}/publish`,
        context: ctx(context),
        body: { branch },
      });
      return jsonResult({
        published: true,
        page_id: pageId,
        preview_url: previewUrl,
        build_status: preview?.buildStatus ?? null,
        url: published?.deployed_url ?? published?.deployedUrl ?? null,
      });
    }
    return jsonResult({
      published: false,
      page_id: pageId,
      preview_url: previewUrl,
      build_status: preview?.buildStatus ?? null,
      ...(preview?.buildError ? { build_error: preview.buildError } : {}),
    });
  },
});

/** Names registered by this layer — exported so tests can assert the set. */
export const LANDING_WORKFLOW_TOOL_NAMES = [
  'emma_create_landing_page',
  'emma_edit_landing_page',
] as const;
