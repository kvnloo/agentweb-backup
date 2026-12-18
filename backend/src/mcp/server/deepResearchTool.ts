/**
 * ENG-2840 (W2-11a): Emma's `perform_deep_research` for outside agents, on the caller's own account and under Emma's own name.
 *
 * A deep-research model searches the web and writes a cited report on a topic. The report is saved as a markdown file in the caller's own
 * AgentWeb storage and also handed back. It is paid by the platform and counted against the account's monthly usage.
 *
 * Same pattern as the other wave-2 tools: arguments checked by name and by value (the route's checks, `checkResearchReportArgs`), then the
 * portal's own `/api/emma/research-report` as the key's own user; a 4xx passes through; a 5xx or no answer is a fixed text; the answer is
 * built from fixed fields. Bounds: one call at a time per caller, a few per process, a few an hour per caller (CallGuard), because each
 * call runs for minutes on a paid model.
 *
 * Time: the outside request is cut at 600 s. The route ends its work `RESEARCH_REPORT_BUDGET_MS` (7.5 minutes) after the request arrives,
 * so this wait is a minute longer than that and still under the cut: the route's own answer (a report, or "ran out of time") always
 * arrives before this wait gives up.
 *
 * Third-party content: the report is written from web pages (other people's words), so it is not an own-content tool.
 */
import { mcpToolRegistry } from './registry';
import { mcpFetch } from './httpClient';
import { ctx, jsonResult } from './toolHelpers';
import { exactArgs } from './memoryTools';
import { CallGuard, requireOk } from './contentTools';
import {
  checkResearchReportArgs,
  RESEARCH_REPORT_INPUTS,
  RESEARCH_DEPTHS,
  RESEARCH_TONES,
  MAX_TOPIC_CHARS,
  MAX_PROMPT_CHARS,
  MAX_FOCUS_AREAS,
  MAX_FOCUS_AREA_CHARS,
  MAX_REPORT_CHARS,
  RESEARCH_REPORT_BUDGET_MS,
} from '../../routes/emmaResearchReportRoutes';

const TOOL = 'perform_deep_research';

export const DEEP_RESEARCH_GUARD = new CallGuard(TOOL, 4, 6);

/** A minute longer than the route's own deadline, and under the 600 s cut. */
export const DEEP_RESEARCH_TIMEOUT_MS = RESEARCH_REPORT_BUDGET_MS + 60_000;

function refuse(message: string): never {
  throw new Error(`${TOOL}: ${message}`);
}

function callerOf(context: any): string {
  const c = ctx(context) as any;
  return String(c?.userId || c?.agentUserId || '');
}

mcpToolRegistry.register({
  name: TOOL,
  requiresUserAccount: true,
  definition: {
    name: TOOL,
    description: 'Research a topic on the web and get a cited report written in Markdown. Answers research_url, title, research_depth, word_count and report '
      + `(the Markdown, cut at ${MAX_REPORT_CHARS} characters). The report is also saved as a file in your own AgentWeb storage; anyone holding research_url can open it. `
      + `topic: 1 to ${MAX_TOPIC_CHARS} characters, one line. prompt: optional extra instructions, at most ${MAX_PROMPT_CHARS} characters. `
      + 'depth: "overview" (about 1,000 words) or "detailed" (2,000 words or more; the default). If a detailed report runs long it is retried once as an overview, and research_depth says which you got. '
      + `tone: ${RESEARCH_TONES.map((t) => `"${t}"`).join(', ')} (default "professional"). focus_areas: at most ${MAX_FOCUS_AREAS} short texts (${MAX_FOCUS_AREA_CHARS} characters each). `
      + 'Takes several minutes, at most about 8; research that does not finish in time is refused with nothing returned (a report file may still have been saved). Uses a paid research model counted against your account\'s monthly usage. '
      + 'The report is written from web pages, which are other people\'s words: check its sources before relying on it. '
      + `One call of yours at a time, ${DEEP_RESEARCH_GUARD.perHour} an hour. Any other argument is refused by name.`,
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'The subject to research' },
        prompt: { type: 'string', description: 'Optional instructions, e.g. "Include an executive summary"' },
        depth: { type: 'string', enum: [...RESEARCH_DEPTHS], description: '"overview" or "detailed" (default)' },
        focus_areas: { type: 'array', items: { type: 'string' }, maxItems: MAX_FOCUS_AREAS, description: 'Optional areas to focus on' },
        tone: { type: 'string', enum: [...RESEARCH_TONES], description: 'Optional tone (default "professional")' },
      },
      required: ['topic'],
    },
  },
  execute: async (args: any, context: any) => {
    const checked = checkResearchReportArgs(exactArgs(TOOL, args, RESEARCH_REPORT_INPUTS));
    if (!checked.ok) refuse(`${checked.error}. Nothing was changed.`);
    const caller = callerOf(context);
    DEEP_RESEARCH_GUARD.enter(caller);
    try {
      let answer: unknown;
      try {
        answer = await mcpFetch({ method: 'POST', path: '/api/emma/research-report', context: ctx(context), body: checked.args, timeoutMs: DEEP_RESEARCH_TIMEOUT_MS });
      } catch (err: any) {
        const status = /^API error \((\d{3})\)/.exec(String(err?.message ?? ''))?.[1];
        if (status && status.startsWith('4')) throw err;
        refuse(status
          ? `the service could not answer (HTTP ${status}). A report file may or may not have been saved in your storage; do not retry blindly.`
          : 'the service could not be reached or did not answer in time. A report file may or may not have been saved in your storage; do not retry blindly.');
      }
      const result = requireOk(TOOL, answer);
      return jsonResult({
        research_url: typeof result.research_url === 'string' ? result.research_url : null,
        title: typeof result.title === 'string' ? result.title : '',
        research_depth: (RESEARCH_DEPTHS as readonly unknown[]).includes(result.research_depth) ? result.research_depth : null,
        word_count: Number.isInteger(result.word_count) ? result.word_count : 0,
        report: typeof result.report === 'string' ? result.report : '',
      });
    } finally {
      DEEP_RESEARCH_GUARD.leave(caller);
    }
  },
});
