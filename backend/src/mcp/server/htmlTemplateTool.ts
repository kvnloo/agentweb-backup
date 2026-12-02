/**
 * ENG-2840 (W2-11a): Emma's `create_html_template` for outside agents, on the caller's own account and under Emma's own name.
 *
 * It saves a NEW reusable HTML template (email or landing page) to the caller's Templates library, with {{variable}} placeholders a model
 * adds; `create_html_from_template` fills them later. Unlike Emma's tool it never replaces a template (no update, a name in use is
 * refused) and never fetches a link (the HTML itself only, at most 90 KB). All of a user's templates share one stored record that has a
 * hard size limit, so the library is capped in count and size for this tool (emma/impl/shared/htmlTemplateLimits.ts).
 *
 * Same pattern as the other wave-2 tools: arguments checked by name and by value (the route's checks, `checkHtmlTemplateArgs`), then the
 * portal's own `/api/emma/new-html-template` as the key's own user; a 4xx passes through; a 5xx or no answer is a fixed text; the answer is
 * built from fixed fields. Bounds: one call at a time per caller, a few per process, a number an hour per caller (CallGuard), because each
 * call runs a large model on the platform's account.
 *
 * Time: the model can run for minutes and its own limit is longer than the 600 s cut, so the wait ends before the cut; a save that
 * finishes later still lands, and since a name is never reused a blind retry is refused rather than saving twice.
 */
import { mcpToolRegistry } from './registry';
import { mcpFetch } from './httpClient';
import { ctx, jsonResult } from './toolHelpers';
import { exactArgs } from './memoryTools';
import { CallGuard, requireOk } from './contentTools';
import {
  checkHtmlTemplateArgs,
  HTML_TEMPLATE_INPUTS,
  MAX_TEMPLATE_HTML_BYTES,
  MAX_TEMPLATE_NAME_CHARS,
  MAX_TEMPLATE_SUBJECT_CHARS,
  MAX_TEMPLATE_INSTRUCTIONS_CHARS,
  TEMPLATE_TYPES,
} from '../../routes/emmaHtmlTemplateRoutes';
import { AGENT_TEMPLATE_LIMITS } from '../../emma/impl/shared/htmlTemplateLimits';

const TOOL = 'create_html_template';

export const HTML_TEMPLATE_GUARD = new CallGuard(TOOL, 4, 20);

/** Under the 600 s cut, like create_html_file. */
export const HTML_TEMPLATE_TIMEOUT_MS = 9 * 60_000;

function refuse(message: string): never {
  throw new Error(`${TOOL}: ${message}`);
}

function callerOf(context: any): string {
  const c = ctx(context) as any;
  return String(c?.userId || c?.agentUserId || '');
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

mcpToolRegistry.register({
  name: TOOL,
  requiresUserAccount: true,
  definition: {
    name: TOOL,
    description: 'Save a NEW reusable HTML template to your Templates library: a model turns your HTML into an email-safe template with {{variable}} placeholders '
      + '(fill it later with create_html_from_template; see it with list_html_templates). Answers template_id, template_name, type, subject, variables and arrayVariables. '
      + `html is the HTML itself (starting with a tag or a doctype), at most ${MAX_TEMPLATE_HTML_BYTES} bytes; links are not fetched. `
      + `template_name: 1 to ${MAX_TEMPLATE_NAME_CHARS} characters, one line. It never replaces a template: a name you already use, or the name of a public template AgentWeb provides (ignoring case, extra spaces and invisible characters), is refused. `
      + `subject: optional email subject (at most ${MAX_TEMPLATE_SUBJECT_CHARS} characters, may hold {{variables}}). additional_instructions: optional, at most ${MAX_TEMPLATE_INSTRUCTIONS_CHARS} characters. `
      + 'types: "email" and/or "landing_page" (default ["email"]). '
      + `Your library can hold at most ${AGENT_TEMPLATE_LIMITS.maxTemplates} templates and about ${Math.floor(AGENT_TEMPLATE_LIMITS.maxSettingBytes / 1000)} KB through this tool; past that the call is refused. `
      + 'Uses a model counted against your account\'s monthly usage and can take several minutes; if no answer comes within 9 minutes the call reports that and the template may still appear (check list_html_templates). '
      + `One call of yours at a time, ${HTML_TEMPLATE_GUARD.perHour} an hour. Any other argument is refused by name.`,
    inputSchema: {
      type: 'object',
      properties: {
        template_name: { type: 'string', description: 'A new name: not one you already use, nor a public template\'s' },
        html: { type: 'string', description: 'The template\'s HTML itself' },
        subject: { type: 'string', description: 'Optional email subject line' },
        additional_instructions: { type: 'string', description: 'Optional, e.g. "Add variables for company name and logo"' },
        types: { type: 'array', items: { type: 'string', enum: [...TEMPLATE_TYPES] }, description: 'Optional: ["email"] (default), ["landing_page"] or both' },
      },
      required: ['template_name', 'html'],
    },
  },
  execute: async (args: any, context: any) => {
    const checked = checkHtmlTemplateArgs(exactArgs(TOOL, args, HTML_TEMPLATE_INPUTS));
    if (!checked.ok) refuse(`${checked.error}. Nothing was changed.`);
    const caller = callerOf(context);
    HTML_TEMPLATE_GUARD.enter(caller);
    try {
      let answer: unknown;
      try {
        answer = await mcpFetch({ method: 'POST', path: '/api/emma/new-html-template', context: ctx(context), body: checked.args, timeoutMs: HTML_TEMPLATE_TIMEOUT_MS });
      } catch (err: any) {
        const status = /^API error \((\d{3})\)/.exec(String(err?.message ?? ''))?.[1];
        if (status && status.startsWith('4')) throw err;
        refuse(status
          ? `the service could not answer (HTTP ${status}). The template may or may not have been saved: check list_html_templates before trying again.`
          : 'the service could not be reached or did not answer in time. The template may or may not have been saved: check list_html_templates before trying again.');
      }
      const result = requireOk(TOOL, answer);
      return jsonResult({
        template_id: typeof result.template_id === 'string' ? result.template_id : null,
        template_name: typeof result.template_name === 'string' ? result.template_name : '',
        type: strings(result.type),
        subject: typeof result.subject === 'string' ? result.subject : null,
        variables: strings(result.variables),
        arrayVariables: strings(result.arrayVariables),
      });
    } finally {
      HTML_TEMPLATE_GUARD.leave(caller);
    }
  },
});
