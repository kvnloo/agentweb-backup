/**
 * ENG-2840 (W2-11a): `POST /api/emma/new-html-template`, the route behind the MCP tool `create_html_template`. The older
 * `/api/emma/create-html-template` route is left as it is.
 *
 * Mounted on the /api/emma router (authenticated, metered). Any portal token can reach it directly, so it does not trust its caller: the
 * body is checked again with the same rules as the tool (`checkHtmlTemplateArgs`), and Emma's own tool runs through her registry (which
 * applies the evaluation-sandbox check) with `{ userId: req.user.userId, htmlTemplateCreateLimits }` as the only context: no session, no
 * delegate. With those limits Emma's save creates a new template only: no update, no link fetch, no name already in use, and the user's
 * one shared AW-Settings item stays under `AGENT_TEMPLATE_LIMITS` (emma/impl/shared/htmlTemplateLimits.ts). The same limits are checked
 * here first from the stored list, so a save that would be refused costs no model call. This route also refuses the name of one of
 * AgentWeb's public templates (`templates_public`).
 *
 * Answers: `{ success: true, template_id, template_name, type, subject, variables, arrayVariables }` built from fixed fields; 409 with a
 * fixed text for a name in use, a full library or a list changed meanwhile; 403 when the caller's org manages templates, and for a sandbox
 * workspace; 500 with a fixed text otherwise. Emma's raw `error` is never passed on.
 */
import type { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';
import { EvaluationDenied } from '../services/evaluationPolicy';
import { AGENT_TEMPLATE_LIMITS, newTemplateRefusal, parseStoredTemplates, publicNameRefusal } from '../emma/impl/shared/htmlTemplateLimits';

export const HTML_TEMPLATE_INPUTS = ['template_name', 'html', 'subject', 'additional_instructions', 'types'] as const;
export const MAX_TEMPLATE_NAME_CHARS = 100;
export const MAX_TEMPLATE_HTML_BYTES = 90_000;
export const MAX_TEMPLATE_SUBJECT_CHARS = 300;
export const MAX_TEMPLATE_INSTRUCTIONS_CHARS = 2000;
/** The template types the portal knows (list_html_templates' enum). */
export const TEMPLATE_TYPES = ['email', 'landing_page'] as const;
/** Room for the new template's other fields (id, name, subject, variable lists, dates) in the size estimate made before Emma runs. */
const ESTIMATE_OVERHEAD_BYTES = 2_000;
const MAX_VARIABLES = 200;
const MAX_VARIABLE_CHARS = 200;

const FAILED_TEXT = 'The template could not be saved. Try again later.';
const ORG_MANAGED = 'Templates are managed by your org admin';
const CHANGED_TEXT = 'Your saved templates changed while this one was being made, so nothing was saved. Try again.';

type TemplateType = typeof TEMPLATE_TYPES[number];
export type HtmlTemplateArgs = { template_name: string; html: string; subject?: string; additional_instructions?: string; types?: TemplateType[] };
export type Checked = { ok: true; args: HtmlTemplateArgs } | { ok: false; error: string };

// Every control character, and the invisible or direction-changing characters: refused in one-line fields (the name, the subject).
const BAD_LINE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
// The same, except tab and line breaks: refused in the instructions, which may span lines.
const BAD_TEXT_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
// Control characters other than tab and line breaks: refused in the HTML. Invisible characters stay allowed there: they are part of
// ordinary text (joined emoji, right-to-left scripts).
const BAD_HTML_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The checks the tool and the route both apply. Pure. */
export function checkHtmlTemplateArgs(body: unknown): Checked {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'the arguments must be an object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((key) => !(HTML_TEMPLATE_INPUTS as readonly string[]).includes(key));
  if (unknown.length > 0) return { ok: false, error: `${unknown.map((k) => `"${k.slice(0, 40)}"`).join(', ')} not accepted. Inputs: ${HTML_TEMPLATE_INPUTS.join(', ')}` };

  const name = b.template_name;
  if (typeof name !== 'string' || name.trim() === '') return { ok: false, error: 'template_name is required and must be text' };
  if (name.length > MAX_TEMPLATE_NAME_CHARS) return { ok: false, error: `template_name must be at most ${MAX_TEMPLATE_NAME_CHARS} characters` };
  if (name !== name.trim() || BAD_LINE_CHARS.test(name)) return { ok: false, error: 'template_name must be one line, without surrounding spaces, control or invisible characters' };

  const html = b.html;
  if (typeof html !== 'string' || html.trim() === '') return { ok: false, error: 'html is required: the template\'s HTML itself' };
  if (!html.trim().startsWith('<')) return { ok: false, error: 'html must be the HTML itself, starting with a tag or a doctype; links are not fetched' };
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_TEMPLATE_HTML_BYTES) return { ok: false, error: `html is ${bytes} bytes; at most ${MAX_TEMPLATE_HTML_BYTES}` };
  if (BAD_HTML_CHARS.test(html)) return { ok: false, error: 'html must not contain control characters' };
  const args: HtmlTemplateArgs = { template_name: name, html };

  if (b.subject !== undefined && b.subject !== null && b.subject !== '') {
    if (typeof b.subject !== 'string') return { ok: false, error: 'subject must be text' };
    if (b.subject.length > MAX_TEMPLATE_SUBJECT_CHARS) return { ok: false, error: `subject must be at most ${MAX_TEMPLATE_SUBJECT_CHARS} characters` };
    if (BAD_LINE_CHARS.test(b.subject)) return { ok: false, error: 'subject must be one line, without control or invisible characters' };
    args.subject = b.subject;
  }

  if (b.additional_instructions !== undefined && b.additional_instructions !== null && b.additional_instructions !== '') {
    const instructions = b.additional_instructions;
    if (typeof instructions !== 'string') return { ok: false, error: 'additional_instructions must be text' };
    if (instructions.length > MAX_TEMPLATE_INSTRUCTIONS_CHARS) return { ok: false, error: `additional_instructions must be at most ${MAX_TEMPLATE_INSTRUCTIONS_CHARS} characters` };
    if (BAD_TEXT_CHARS.test(instructions)) return { ok: false, error: 'additional_instructions must not contain control or invisible characters' };
    args.additional_instructions = instructions;
  }

  if (b.types !== undefined && b.types !== null) {
    const types = b.types;
    if (!Array.isArray(types) || types.length === 0 || types.length > TEMPLATE_TYPES.length
      || !types.every((t) => (TEMPLATE_TYPES as readonly unknown[]).includes(t)) || new Set(types).size !== types.length) {
      return { ok: false, error: 'types must be a list of "email" and/or "landing_page", each at most once' };
    }
    args.types = [...types] as TemplateType[];
  }
  return { ok: true, args };
}

function names(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string').slice(0, MAX_VARIABLES).map((v) => v.slice(0, MAX_VARIABLE_CHARS));
}

/** The answer from fixed fields of Emma's result, or null when it names no template. Exported for tests. */
export function shapeTemplate(result: Record<string, any>): Record<string, unknown> | null {
  if (typeof result.template_id !== 'string' || result.template_id === '') return null;
  const types = Array.isArray(result.type) ? result.type.filter((t: unknown) => (TEMPLATE_TYPES as readonly unknown[]).includes(t)) : [];
  return {
    success: true,
    template_id: result.template_id,
    template_name: typeof result.template_name === 'string' ? result.template_name : '',
    type: types,
    subject: typeof result.subject === 'string' ? result.subject : null,
    variables: names(result.variables),
    arrayVariables: names(result.arrayVariables),
  };
}

/** Fixed texts for the refusals of Emma's limited save; anything else is a failure. */
function refusalOf(result: Record<string, any>): { status: number; message: string } {
  if (result.message === ORG_MANAGED) return { status: 403, message: ORG_MANAGED };
  switch (result.code) {
    case 'template_name_taken':
    case 'template_limit':
      // Texts written by emma/impl/shared/htmlTemplateLimits.ts (the name is the caller's own, cut to 100 characters).
      return typeof result.message === 'string' && result.message.length <= 400 ? { status: 409, message: result.message } : { status: 500, message: FAILED_TEXT };
    case 'templates_changed':
      return { status: 409, message: CHANGED_TEXT };
    default:
      return { status: 500, message: FAILED_TEXT };
  }
}

async function runEmmaTool(args: HtmlTemplateArgs, caller: string): Promise<any> {
  await import('../emma/tools');
  const { emmaToolRegistry } = await import('../emma/registry');
  const emmaArgs = {
    html_source: args.html,
    template_name: args.template_name,
    ...(args.subject !== undefined ? { subject: args.subject } : {}),
    ...(args.additional_instructions !== undefined ? { additional_instructions: args.additional_instructions } : {}),
    ...(args.types !== undefined ? { types: args.types } : {}),
  };
  return emmaToolRegistry.execute('create_html_template', emmaArgs, { userId: caller, htmlTemplateCreateLimits: { ...AGENT_TEMPLATE_LIMITS } });
}

export function registerHtmlTemplateRoutes(router: Router): void {
  router.post('/new-html-template', async (req: Request, res: Response) => {
    const caller = (req as AuthenticatedRequest).user?.userId;
    if (typeof caller !== 'string' || caller === '') return res.status(401).json({ message: 'Authentication required' });
    const checked = checkHtmlTemplateArgs(req.body);
    if (!checked.ok) return res.status(400).json({ message: checked.error });
    const { args } = checked;
    try {
      // The same limits, from the stored list, before any model call. A failed read is a failure (500), not an empty list.
      const { settingsService } = await import('../services/settingsService');
      const stored = await settingsService.getSetting(`templates_${caller}`);
      const templates = stored ? parseStoredTemplates(stored.settingValue) : [];
      if (!templates) return res.status(500).json({ message: FAILED_TEXT });
      const storedBytes = stored ? Buffer.byteLength(String(stored.settingValue), 'utf8') : 2;
      const estimate = storedBytes + Buffer.byteLength(JSON.stringify(args.html), 'utf8') + ESTIMATE_OVERHEAD_BYTES;
      const early = newTemplateRefusal(templates, args.template_name, estimate, AGENT_TEMPLATE_LIMITS);
      if (early) return res.status(409).json({ message: early.message });
      // Nor a public template's name. Only this route asks: the public list is changed by admins, not during a save.
      const shared = await settingsService.getSetting('templates_public');
      // A stored value that is not a list shows no public templates on the templates page either, so there is no name to compare with;
      // it must not stop everyone's saves. A failed read is still a failure.
      const publicTemplates = shared ? parseStoredTemplates(shared.settingValue) : [];
      if (!publicTemplates) console.warn('[emma new-html-template] templates_public is not a list: no public names compared');
      const taken = publicNameRefusal(publicTemplates ?? [], args.template_name);
      if (taken) return res.status(409).json({ message: taken.message });

      const result = await runEmmaTool(args, caller);
      if (!result || typeof result !== 'object' || Array.isArray(result)) return res.status(500).json({ message: FAILED_TEXT });
      if (result.success === true) {
        const shaped = shapeTemplate(result);
        return shaped ? res.json(shaped) : res.status(500).json({ message: FAILED_TEXT });
      }
      const refusal = refusalOf(result);
      return res.status(refusal.status).json({ message: refusal.message });
    } catch (err: any) {
      if (err instanceof EvaluationDenied) return res.status(403).json({ message: 'This tool is not available in this sandbox workspace' });
      console.error('[emma new-html-template] failed:', String(err?.message ?? '').slice(0, 200));
      return res.status(500).json({ message: FAILED_TEXT });
    }
  });
}
