/**
 * Databricks stage 2, "Approve makes the change" (Manan, 2026-12-21): when the signed-in user clicks Approve, Zoma
 * makes the previewed change itself, as the caller that previewed it, through the same gateway path an agent's
 * confirm takes (approval code check, billing gate, metering, read-back). The page shows the result; the user has
 * nothing to carry back to the chat. The agent's later confirm gets the stored outcome (metaToolkitGateway.ts).
 *
 * When the preview was not kept (zomaApprovalStore.ts), Approve falls back to showing the approval code, as before.
 */
import type { MetaToolkitCaller } from './metaToolkitGateway';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import type { ChangeReview } from './zomaChangeReview';
import { defaultZomaApprovalStore, trimOutcomeResult, type ApprovalOutcome, type ZomaApprovalStore } from './zomaApprovalStore';
import {
  decideApproval,
  defaultDatabricksApprovalDeps,
  openApprovalRequest,
  type ApprovalPageResult,
  type DatabricksApprovalDeps,
} from './zomaDatabricksApproval';

export interface ApprovalExecutionDeps extends Pick<DatabricksApprovalDeps, 'now' | 'secret'> {
  store: () => ZomaApprovalStore;
  /** Runs the confirm as the previewing caller. */
  run: (caller: MetaToolkitCaller, toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Pause before the result is saved again (tests set 0). */
  saveRetryMs?: number;
}

export const defaultApprovalExecutionDeps: ApprovalExecutionDeps = {
  now: defaultDatabricksApprovalDeps.now,
  secret: defaultDatabricksApprovalDeps.secret,
  store: defaultZomaApprovalStore,
  // Loaded on the first Approve, not with the routes: the gateway pulls in every ad platform toolkit.
  run: async (caller, toolName, args) => (await import('./metaToolkitGateway')).handleAuthenticatedMetaToolkitCall(caller, { toolName, args }),
};

const TITLE = 'Approve a change to your ads';

/** A refusal whose reason the user may read (MetaToolkitRefusal, or a 403 about their own connection), as the gateway answers it. */
function isReadableRefusal(error: unknown): error is Error {
  return error instanceof MetaToolkitRefusal || (error instanceof Error && (error as { status?: unknown }).status === 403);
}
const NOT_MADE = 'so nothing was changed';

/** What the confirm result means for the user. A mismatch (the ad changed since the preview) is not a success. */
export function outcomeOf(result: unknown): ApprovalOutcome {
  const r = (result ?? {}) as Record<string, any>;
  if (r.status === 'PREVIEW_MISMATCH' || r.status === 'PREVIEW') {
    return {
      success: false,
      message: `Your ad changed after the preview, ${NOT_MADE}. Ask your assistant to preview the change again.`,
      result: trimOutcomeResult(r),
    };
  }
  // Checked before success:false: the write tools report UNCONFIRMED and MISMATCH with success:false, but the
  // change may have been applied, so neither may be shown as "not made". The tool's own message is written for
  // the agent (field names, minor units); the user reads plain words.
  if (r.verification === 'UNCONFIRMED') {
    return {
      success: false, unconfirmed: true, result: trimOutcomeResult(r),
      message: 'Zoma sent the change, but the ad platform has not confirmed it yet. Check it in your ads manager, or ask your assistant.',
    };
  }
  if (r.verification === 'MISMATCH') {
    return {
      success: false, unconfirmed: true, result: trimOutcomeResult(r),
      message: 'The ad platform accepted the change, but it now shows something different from what you approved. Check it in your ads manager.',
    };
  }
  if (r.success === false) {
    const why = typeof r.message === 'string' && r.message ? r.message : `The ad platform refused the change, ${NOT_MADE}.`;
    return { success: false, message: why.slice(0, 2000), result: trimOutcomeResult(r) };
  }
  return { success: true, message: 'Done. Zoma made this change, and the ad platform confirmed it.', result: trimOutcomeResult(r) };
}

/** ENG-3974: the change may already be made, so a result that cannot be saved is logged, and the user still sees it. Saving twice is harmless. */
async function saveOutcome(store: ZomaApprovalStore, previewToken: string, outcome: ApprovalOutcome, retryMs = 300): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await store.finish(previewToken, outcome);
    } catch (error) {
      if (attempt === 3) return console.error('[zoma-approve] saving the result of the approved change failed:', error instanceof Error ? error.message : error);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

/** POST /api/zoma/approve/decision. Reject and invalid requests are answered by decideApproval unchanged. */
export async function approveAndMakeChange(
  body: { d?: unknown; s?: unknown; decision?: unknown },
  deps: ApprovalExecutionDeps = defaultApprovalExecutionDeps,
): Promise<ApprovalPageResult> {
  const decision = decideApproval(body, deps);
  if (decision.kind !== 'approved') return decision;
  const request = openApprovalRequest(deps.secret(), body.d, deps.now());
  if (!request) return { kind: 'page', status: 400, title: TITLE, text: `This approval link has expired, ${NOT_MADE}. Ask your assistant to preview the change again.` };
  const shown = { review: request.review ?? null, preview: request.preview };
  // A link made without a kept call (zomaApprovalStore.ts): the approval code, as before.
  if (!request.executes) return decision;
  const store = deps.store();

  const claimed = await store.claim(request.previewToken, deps.now());
  if (!claimed) {
    const existing = await store.get(request.previewToken);
    if (!existing) return { kind: 'page', status: 400, title: TITLE, text: `This approval link has expired, ${NOT_MADE}. Ask your assistant to preview the change again.` };
    if (existing.status === 'done' && existing.outcome) return madePage(existing.outcome, shown);
    if (existing.status === 'executing') return { kind: 'page', status: 409, title: TITLE, text: 'This change is already being made. Refresh in a few seconds, or ask your assistant for the result.' };
    return { kind: 'page', status: 400, title: TITLE, text: `This approval link has expired, ${NOT_MADE}. Ask your assistant to preview the change again.` };
  }
  // The kept call must be the one this link describes, for the user who signed in.
  if (claimed.userId !== request.userId || claimed.toolName !== request.toolName || claimed.caller?.userId !== request.userId || claimed.caller?.databricksOrigin !== true) {
    const outcome: ApprovalOutcome = { success: false, message: `This approval did not match the change your assistant previewed, ${NOT_MADE}.` };
    await saveOutcome(store, request.previewToken, outcome, deps.saveRetryMs);
    return madePage(outcome, shown);
  }

  let outcome: ApprovalOutcome;
  try {
    const result = await deps.run(claimed.caller as unknown as MetaToolkitCaller, claimed.toolName, {
      ...claimed.args,
      confirm: true,
      preview_token: request.previewToken,
      approval_code: decision.code,
    });
    outcome = outcomeOf(result);
  } catch (error) {
    // A refusal says why (billing gate, permissions, Meta rejecting the change). Anything else stays generic.
    outcome = isReadableRefusal(error)
      ? { success: false, message: error.message.slice(0, 2000) }
      // Not a refusal: the call may have reached the ad platform before it failed (a dropped connection), so
      // never claim nothing changed.
      : {
        success: false, unconfirmed: true,
        message: 'Something went wrong while making the change, and Zoma could not confirm whether it was made. Check it in your ads manager, or ask your assistant to check it before trying again.',
      };
    if (!isReadableRefusal(error)) console.error('[zoma-approve] making the approved change failed:', error instanceof Error ? error.message : error);
  }
  await saveOutcome(store, request.previewToken, outcome, deps.saveRetryMs);
  return madePage(outcome, shown);
}

function madePage(outcome: ApprovalOutcome, shown: { review: ChangeReview | null; preview: string }): ApprovalPageResult {
  return { kind: 'made', success: outcome.success, ...(outcome.unconfirmed ? { unconfirmed: true } : {}), message: outcome.message, ...shown };
}
