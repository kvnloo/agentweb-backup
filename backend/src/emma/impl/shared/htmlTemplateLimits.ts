/**
 * ENG-2840 (W2-11a): the limits an outside agent's template save runs under (the MCP tool `create_html_template`, through
 * `POST /api/emma/new-html-template`). Pure: no imports.
 *
 * All of a user's templates, HTML included, live in ONE AW-Settings item (`templates_<userId>`, a JSON list). DynamoDB refuses an item
 * over 400 KB, and past that every template save of that user fails (portal and Emma too). So a save through this path is refused before
 * the stored list would pass `maxSettingBytes`, well under that limit, which leaves room for the portal's own edits. It also never
 * replaces a template: a name already in the list (compared as a reader sees it, see `sameTemplateName`) is refused.
 *
 * Emma's own calls never carry these limits, and her save is unchanged.
 */
export type HtmlTemplateCreateLimits = { maxTemplates: number; maxSettingBytes: number };

export const AGENT_TEMPLATE_LIMITS: Readonly<HtmlTemplateCreateLimits> = Object.freeze({ maxTemplates: 25, maxSettingBytes: 300_000 });

export type TemplateRefusalCode = 'template_name_taken' | 'template_limit';
export type TemplateRefusal = { code: TemplateRefusalCode; message: string };

/** Valid limits, or null (then nothing is saved: a caller that set limits must never fall back to an unlimited save). */
export function validLimits(value: unknown): HtmlTemplateCreateLimits | null {
  if (!value || typeof value !== 'object') return null;
  const { maxTemplates, maxSettingBytes } = value as Record<string, unknown>;
  if (typeof maxTemplates !== 'number' || !Number.isInteger(maxTemplates) || maxTemplates < 1) return null;
  if (typeof maxSettingBytes !== 'number' || !Number.isFinite(maxSettingBytes) || maxSettingBytes < 1) return null;
  return { maxTemplates, maxSettingBytes };
}

/** The stored list, or null when the stored value is not a JSON list (then nothing may be written over it). */
export function parseStoredTemplates(settingValue: unknown): any[] | null {
  if (typeof settingValue !== 'string') return null;
  try {
    const parsed = JSON.parse(settingValue);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A name as a reader sees it: compatibility forms folded (full-width letters, non-breaking and wide spaces), characters that show nothing
 * dropped, a run of spaces counted as one, case ignored. Letters of another alphabet that merely look alike stay different.
 */
function nameAsRead(name: string): string {
  const shown = name.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, '').toLowerCase();
  // Normalised again: dropping a character can leave a letter and its accent apart. U+2800, the blank braille pattern, shows as a space.
  // A dot written above i or j adds nothing a reader sees (and is what lower-casing a dotted capital I leaves behind).
  return shown.normalize('NFKC').replace(/([ij])\u0307+/g, '$1').replace(/[\s\u2800]+/g, ' ').trim();
}

export function sameTemplateName(stored: unknown, name: string): boolean {
  return typeof stored === 'string' && nameAsRead(stored) === nameAsRead(name);
}

/**
 * Why a new template may not take `name` because AgentWeb's public templates use it, or null. Not a replacement: the public template stays.
 * But list_html_templates shows both, so a model that picks a template by name could take the new one for the public one.
 */
export function publicNameRefusal(publicTemplates: readonly unknown[], name: string): TemplateRefusal | null {
  if (!publicTemplates.some((t) => sameTemplateName((t as any)?.template_name, name))) return null;
  return { code: 'template_name_taken', message: `AgentWeb already provides a template named "${name.slice(0, 100)}". Choose another name.` };
}

/**
 * Why a new template named `name` may not be added to `templates` (the stored list), or null when it may. `nextBytes` is the size in bytes
 * the stored value would have afterwards (or a close estimate, before the template is made).
 */
export function newTemplateRefusal(templates: readonly unknown[], name: string, nextBytes: number, limits: HtmlTemplateCreateLimits): TemplateRefusal | null {
  if (templates.some((t) => sameTemplateName((t as any)?.template_name, name))) {
    return { code: 'template_name_taken', message: `A template named "${name.slice(0, 100)}" already exists. Choose another name: this tool never replaces a template.` };
  }
  if (templates.length >= limits.maxTemplates) {
    return { code: 'template_limit', message: `You have ${templates.length} saved templates, the most that can be added this way (${limits.maxTemplates}). Delete one in the portal first.` };
  }
  if (nextBytes > limits.maxSettingBytes) {
    return {
      code: 'template_limit',
      message: `Your saved templates would take about ${Math.ceil(nextBytes / 1000)} KB, more than the ${Math.floor(limits.maxSettingBytes / 1000)} KB that can be used this way. Delete a template in the portal, or send smaller HTML.`,
    };
  }
  return null;
}
