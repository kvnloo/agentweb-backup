/**
 * ENG-2840 (W2-11a): `POST /api/emma/research-report`, the route behind the MCP tool `perform_deep_research`. The older
 * `/api/emma/deep-research` route is left as it is.
 *
 * Mounted on the /api/emma router (authenticated, metered). Any portal token can reach it directly, so it does not trust its caller: the
 * body is checked again with the same rules as the tool (`checkResearchReportArgs`), and Emma's own tool runs through her registry (which
 * applies the evaluation-sandbox check) with `{ userId: req.user.userId, deepResearchRun }` as the only context: no session, no delegate.
 *
 * Time: the work must answer before the load balancer cuts the request at 600 s, and Emma's research alone can take 9 minutes. So it runs
 * with a deadline `RESEARCH_REPORT_BUDGET_MS` after the request arrives: the research and its cheaper retry fit inside it with the upload
 * (services/deepResearchService.ts `performWithinBudget`), and running out answers a fixed refusal. Emma's own calls carry no deadline.
 *
 * Answers: `{ success: true, research_url, title, research_depth, word_count, report }` built from fixed fields (the report is the
 * markdown, cut at `MAX_REPORT_CHARS`); `{ success: false, message }` (HTTP 200) with a fixed text when the research ran out of time; 403
 * for a sandbox workspace; 500 with a fixed text otherwise. Emma's raw `error` is never passed on.
 */
import type { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import { EvaluationDenied } from '../services/evaluationPolicy';

export const RESEARCH_REPORT_INPUTS = ['topic', 'prompt', 'depth', 'focus_areas', 'tone'] as const;
export const MAX_TOPIC_CHARS = 500;
export const MAX_PROMPT_CHARS = 2000;
export const MAX_FOCUS_AREAS = 10;
export const MAX_FOCUS_AREA_CHARS = 100;
/** `comprehensive` is Emma's longest depth and is not offered: it needs more time than the budget gives. */
export const RESEARCH_DEPTHS = ['overview', 'detailed'] as const;
/** Emma's own enum for `tone` (emma/tools.ts, perform_deep_research). */
export const RESEARCH_TONES = ['professional', 'casual', 'technical', 'executive'] as const;
export const MAX_REPORT_CHARS = 50_000;
const MAX_TITLE_CHARS = 300;
/** The whole call (research, the cheaper retry, the upload) ends this long after the request arrives. */
export const RESEARCH_REPORT_BUDGET_MS = 450_000;

const FAILED_TEXT = 'The research could not be completed. Try again later.';
export const OUT_OF_TIME_TEXT = 'The research did not finish within its time limit (about 7 minutes), so no report is returned. '
  + 'The time spent still counts against your account\'s monthly usage. Try depth "overview", a narrower topic or fewer focus areas.';

type Depth = typeof RESEARCH_DEPTHS[number];
type Tone = typeof RESEARCH_TONES[number];
export type ResearchReportArgs = { topic: string; prompt?: string; depth?: Depth; focus_areas?: string[]; tone?: Tone };
export type Checked = { ok: true; args: ResearchReportArgs } | { ok: false; error: string };

// Every control character, and the invisible or direction-changing characters: refused in one-line fields (topic, focus areas).
const BAD_LINE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
// The same, except tab and line breaks: refused in `prompt`, which may span lines.
const BAD_TEXT_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

/** The checks the tool and the route both apply. Pure. */
export function checkResearchReportArgs(body: unknown): Checked {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'the arguments must be an object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((key) => !(RESEARCH_REPORT_INPUTS as readonly string[]).includes(key));
  if (unknown.length > 0) return { ok: false, error: `${unknown.map((k) => `"${k.slice(0, 40)}"`).join(', ')} not accepted. Inputs: ${RESEARCH_REPORT_INPUTS.join(', ')}` };

  const topic = b.topic;
  if (typeof topic !== 'string' || topic.trim() === '') return { ok: false, error: 'topic is required: the subject to research, as text' };
  if (topic.length > MAX_TOPIC_CHARS) return { ok: false, error: `topic must be at most ${MAX_TOPIC_CHARS} characters` };
  if (BAD_LINE_CHARS.test(topic)) return { ok: false, error: 'topic must be one line, without control or invisible characters' };
  const args: ResearchReportArgs = { topic };

  if (b.prompt !== undefined && b.prompt !== null && b.prompt !== '') {
    if (typeof b.prompt !== 'string') return { ok: false, error: 'prompt must be text' };
    if (b.prompt.length > MAX_PROMPT_CHARS) return { ok: false, error: `prompt must be at most ${MAX_PROMPT_CHARS} characters` };
    if (BAD_TEXT_CHARS.test(b.prompt)) return { ok: false, error: 'prompt must not contain control or invisible characters' };
    if (b.prompt.trim() !== '') args.prompt = b.prompt;
  }

  if (b.depth !== undefined && b.depth !== null) {
    if (!(RESEARCH_DEPTHS as readonly unknown[]).includes(b.depth)) return { ok: false, error: 'depth must be "overview" or "detailed"' };
    args.depth = b.depth as Depth;
  }

  if (b.tone !== undefined && b.tone !== null) {
    if (!(RESEARCH_TONES as readonly unknown[]).includes(b.tone)) return { ok: false, error: `tone must be one of ${RESEARCH_TONES.map((t) => `"${t}"`).join(', ')}` };
    args.tone = b.tone as Tone;
  }

  if (b.focus_areas !== undefined && b.focus_areas !== null) {
    const areas = b.focus_areas;
    if (!Array.isArray(areas) || areas.length > MAX_FOCUS_AREAS) return { ok: false, error: `focus_areas must be a list of at most ${MAX_FOCUS_AREAS} texts` };
    for (const [i, area] of areas.entries()) {
      if (typeof area !== 'string' || area.trim() === '' || area.length > MAX_FOCUS_AREA_CHARS) {
        return { ok: false, error: `focus_areas[${i}] must be text of 1 to ${MAX_FOCUS_AREA_CHARS} characters` };
      }
      if (BAD_LINE_CHARS.test(area)) return { ok: false, error: `focus_areas[${i}] must be one line, without control or invisible characters` };
    }
    if (areas.length > 0) args.focus_areas = [...areas] as string[];
  }
  return { ok: true, args };
}

function cut(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}… [cut at ${max} characters]` : value;
}

/** The answer from fixed fields of Emma's result, or null when it holds no report URL. Exported for tests. */
export function shapeReport(result: Record<string, any>): Record<string, unknown> | null {
  const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : {};
  if (typeof data.research_url !== 'string' || !/^https?:\/\//i.test(data.research_url)) return null;
  return {
    success: true,
    research_url: data.research_url,
    title: typeof data.title === 'string' ? cut(data.title, MAX_TITLE_CHARS) : '',
    research_depth: (RESEARCH_DEPTHS as readonly unknown[]).includes(data.research_depth) ? data.research_depth : null,
    word_count: Number.isInteger(data.word_count) && data.word_count >= 0 ? data.word_count : 0,
    report: typeof data.report_markdown === 'string' ? cut(data.report_markdown, MAX_REPORT_CHARS) : '',
  };
}

async function runEmmaTool(args: ResearchReportArgs, caller: string, deadlineAt: number): Promise<any> {
  await import('../emma/tools');
  const { emmaToolRegistry } = await import('../emma/registry');
  return emmaToolRegistry.execute('perform_deep_research', args, { userId: caller, deepResearchRun: { deadlineAt, includeReport: true } });
}

export function registerResearchReportRoutes(router: Router): void {
  router.post('/research-report', async (req: Request, res: Response) => {
    const deadlineAt = Date.now() + RESEARCH_REPORT_BUDGET_MS;
    const caller = (req as AuthenticatedRequest).user?.userId;
    if (typeof caller !== 'string' || caller === '') return res.status(401).json({ message: 'Authentication required' });
    const checked = checkResearchReportArgs(req.body);
    if (!checked.ok) return res.status(400).json({ message: checked.error });
    try {
      const result = await runEmmaTool(checked.args, caller, deadlineAt);
      if (!result || typeof result !== 'object' || Array.isArray(result)) return res.status(500).json({ message: FAILED_TEXT });
      if (result.success === true) {
        const shaped = shapeReport(result);
        return shaped ? res.json(shaped) : res.status(500).json({ message: FAILED_TEXT });
      }
      if (result.out_of_time === true) return res.json({ success: false, message: OUT_OF_TIME_TEXT });
      return res.status(500).json({ message: FAILED_TEXT });
    } catch (err: any) {
      if (err instanceof EvaluationDenied) return res.status(403).json({ message: 'This tool is not available in this sandbox workspace' });
      console.error('[emma research-report] failed:', String(err?.message ?? '').slice(0, 200));
      return res.status(500).json({ message: FAILED_TEXT });
    }
  });
}
