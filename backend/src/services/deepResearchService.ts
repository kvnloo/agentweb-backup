import { agentModeService } from './agentModeService';
import { classifyToolErrorClass } from '../utils/toolErrorClassifier';

const DEEP_RESEARCH_MODEL = 'openrouter/perplexity/sonar-deep-research';
const DEEP_RESEARCH_FALLBACK_MODEL = 'openrouter/perplexity/sonar-pro-search';
// Return our stable error contract before the ALB/Nginx 600-second request budget closes.
const DEEP_RESEARCH_TIMEOUT_MS = 9 * 60 * 1000;
// ENG-738: a genuine timeout at DEEP_RESEARCH_TIMEOUT_MS used to surface as a bare
// failure with nothing to show for it. Reserve a slice of that same budget for ONE
// automatic retry at the next cheaper depth -- 'overview' asks for 800-1200 words
// instead of comprehensive's 4000+, so it has a real shot at finishing where the
// original depth didn't.
const DEGRADE_RETRY_TIMEOUT_MS = 2 * 60 * 1000;
const MIN_PRIMARY_TIMEOUT_MS = 60 * 1000;

// 'overview' is the floor -- once we're already there, there is nothing cheaper
// left to fall back to, so it (and an unset depth) has no entry here.
const DEPTH_DEGRADE: Record<string, string> = {
  comprehensive: 'detailed',
  detailed: 'overview',
};

// ENG-2840 (W2-11a): a caller that must answer by a fixed time (the MCP research-report route) passes a deadline. Emma never does,
// and without one nothing in this service changes. With one, failures carry these fixed texts, never a provider's raw error.
export const DEEP_RESEARCH_OUT_OF_TIME = 'Deep research did not finish within its time limit.';
export const DEEP_RESEARCH_FAILED = 'Deep research failed.';
// An attempt with less time than this is not started: Sonar deep research needs minutes, so a shorter one would only spend.
const MIN_BUDGETED_ATTEMPT_MS = 60 * 1000;

export interface DeepResearchBudget {
  /** Epoch milliseconds by which every attempt (the first one and the cheaper retry) must have ended. */
  deadlineAt: number;
}

interface DeepResearchResult {
  success: boolean;
  markdownContent?: string;
  title?: string;
  researchSummary?: string;
  error?: string;
  // Set only when the primary attempt timed out and the automatic retry at a
  // cheaper depth succeeded -- callers that report `research_depth` back to the
  // model/user should use `actualDepth`, not the originally requested depth.
  degradedFrom?: string;
  actualDepth?: string;
  // Only with a budget: the deadline came before a report did.
  outOfTime?: boolean;
}

interface DeepResearchParams {
  topic: string;
  prompt?: string;
  tone?: string;
  style?: string;
  depth?: string;
  focus_areas?: string[];
  userId?: string;
}

/**
 * Deep research through the same OpenRouter boundary as every other text call.
 * Sonar Deep Research performs its own multi-step search and synthesis; AgentWeb
 * only owns product prompting and the stable result contract consumed by tools.
 */
export class DeepResearchService {
  private buildPrompt(params: DeepResearchParams): string {
    const instructions = [
      'Cite the source of every quoted number, statistic, or data point inline, immediately next to the claim it supports.',
    ];

    if (params.tone) {
      const tones: Record<string, string> = {
        professional: 'professional and authoritative, suitable for business audiences',
        casual: 'conversational and approachable',
        technical: 'technical and detailed, suitable for developers and engineers',
        executive: 'concise and strategic, suitable for C-suite executives',
      };
      instructions.push(`Write in a ${tones[params.tone] || params.tone} tone.`);
    }

    if (params.style === 'substack') {
      instructions.push(
        'Use a newsletter-style format with personal observations and conversational section headers.',
        'Write in first person where appropriate.',
      );
    }

    const depthInstructions: Record<string, string> = {
      overview: 'Provide a concise 800-1200 word overview covering the main points.',
      detailed: 'Generate at least 2000 words with substantive examples, analysis, and multiple detailed sections.',
      comprehensive: 'Generate at least 4000 words as a publication-ready deep dive with citations, analysis, and case studies. Each major section should be 500-800 words.',
    };
    if (params.depth) instructions.push(depthInstructions[params.depth] || params.depth);
    if (params.focus_areas?.length) {
      instructions.push(`Focus specifically on: ${params.focus_areas.join(', ')}.`);
    }
    if (params.prompt) instructions.push(`Additional instructions: ${params.prompt}`);

    return `${params.topic}\n\nFormat and Style Instructions:\n${instructions.map((item) => `- ${item}`).join('\n')}`;
  }

  private async attempt(
    params: DeepResearchParams,
    timeoutMs: number,
  ): Promise<{ result: DeepResearchResult; timedOut: boolean }> {
    try {
      const completion = await agentModeService.callLLM(
        DEEP_RESEARCH_MODEL,
        [{ role: 'user', content: this.buildPrompt(params) }],
        {
          max_completion_tokens: params.depth === 'comprehensive'
            ? 8_000
            : params.depth === 'detailed'
              ? 7_000
              : 5_000,
          temperature: 0.2,
          timeoutMs,
          usageContext: { userId: params.userId, feature: 'content_gen' },
          taskClass: 'content_generation',
          fallbackModels: [DEEP_RESEARCH_FALLBACK_MODEL],
        },
      );

      const researchText = String(completion?.choices?.[0]?.message?.content || '').trim();
      if (!researchText) {
        return {
          result: {
            success: false,
            error: 'Deep research completed but no report content was returned.',
          },
          timedOut: false,
        };
      }

      const titleMatch = researchText.match(/^#\s+(.+)$/m);
      const title = titleMatch?.[1]?.trim()
        || researchText.split('\n')[0].replace(/^#+\s*/, '').trim()
        || params.topic;
      const cleanText = researchText.replace(/[#*\-]/g, '').trim();
      const researchSummary = cleanText.length > 500
        ? `${cleanText.slice(0, 500)}...`
        : cleanText;

      return {
        result: {
          success: true,
          markdownContent: researchText,
          title,
          researchSummary,
        },
        timedOut: false,
      };
    } catch (error: any) {
      console.error('Deep research error:', error);
      return {
        result: {
          success: false,
          error: `Deep research failed: ${error?.message || 'Unknown error'}`,
        },
        timedOut: classifyToolErrorClass(error) === 'timeout',
      };
    }
  }

  async performDeepResearch(params: DeepResearchParams, budget?: DeepResearchBudget): Promise<DeepResearchResult> {
    if (budget !== undefined) return this.performWithinBudget(params, budget.deadlineAt);
    const degradedDepth = params.depth ? DEPTH_DEGRADE[params.depth] : undefined;
    const primaryTimeoutMs = degradedDepth
      ? Math.max(MIN_PRIMARY_TIMEOUT_MS, DEEP_RESEARCH_TIMEOUT_MS - DEGRADE_RETRY_TIMEOUT_MS)
      : DEEP_RESEARCH_TIMEOUT_MS;

    const primary = await this.attempt(params, primaryTimeoutMs);
    if (primary.result.success || !degradedDepth || !primary.timedOut) {
      return primary.result;
    }

    console.warn(
      `Deep research: primary attempt at depth "${params.depth}" timed out after ${primaryTimeoutMs}ms, retrying once at "${degradedDepth}"`,
    );
    const retry = await this.attempt({ ...params, depth: degradedDepth }, DEGRADE_RETRY_TIMEOUT_MS);
    if (retry.result.success) {
      return { ...retry.result, degradedFrom: params.depth, actualDepth: degradedDepth };
    }
    // Report the original attempt's failure -- it reflects what the caller
    // actually asked for; the retry was our own internal fallback.
    return primary.result;
  }

  /**
   * ENG-2840 (W2-11a): the same two attempts, ended by `deadlineAt`. The split is the usual one inside what is left: the first attempt
   * keeps back the retry's two minutes when there is a cheaper depth to retry at (and it would still get a useful attempt), and the
   * retry starts only when at least a minute is left. Running out of time answers `DEEP_RESEARCH_OUT_OF_TIME`; any other failure
   * answers `DEEP_RESEARCH_FAILED` (the raw error is only logged). An invalid deadline refuses rather than running unbounded.
   */
  private async performWithinBudget(params: DeepResearchParams, deadlineAt: number): Promise<DeepResearchResult> {
    const outOfTime: DeepResearchResult = { success: false, error: DEEP_RESEARCH_OUT_OF_TIME, outOfTime: true };
    if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) return outOfTime;
    const degradedDepth = params.depth ? DEPTH_DEGRADE[params.depth] : undefined;
    const left = deadlineAt - Date.now();
    if (left < MIN_BUDGETED_ATTEMPT_MS) return outOfTime;
    const usualPrimaryMs = degradedDepth
      ? Math.max(MIN_PRIMARY_TIMEOUT_MS, DEEP_RESEARCH_TIMEOUT_MS - DEGRADE_RETRY_TIMEOUT_MS)
      : DEEP_RESEARCH_TIMEOUT_MS;
    const keptForRetryMs = degradedDepth && left - DEGRADE_RETRY_TIMEOUT_MS >= MIN_BUDGETED_ATTEMPT_MS ? DEGRADE_RETRY_TIMEOUT_MS : 0;
    const primaryTimeoutMs = Math.min(usualPrimaryMs, left - keptForRetryMs);

    const primary = await this.attemptBefore(params, primaryTimeoutMs, deadlineAt);
    if (!primary) return outOfTime;
    if (primary.result.success) return primary.result;
    if (!primary.timedOut) return { success: false, error: DEEP_RESEARCH_FAILED };
    if (!degradedDepth) return outOfTime;

    const retryLeft = deadlineAt - Date.now();
    if (retryLeft < MIN_BUDGETED_ATTEMPT_MS) return outOfTime;
    console.warn(
      `Deep research: budgeted primary attempt at depth "${params.depth}" timed out after ${primaryTimeoutMs}ms, retrying once at "${degradedDepth}" with ${Math.min(DEGRADE_RETRY_TIMEOUT_MS, retryLeft)}ms`,
    );
    const retry = await this.attemptBefore({ ...params, depth: degradedDepth }, Math.min(DEGRADE_RETRY_TIMEOUT_MS, retryLeft), deadlineAt);
    if (retry?.result.success) return { ...retry.result, degradedFrom: params.depth, actualDepth: degradedDepth };
    return outOfTime;
  }

  /**
   * One attempt that also ends at the deadline. Its own `timeoutMs` (never past the deadline) bounds one request, but the gateway retries
   * a transient failure once with a fresh timeout, so that alone could run past it. A request still running at the deadline cannot be
   * cancelled from here: it ends by its own timeout and its answer is dropped (null).
   */
  private async attemptBefore(
    params: DeepResearchParams,
    timeoutMs: number,
    deadlineAt: number,
  ): Promise<{ result: DeepResearchResult; timedOut: boolean } | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadlineAt - Date.now()));
    });
    try {
      return await Promise.race([this.attempt(params, timeoutMs), late]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      await agentModeService.getOpenRouterClient();
      return true;
    } catch (error) {
      console.warn('Deep Research service not available:', error);
      return false;
    }
  }
}

export const deepResearchService = new DeepResearchService();
