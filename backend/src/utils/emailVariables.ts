import { LLMService } from './llmService';

const STANDARD_FIELDS = ['firstName', 'lastName', 'email', 'company', 'title', 'senderName', 'senderEmail'] as const;

// Standard fields that come from the LEAD (excludes sender-sourced vars, which are
// supplied from the user at send time and must not be checked against leads).
const LEAD_STANDARD_FIELDS = STANDARD_FIELDS.filter(
  (f) => f !== 'senderName' && f !== 'senderEmail',
) as readonly string[];

/**
 * True if a {{variable}} can actually be filled from a lead by substituteVariables:
 * a lead-sourced standard field, or any customFields.* path. Sender vars and
 * arbitrary unknown tokens return false.
 */
export function isSupportedVariable(varName: string): boolean {
  if (varName.startsWith('customFields.')) return true;
  return LEAD_STANDARD_FIELDS.includes(varName);
}

/**
 * Returns true if the HTML contains a <style> block with class-based CSS rules that
 * are likely to be stripped by email clients (Gmail, Outlook, etc.).
 */
export function hasUnsafeEmailStyles(html: string): boolean {
  if (!html) return false;
  const styleBlocks = html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi);
  if (!styleBlocks) return false;
  return styleBlocks.some(block => {
    // Strip the opening/closing <style> tags to get just the CSS
    const css = block.replace(/<style[^>]*>/i, '').replace(/<\/style>/i, '');
    // Remove all @media blocks — class rules inside @media are acceptable
    // (they handle responsive layout and dark mode; Gmail ignores them gracefully)
    const outsideMedia = css.replace(/@media[^{]*\{[\s\S]*?\}\s*\}/g, '');
    return /\.[a-zA-Z][\w-]*\s*\{/.test(outsideMedia);
  });
}

/**
 * Uses Claude Sonnet 4.6 to convert a class-based CSS email template to a fully
 * inline-styled version that renders correctly in all email clients.
 *
 * Returns the inlined HTML, or the original HTML if the LLM call fails.
 */
export async function inlineEmailStyles(
  html: string,
  /**
   * Who triggered the import, for metering (ENG-1961). This used to book to the
   * `system` placeholder because the utility had no identity in scope — but its
   * caller is an authenticated route, so the user was always one argument away.
   * Omitted (or absent), the call is metered feature-only rather than against an
   * invented user.
   */
  usage?: { userId?: string },
): Promise<{ html: string; wasFixed: boolean }> {
  if (!hasUnsafeEmailStyles(html)) {
    return { html, wasFixed: false };
  }

  try {
    const llm = new LLMService('anthropic.claude-sonnet-4-6', 0, 16000);
    const systemPrompt = `You are an expert HTML email developer. Your job is to convert HTML emails that use <style> blocks and CSS classes into email-client-compatible HTML that works in Gmail, Outlook, and Apple Mail.

Rules:
1. Move ALL CSS from <style> blocks into inline style="" attributes on every element that uses those classes
2. Do NOT change any colors, fonts, sizes, spacing, layout, or visual design — preserve them exactly
3. Remove the <style> blocks from <head> after inlining (they are no longer needed)
4. Keep @media queries in a single <style> block if present (they cannot be inlined)
5. Keep any Google Fonts <link> tags
6. Do NOT change any text content, links, images, or HTML structure
7. Preserve all existing inline style="" attributes — merge class styles into them
8. CRITICAL for buttons and CTAs: Gmail strips CSS gradients. For any element that has background: linear-gradient(...), you MUST also add a solid background-color fallback using the darkest color in the gradient (e.g., if the gradient uses #8B5CF6 and #7c3aed, add background-color: #7c3aed). Place background-color BEFORE the background: gradient in the style attribute so it acts as the fallback.
9. CRITICAL for button text: Always ensure button/CTA text color has high contrast against the background. If the background is dark (e.g., purple, dark blue, dark green), the text color must be #ffffff or a very light color. If the background is light, the text color must be dark.
10. CRITICAL for any fixed-size element that uses flexbox to center its content: Gmail strips flexbox entirely. For ANY element that has a fixed height AND uses display:flex + align-items:center or justify-content:center to center its content, replace those flex properties with display:block + text-align:center + line-height set to the same value as the element's height (e.g. if height:38px then line-height:38px; if height:48px then line-height:48px). This applies to circular badges, icon circles, numbered steps, avatar circles, or any other fixed-height container. Always derive the line-height from the actual height value in that element's styles.

Return ONLY the complete fixed HTML wrapped in <actual_html_content>...</actual_html_content> tags. No explanation.`;

    const userPrompt = `Convert this email HTML to use inline styles instead of CSS classes:\n\n${html}`;

    const inlined = await llm.generateHTML(systemPrompt, userPrompt, undefined, {
      ...(usage?.userId ? { userId: usage.userId } : {}),
      feature: 'content_gen',
    });
    if (inlined && inlined.length > html.length * 0.5) {
      return { html: inlined, wasFixed: true };
    }
    return { html, wasFixed: false };
  } catch (err) {
    console.error('[inlineEmailStyles] LLM call failed, using original HTML:', err);
    return { html, wasFixed: false };
  }
}

/**
 * Extract all variable names used in a template string.
 * Returns standard fields like "firstName" and custom fields like "customFields.region".
 */
export function extractVariables(template: string): string[] {
  if (!template) return [];
  const vars = new Set<string>();
  const regex = /\{\{([^}]+)\}\}/g;
  let match;
  while ((match = regex.exec(template)) !== null) {
    const varName = match[1].trim();
    // Skip special non-lead variables (both naming conventions)
    if (varName === 'unsubscribeUrl' || varName === 'unsubscribe_url') continue;
    vars.add(varName);
  }
  return Array.from(vars);
}

/**
 * Check whether a lead has a non-empty value for a given variable name.
 */
export function leadHasVariable(lead: Record<string, any>, varName: string): boolean {
  if (varName.startsWith('customFields.')) {
    const fieldName = varName.slice('customFields.'.length);
    const customFields = lead.customFields;
    if (customFields && typeof customFields === 'object' && fieldName in customFields) {
      const val = customFields[fieldName];
      return val != null && val !== '';
    }
    return false;
  }
  const val = lead[varName];
  return val != null && val !== '';
}

/** The standard unsubscribe footer appended to an email that has no unsubscribe link of its own. With a mailing address, the address is its first line. */
export function defaultUnsubscribeFooterHtml(unsubscribeUrl: string, mailingAddress?: string | null): string {
  const address = mailingAddress ? `<div style="margin-bottom:6px;">${mailingAddressHtml(mailingAddress)}</div>` : '';
  return `<div style="text-align:center;margin-top:40px;padding-top:20px;border-top:1px solid #eee;font-size:12px;color:#999;">${address}<a href="${unsubscribeUrl}" style="color:#999;">Unsubscribe</a> from future emails</div>`;
}

const ADDRESS_HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** The company mailing address as HTML: escaped, one line per line. */
export function mailingAddressHtml(address: string): string {
  return address
    .split(/\r\n?|\n/)
    .map((line) => line.trim().replace(/[&<>"']/g, (c) => ADDRESS_HTML_ESCAPES[c]))
    .filter(Boolean)
    .join('<br>');
}

/** The small grey address line added after an email's own unsubscribe link (a placeholder, its own anchor or a custom footer). */
export function mailingAddressFooterHtml(address: string): string {
  return `<div style="text-align:center;margin-top:12px;font-size:12px;color:#999;">${mailingAddressHtml(address)}</div>`;
}

/** Adds the address to a plain-text body as its last line(s). Always: a body that already shows it gets it twice (harmless), never none. */
export function appendMailingAddressText(text: string, mailingAddress?: string | null): string {
  if (!mailingAddress) return text;
  return `${text.trimEnd()}\n\n--\n${mailingAddress}\n`;
}

/** Adds the address line to an HTML body (before </body> when there is one). Always, as appendMailingAddressText. */
export function appendMailingAddressHtml(html: string, mailingAddress?: string | null): string {
  if (!mailingAddress) return html;
  const footer = mailingAddressFooterHtml(mailingAddress);
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => `${footer}</body>`) : `${html}${footer}`;
}

/**
 * Inject an unsubscribe URL into HTML email content using a three-step strategy:
 * 1. Replace {{unsubscribeUrl}} template variable if present anywhere in the HTML
 * 2. If the HTML already has an unsubscribe anchor (href="#" near "Unsubscribe" text),
 *    update that href to the real URL
 * 3. If neither exists, append a plain footer before </body> (or at the end)
 *
 * `mailingAddress` (the account's company mailing address, CAN-SPAM): with the standard footer it is the footer's first line; otherwise (steps 1 and 2,
 * or a custom footer) a small grey line with it follows, always (a signature that already shows it gets it twice). Without it the result is exactly as
 * before.
 */
export function injectUnsubscribeUrl(html: string, unsubscribeUrl: string, fallbackFooterHtml?: string, mailingAddress?: string | null): string {
  if (!html) return html;
  const address = mailingAddress || null;

  // Step 1: replace {{unsubscribeUrl}} or {{unsubscribe_url}} variable
  if (/\{\{unsubscribe(?:Url|_url)\}\}/i.test(html)) {
    return appendMailingAddressHtml(html.replace(/\{\{unsubscribe(?:Url|_url)\}\}/gi, unsubscribeUrl), address);
  }

  // Step 2: update existing unsubscribe anchor href
  // Match a single <a>...</a> whose inner text contains "unsubscribe".
  // The middle group excludes </a> to prevent crossing tag boundaries.
  const updatedHtml = html.replace(
    /(<a\b[^>]*>)((?:(?!<\/a>)[\s\S])*?unsubscribe(?:(?!<\/a>)[\s\S])*?)(<\/a>)/gi,
    (_match, openTag, text, closeTag) => {
      const newOpenTag = openTag.replace(/href="[^"]*"/i, `href="${unsubscribeUrl}"`);
      const finalOpenTag = /href=/i.test(openTag)
        ? newOpenTag
        : openTag.replace(/<a\b/i, `<a href="${unsubscribeUrl}"`);
      return `${finalOpenTag}${text}${closeTag}`;
    }
  );

  if (updatedHtml !== html) {
    return appendMailingAddressHtml(updatedHtml, address);
  }

  // Step 3: no unsubscribe link found — append a footer
  const footer = fallbackFooterHtml
    ? fallbackFooterHtml.replace(/\{\{unsubscribeUrl\}\}/gi, unsubscribeUrl) + (address ? mailingAddressFooterHtml(address) : '')
    : defaultUnsubscribeFooterHtml(unsubscribeUrl, address);

  // A function replacement: the footer may now hold customer text (the address), and a `$&` in a replacement string would be expanded.
  return html.replace(/<\/body>/i, () => `${footer}</body>`) + (/<\/body>/i.test(html) ? '' : footer);
}

/**
 * Converts youtu.be short URLs to full youtube.com/watch?v=... URLs.
 * Gmail's spam filters flag youtu.be links as potential phishing attempts.
 */
export function normalizeYoutubeUrls(html: string): string {
  if (!html) return html;
  return html.replace(
    /https?:\/\/youtu\.be\/([a-zA-Z0-9_-]+)(\?[^\s"'<>]*)?/g,
    (_match, videoId, query) => {
      const base = `https://www.youtube.com/watch?v=${videoId}`;
      if (!query) return base;
      // Append existing query params (e.g. si=...) after v=
      const extraParams = query.slice(1); // strip leading '?'
      return `${base}&${extraParams}`;
    },
  );
}

const S3_BUCKET_HOST = 'agentweb-user-files.s3.us-west-2.amazonaws.com';

/**
 * Rewrite S3 image src URLs in email HTML to go through the /asset/ proxy on the
 * backend (e.g. https://api.agentweb.pro/asset/<base64url>). This makes image
 * hostnames match the sending domain, satisfying Resend/Gmail deliverability checks.
 *
 * Only rewrites src attributes pointing to the agentweb-user-files S3 bucket.
 * baseUrl should be the backend URL, e.g. process.env.BACKEND_URL or 'https://api.agentweb.pro'.
 */
export function rewriteS3ImageUrls(html: string, baseUrl: string): string {
  if (!html) return html;
  const base = baseUrl.replace(/\/$/, '');
  return html.replace(
    /(<img\b[^>]*?\bsrc=["'])([^"']+)(["'][^>]*>)/gi,
    (_match, prefix, srcUrl, suffix) => {
      if (!srcUrl.includes(S3_BUCKET_HOST)) return _match;
      const hash = Buffer.from(srcUrl).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
      return `${prefix}${base}/asset/${hash}${suffix}`;
    },
  );
}

export interface EmailFormatWarning {
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

/**
 * Check an HTML email for common format issues that cause rendering problems.
 * Returns a list of warnings to surface to the user before sending.
 */
export function checkEmailFormat(html: string): EmailFormatWarning[] {
  if (!html) return [];
  const warnings: EmailFormatWarning[] = [];

  // Check for class-based CSS (stripped by Gmail)
  if (hasUnsafeEmailStyles(html)) {
    warnings.push({
      code: 'class-based-css',
      message: 'Email contains <style> blocks with CSS classes. Gmail strips these — use inline styles instead.',
      severity: 'error',
    });
  }

  // Check for dark mode handling. Two valid approaches:
  // 1. Opt-out: <meta name="color-scheme" content="light"> tells Apple Mail / iOS Mail
  //    to never invert the email — simplest and most reliable fix.
  // 2. Opt-in: @media (prefers-color-scheme: dark) with explicit overrides for every
  //    dark text color and light background.
  const hasColorSchemeOptOut = /color-scheme[^"]*"[^"]*light/i.test(html) ||
    /<meta[^>]*name=["']color-scheme["'][^>]*content=["'][^"']*light[^"']*["']/i.test(html) ||
    /<meta[^>]*content=["'][^"']*light[^"']*["'][^>]*name=["']color-scheme["']/i.test(html);
  const hasDarkModeQuery = /@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(html);
  const darkModeHandled = hasColorSchemeOptOut || hasDarkModeQuery;

  if (!darkModeHandled) {
    warnings.push({
      code: 'no-dark-mode',
      message: 'No dark mode handling detected. In Apple Mail and iOS dark mode, light backgrounds may invert making dark text unreadable. Fix: add <meta name="color-scheme" content="light"> in the <head> to opt out of dark mode inversion.',
      severity: 'warning',
    });
  }

  // Check for hardcoded light text colors on potentially dark-mode-inverted backgrounds
  // Detect dark hex/named text colors inline (e.g. color:#111, color:#333, color:black)
  // without a nearby dark-mode override — a common source of "black text on dark bg" bugs
  const hasDarkTextColors = /color\s*:\s*(#[0-7][0-9a-fA-F]{5}|#[0-7][0-9a-fA-F]{2}|black|#000)/i.test(html);
  const hasLightBgColors = /background(-color)?\s*:\s*(#[ef][0-9a-fA-F]{5}|#[ef][0-9a-fA-F]{2}|white|#fff\b)/i.test(html);
  if (hasDarkTextColors && hasLightBgColors && !darkModeHandled) {
    warnings.push({
      code: 'dark-mode-contrast',
      message: 'Email uses dark text on a light background without dark mode handling. In dark mode (e.g. iOS Mail), the background may invert while text stays dark, making it unreadable. Fix: add <meta name="color-scheme" content="light"> in the <head>.',
      severity: 'warning',
    });
  }

  return warnings;
}

// Map spaced/alternate variable names that users commonly type to their camelCase keys.
// e.g. "first name" → "firstName"
const VARIABLE_ALIASES: Record<string, string> = {
  'first name': 'firstName',
  'last name': 'lastName',
  'First Name': 'firstName',
  'Last Name': 'lastName',
  'First name': 'firstName',
  'Last name': 'lastName',
};

/** The lead field a merge variable reads: "first name" reads firstName. Any other name is its own field. */
export const leadFieldOf = (varName: string): string => (Object.prototype.hasOwnProperty.call(VARIABLE_ALIASES, varName) ? VARIABLE_ALIASES[varName] : varName);

/**
 * Injects <meta name="color-scheme" content="light"> into the <head> if not already present.
 * Opts the email out of dark-mode inversion in Apple Mail / iOS Mail.
 * No-op when the tag already exists or there is no <head>.
 */
export function injectColorSchemeMeta(html: string): string {
  if (!html) return html;
  // Already opted out — nothing to do.
  const alreadyPresent =
    /<meta[^>]*name=["']color-scheme["'][^>]*>/i.test(html) ||
    /<meta[^>]*content=["'][^"']*light[^"']*["'][^>]*name=["']color-scheme["'][^>]*>/i.test(html);
  if (alreadyPresent) return html;
  const meta = '<meta name="color-scheme" content="light">';
  // Inject right after <head> if present, otherwise before the first <meta> or <body>.
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${meta}`);
  }
  return html;
}

/**
 * ENG-3401: the merge-variable spellings the drip worker fills, for error messages. Derived from the same tables
 * substituteVariables reads, so the list cannot drift from the renderer.
 */
export const SUPPORTED_VARIABLE_SPELLINGS: readonly string[] = [
  ...STANDARD_FIELDS.map((f) => `{{${f}}}`),
  ...Object.keys(VARIABLE_ALIASES).map((a) => `{{${a}}}`),
  '{{customFields.<field name>}}',
  '{{unsubscribeUrl}} (email body only)',
  '{{unsubscribe_url}} (email body only)',
];

const PROBE_UNSUBSCRIBE_URL = 'https://unsubscribe.invalid/probe';

/**
 * ENG-3401: the {{...}} tokens that would reach a recipient as literal text. Decided by RENDERING the template the way
 * the drip worker does (substituteVariables, then, for an email body, the unsubscribe link) with an empty lead, and
 * reading what is left; not by a second list of "known" names. A list can disagree with the renderer ({{ firstName }}
 * with spaces passes a trimmed name check but is never replaced; {{unsubscribeUrl}} is replaced in a body, not in a
 * subject); the renderer cannot disagree with itself. Strict: anything left between double braces is reported, and so is
 * an unclosed "{{" (it also reaches the lead as typed).
 */
export function unrenderedTokens(template: string, where: 'subject' | 'body' | 'text'): string[] {
  if (!template || typeof template !== 'string') return [];
  let rendered = substituteVariables(template, {});
  if (where === 'body') rendered = rendered.replace(/\{\{unsubscribe(?:Url|_url)\}\}/gi, PROBE_UNSUBSCRIBE_URL);
  const found = new Set<string>();
  const balanced = /\{\{[^{}]*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = balanced.exec(rendered)) !== null) found.add(m[0].length > 80 ? `${m[0].slice(0, 77)}...` : m[0]);
  // A stray "{{" (an unclosed token) is reported too. A stray "}}" is not: minified CSS in an email body ends nested
  // rules with "}}" (@media(...){.a{color:red}}), so judging it would refuse ordinary HTML.
  const rest = rendered.replace(balanced, '');
  const at = rest.indexOf('{{');
  if (at >= 0) found.add(rest.slice(at, at + 40).replace(/\s+/g, ' '));
  return Array.from(found);
}

/** The minimal step shape the check reads (dripSequenceDb.SequenceStep, or a step from a request body). */
export interface VariableCheckedStep {
  channel?: unknown;
  subject?: unknown;
  bodyHtml?: unknown;
  messageText?: unknown;
}

/**
 * ENG-3401: the tokens in one step that the worker would send as literal text. Only the fields the worker renders for
 * the step's channel are read (normalised the same way as dripSequenceWorker): subject + body for an email step, the
 * message for a LinkedIn step. A leftover field of the other channel is never sent, so it is not judged.
 */
export function unsupportedVariablesInStep(step: VariableCheckedStep | null | undefined): string[] {
  if (!step || typeof step !== 'object') return [];
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const channel = String(step.channel ?? 'email').trim().toLowerCase();
  if (channel === 'linkedin') return unrenderedTokens(text(step.messageText), 'text');
  return Array.from(new Set([
    ...unrenderedTokens(text(step.subject), 'subject'),
    ...unrenderedTokens(text(step.bodyHtml), 'body'),
  ]));
}

/** ENG-3401: every token, across all steps, that would reach a recipient as literal text (deduplicated, in order). */
export function unsupportedVariablesInSteps(steps: unknown): string[] {
  if (!Array.isArray(steps)) return [];
  const found = new Set<string>();
  for (const step of steps) for (const t of unsupportedVariablesInStep(step as VariableCheckedStep)) found.add(t);
  return Array.from(found);
}

/** ENG-3401: the 422 body every route returns when a sequence holds tokens the worker would send as literal text. */
export function unsupportedVariablesError(tokens: string[], action: string): {
  error: 'unsupported_variables'; code: 'unsupported_variables'; message: string; unsupported: string[]; supported: readonly string[];
} {
  return {
    error: 'unsupported_variables',
    code: 'unsupported_variables',
    message:
      `Cannot ${action}: the sequence contains ${tokens.length === 1 ? 'a merge variable' : 'merge variables'} that would be sent to leads as literal text: ` +
      `${tokens.join(', ')}. Replace or remove ${tokens.length === 1 ? 'it' : 'them'}. Supported: ${SUPPORTED_VARIABLE_SPELLINGS.join(', ')}.`,
    unsupported: tokens,
    supported: SUPPORTED_VARIABLE_SPELLINGS,
  };
}

const escapeForRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** {{field}}, {{alias}} or {{customFields.name}}. A name never runs into the next token, so a long run of unclosed ones costs linear time. */
const MERGE_TOKEN = new RegExp(
  `\\{\\{(?:(${STANDARD_FIELDS.map(escapeForRegExp).join('|')})|(${Object.keys(VARIABLE_ALIASES).map(escapeForRegExp).join('|')})|customFields\\.((?:(?!\\{\\{customFields\\.)[^}])+))\\}\\}`,
  'g',
);

export interface SubstituteOptions {
  /**
   * ENG-3261, LinkedIn notes: each value on one line, without control characters; a standard field (name, company, title and the like) at most this many
   * characters. A custom field is not capped: it is bounded by the limit of the whole text, which the caller checks after merging.
   */
  valueMaxChars?: number;
  /** Told of each standard-field value longer than `valueMaxChars`, so the caller can refuse the text rather than send a value cut short. */
  onValueTooLong?: (value: string) => void;
}

/**
 * One pass over the template: a value is put in as it is written. It is never read as a merge field itself, and `$&` or `$'` in a name stay literal.
 */
export function substituteVariables(template: string, lead: Record<string, any>, options: SubstituteOptions = {}): string {
  if (!template) return template;
  const shown = (value: unknown, capped = true): string => {
    if (value == null) return '';
    const text = String(value);
    if (!options.valueMaxChars) return text;
    const oneLine = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!capped) return oneLine;
    const chars = Array.from(oneLine);
    if (chars.length > options.valueMaxChars) options.onValueTooLong?.(oneLine);
    return chars.slice(0, options.valueMaxChars).join('').trim();
  };
  return template.replace(MERGE_TOKEN, (_token, field?: string, alias?: string, custom?: string) => {
    if (field) return shown(lead[field]);
    if (alias) return shown(lead[VARIABLE_ALIASES[alias]]);
    const customFields = lead.customFields;
    if (!customFields || typeof customFields !== 'object' || !((custom as string) in customFields)) return '';
    const value = customFields[custom as string];
    return options.valueMaxChars ? shown(value, false) : String(value); // as before: a field that is there but empty reads as written
  });
}
