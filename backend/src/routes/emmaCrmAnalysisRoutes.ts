/**
 * ENG-2840 (W2-11a): `POST /api/emma/crm-analysis`, the route behind the MCP tool `analyze_crm_data`.
 *
 * Mounted on the /api/emma router (authenticated, metered: the monthly usage admission runs before this handler). Any portal token can
 * reach it directly, so it does not trust its caller: the body is checked again with the same rules as the tool (`checkCrmAnalysisArgs`),
 * and the work runs as `req.user.userId` only.
 *
 * Emma's own `analyze_crm_data` cannot be run through her registry here: it self-calls the portal route `/api/crm/lists/:listId/analyze`
 * and stops waiting after 5 minutes, while the analysis may run 20. So this route calls the same shared code as that portal route
 * (services/crmAnalysis.ts, the 30-minute file cache) with this route's own limits: the lead and event caps, a per-user single flight,
 * and one deadline (CRM_ANALYSIS_DEADLINE_MS, under the MCP tool's 9-minute wait) that the event scan stops at and the model request
 * gets only the rest of. It runs the registry's sandbox check itself. The portal route keeps its old behaviour for Emma.
 *
 * A list that does not exist and a list the caller may not read get the same answer (404 "Lead list not found"); the portal route's 403
 * tells the two apart.
 *
 * Answers: `{ success: true, analysis, codeExecuted, fileUrls? }` from fixed fields of Emma's result (the analysis is cut at
 * MAX_ANALYSIS_CHARS); `{ success: false, message }` (HTTP 200) with a fixed text when the analysis ran out of time or produced nothing
 * usable; 400 for a list over the lead cap; 429 while another analysis of the caller's runs; 403 for a sandbox workspace; 500 with a fixed
 * text otherwise. Emma's raw `error` is never passed on.
 */
import type { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import { EvaluationDenied, enforceEvaluationTool } from '../services/evaluationPolicy';
import { checkAnalysisInstruction, checkTimeRangeDays } from '../services/crmAnalysis';

export const CRM_ANALYSIS_INPUTS = ['list_id', 'instruction', 'time_range_days'] as const;
export const MAX_LIST_ID_CHARS = 200;
/** The whole call's deadline (reads, uploads and the model request): the MCP tool waits 9 minutes, and the answer needs some of that. */
export const CRM_ANALYSIS_DEADLINE_MS = 8 * 60_000;
/** The longest analysis text passed back, so the answer stays near 60 KB. */
export const MAX_ANALYSIS_CHARS = 50_000;
export const MAX_FILE_LINKS = 20;
const MAX_LINK_CHARS = 2048;

const FAILED_TEXT = 'The analysis could not be run. Try again later.';
const LIST_NOT_FOUND = 'Lead list not found';
const TIMED_OUT_TEXT = 'The analysis did not finish in time. Ask for something narrower, or use a shorter time_range_days.';
const NO_RESULT_TEXT = 'The analysis ended without a usable result. Try again with a simpler, more specific instruction.';

export type CrmAnalysisArgs = { list_id: string; instruction: string; time_range_days?: number };
export type Checked = { ok: true; args: CrmAnalysisArgs } | { ok: false; error: string };

// Control characters other than tab and line breaks, and the invisible or direction-changing characters.
const BAD_INSTRUCTION_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
const BAD_ID_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** The checks the tool and the route both apply. Pure. */
export function checkCrmAnalysisArgs(body: unknown): Checked {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'the arguments must be an object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((key) => !(CRM_ANALYSIS_INPUTS as readonly string[]).includes(key));
  if (unknown.length > 0) return { ok: false, error: `${unknown.map((k) => `"${k.slice(0, 40)}"`).join(', ')} not accepted. Inputs: ${CRM_ANALYSIS_INPUTS.join(', ')}` };
  const listId = b.list_id;
  if (typeof listId !== 'string' || listId.trim() === '') return { ok: false, error: 'list_id is required and must be text' };
  if (listId.length > MAX_LIST_ID_CHARS || listId !== listId.trim() || BAD_ID_CHARS.test(listId)) {
    return { ok: false, error: 'list_id is not a valid id. Use an id returned by manage_leads or list_lead_lists' };
  }
  const instruction = b.instruction;
  if (typeof instruction !== 'string' || instruction.trim() === '') return { ok: false, error: 'instruction is required: say what to compute (for example "open, click and bounce rates by week")' };
  const shared = checkAnalysisInstruction(instruction);
  if (!shared.ok) return { ok: false, error: shared.error };
  if (BAD_INSTRUCTION_CHARS.test(instruction)) return { ok: false, error: 'instruction must not contain control or invisible characters' };
  const range = checkTimeRangeDays(b.time_range_days);
  if (!range.ok) return { ok: false, error: range.error };
  return { ok: true, args: { list_id: listId, instruction, ...(range.days !== undefined ? { time_range_days: range.days } : {}) } };
}

/** The answer from fixed fields of Emma's result. Exported for tests. */
export function shapeAnalysis(result: Record<string, any>): Record<string, unknown> {
  const analysis = typeof result.analysis === 'string' ? result.analysis : '';
  const links = (Array.isArray(result.fileUrls) ? result.fileUrls : [])
    .filter((u: unknown): u is string => typeof u === 'string' && u.length > 0 && u.length <= MAX_LINK_CHARS)
    .slice(0, MAX_FILE_LINKS);
  return {
    success: true,
    analysis: analysis.length > MAX_ANALYSIS_CHARS ? `${analysis.slice(0, MAX_ANALYSIS_CHARS)}… [cut at ${MAX_ANALYSIS_CHARS} characters]` : analysis,
    codeExecuted: result.codeExecuted === true,
    ...(links.length > 0 ? { fileUrls: links } : {}),
  };
}

/** Fixed texts for an analysis that ran but gave nothing to pass on; anything else is a failure. */
function failureOf(result: Record<string, any>): { status: number; message: string } {
  switch (result.errorClass) {
    case 'timeout':
      return { status: 200, message: TIMED_OUT_TEXT };
    case 'empty_result':
    case 'invalid_output':
      return { status: 200, message: NO_RESULT_TEXT };
    default:
      return { status: 500, message: FAILED_TEXT };
  }
}

export function registerCrmAnalysisRoutes(router: Router): void {
  router.post('/crm-analysis', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const caller = (req as AuthenticatedRequest).user?.userId;
    if (typeof caller !== 'string' || caller === '') return res.status(401).json({ message: 'Authentication required' });
    const checked = checkCrmAnalysisArgs(req.body);
    if (!checked.ok) return res.status(400).json({ message: checked.error });
    const { args } = checked;
    try {
      // The check Emma's registry runs before every tool (a sandbox workspace and its tool classes).
      await enforceEvaluationTool(caller, 'analyze_crm_data');
      const { crmDb } = await import('../services/db');
      // A failed read is a failure (500, fixed text), not a missing list.
      const list = await crmDb.getLeadListById(args.list_id);
      const { canAccessCrmList } = await import('../services/crmAccessControl');
      if (!list || !(await canAccessCrmList(caller, list))) return res.status(404).json({ message: LIST_NOT_FOUND });

      const { runCrmAnalysis, ANALYSIS_RUNNING_MESSAGE, TOO_MANY_LEADS_MESSAGE, MAX_ANALYSIS_LEADS, MAX_ANALYSIS_EVENTS } = await import('../services/crmAnalysis');
      const outcome = await runCrmAnalysis({
        userId: caller,
        list: { listId: args.list_id, name: list.name },
        instruction: args.instruction,
        timeRangeDays: args.time_range_days,
        limits: { maxLeads: MAX_ANALYSIS_LEADS, maxEvents: MAX_ANALYSIS_EVENTS, deadlineAt: startedAt + CRM_ANALYSIS_DEADLINE_MS },
      });
      if (outcome.kind === 'busy') return res.status(429).json({ message: ANALYSIS_RUNNING_MESSAGE });
      if (outcome.kind === 'too_many_leads') return res.status(400).json({ message: TOO_MANY_LEADS_MESSAGE });
      if (outcome.kind === 'out_of_time') return res.json({ success: false, message: TIMED_OUT_TEXT });
      if (outcome.kind === 'upload_failed') return res.status(500).json({ message: FAILED_TEXT });
      const result = outcome.result;
      if (!result || typeof result !== 'object' || Array.isArray(result)) return res.status(500).json({ message: FAILED_TEXT });
      if (result.success === true) return res.json(shapeAnalysis(result));
      const failure = failureOf(result);
      if (failure.status === 200) return res.json({ success: false, message: failure.message });
      return res.status(failure.status).json({ message: failure.message });
    } catch (err: any) {
      if (err instanceof EvaluationDenied) return res.status(403).json({ message: 'This tool is not available in this sandbox workspace' });
      console.error('[emma crm-analysis] failed:', String(err?.message ?? '').slice(0, 200));
      return res.status(500).json({ message: FAILED_TEXT });
    }
  });
}
