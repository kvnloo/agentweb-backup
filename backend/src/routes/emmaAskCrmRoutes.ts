/**
 * ENG-2840 (W2-11a): `POST /api/emma/ask-crm`, the route behind the MCP tool `ask_crm`.
 *
 * Mounted on the /api/emma router (authenticated, metered). Any portal token can reach it directly, so it does not trust its caller: the
 * body is checked again with the same rules as the tool (`checkAskCrmArgs`), and Emma's own tool runs through her registry with
 * `{ userId: req.user.userId }` as the only context (no session, no delegate).
 *
 * What Emma's tool does (services/askCrmService.ts, services/askCrmLeadLoader.ts): no model call. A fixed-rule classifier picks the
 * question's intent; up to 500 leads of the caller's own lists (and lists shared in the caller's organization, session lists excluded) are
 * scored for heat and lifecycle, with account and deal data only from the caller's own account or organization; the best `limit` are
 * returned. Database reads only. Emma's `load_limit` is not accepted: it stays at her default.
 *
 * Answers: `{ success: true, intent, summary, total_considered, count, leads }` built from fixed fields (lead data is third-party content);
 * 403 for a sandbox workspace; 500 with a fixed text otherwise. Emma's raw `error` is never passed on.
 */
import type { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import { EvaluationDenied } from '../services/evaluationPolicy';

export const ASK_CRM_INPUTS = ['question', 'limit'] as const;
export const MAX_QUESTION_CHARS = 500;
export const MAX_ASK_CRM_LIMIT = 25;
export const ASK_CRM_INTENTS = ['hot_leads', 'at_risk', 'deals_closing', 'paying_customers', 'specific_contact', 'unknown'] as const;
/** The fields of each lead in the answer, in order. */
export const ASK_CRM_LEAD_FIELDS = [
  'lead_id', 'list_id', 'name', 'company', 'email', 'phone', 'status', 'lifecycle', 'heat_score', 'deal_value', 'last_engagement_at',
] as const;

const FAILED_TEXT = 'The question could not be answered. Try again later.';
const MAX_SUMMARY_CHARS = 500;

export type AskCrmArgs = { question: string; limit?: number };
export type Checked = { ok: true; args: AskCrmArgs } | { ok: false; error: string };

// Control characters (line breaks and tabs included: a question is one line), and the invisible or direction-changing characters.
const BAD_QUESTION_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

/** The checks the tool and the route both apply. Pure. */
export function checkAskCrmArgs(body: unknown): Checked {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'the arguments must be an object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((key) => !(ASK_CRM_INPUTS as readonly string[]).includes(key));
  if (unknown.length > 0) return { ok: false, error: `${unknown.map((k) => `"${k.slice(0, 40)}"`).join(', ')} not accepted. Inputs: ${ASK_CRM_INPUTS.join(', ')}` };
  const question = b.question;
  if (typeof question !== 'string' || question.trim() === '') return { ok: false, error: 'question is required: ask about your CRM (for example "who should I reach out to today?")' };
  if (question.length > MAX_QUESTION_CHARS) return { ok: false, error: `question must be at most ${MAX_QUESTION_CHARS} characters` };
  if (BAD_QUESTION_CHARS.test(question)) return { ok: false, error: 'question must not contain control or invisible characters (line breaks included)' };
  const limit = b.limit;
  if (limit !== undefined && limit !== null && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_ASK_CRM_LIMIT)) {
    return { ok: false, error: `limit must be a whole number from 1 to ${MAX_ASK_CRM_LIMIT}` };
  }
  return { ok: true, args: { question, ...(typeof limit === 'number' ? { limit } : {}) } };
}

function cut(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value === '') return null;
  return value.length > max ? `${value.slice(0, max)}… [cut at ${max} characters]` : value;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** One lead of the answer, from fixed fields of Emma's item. */
function shapeLead(item: any): Record<string, unknown> | null {
  if (!item || typeof item !== 'object' || typeof item.leadId !== 'string' || typeof item.listId !== 'string') return null;
  return {
    lead_id: cut(item.leadId, 200),
    list_id: cut(item.listId, 200),
    name: cut(item.name, 300),
    company: cut(item.company, 300),
    email: cut(item.email, 320),
    phone: cut(item.phone, 64),
    status: cut(item.status, 100),
    lifecycle: cut(item.lifecycle, 40),
    heat_score: finite(item.heatScore),
    deal_value: finite(item.dealValue),
    last_engagement_at: cut(item.lastEngagementAt, 64),
  };
}

/** The answer from fixed fields of Emma's result. Exported for tests. */
export function shapeAskCrmAnswer(result: Record<string, any>): Record<string, unknown> {
  const leads = (Array.isArray(result.items) ? result.items : [])
    .map(shapeLead)
    .filter((lead: Record<string, unknown> | null): lead is Record<string, unknown> => lead !== null)
    .slice(0, MAX_ASK_CRM_LIMIT);
  const total = finite(result.totalConsidered);
  return {
    success: true,
    intent: (ASK_CRM_INTENTS as readonly unknown[]).includes(result.intent) ? result.intent : 'unknown',
    summary: cut(result.summary, MAX_SUMMARY_CHARS) ?? '',
    total_considered: total !== null && total >= 0 ? Math.floor(total) : leads.length,
    count: leads.length,
    leads,
  };
}

async function runEmmaTool(args: AskCrmArgs, caller: string): Promise<any> {
  await import('../emma/tools');
  const { emmaToolRegistry } = await import('../emma/registry');
  return emmaToolRegistry.execute('ask_crm', args, { userId: caller });
}

export function registerAskCrmRoutes(router: Router): void {
  router.post('/ask-crm', async (req: Request, res: Response) => {
    const caller = (req as AuthenticatedRequest).user?.userId;
    if (typeof caller !== 'string' || caller === '') return res.status(401).json({ message: 'Authentication required' });
    const checked = checkAskCrmArgs(req.body);
    if (!checked.ok) return res.status(400).json({ message: checked.error });
    try {
      const result = await runEmmaTool(checked.args, caller);
      // Emma answers `{ error }` (her raw exception text) on a failure, and has no `items` then.
      if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.items)) {
        return res.status(500).json({ message: FAILED_TEXT });
      }
      return res.json(shapeAskCrmAnswer(result));
    } catch (err: any) {
      if (err instanceof EvaluationDenied) return res.status(403).json({ message: 'This tool is not available in this sandbox workspace' });
      console.error('[emma ask-crm] failed:', String(err?.message ?? '').slice(0, 200));
      return res.status(500).json({ message: FAILED_TEXT });
    }
  });
}
