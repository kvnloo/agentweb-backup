/**
 * The tracking code a sign-up arrives with: an opaque token that says which link or agent sent the visitor.
 *
 * The callers (registration, Google sign-in, the OAuth consent redirect) only carry it from one place to the next: they never look
 * inside it. Whether it is genuine, and what it means, is for the sink that reports the sign-up (see signupAttributionService.ts), so a
 * change to the code's format is a change to that sink and nothing else.
 */

/**
 * The query and body parameter that carries the code. It is part of links and agent instructions already in use (and of the customer
 * portal), so the name is fixed; everything else in the backend calls the value a tracking code.
 */
export const TRACKING_CODE_PARAM = 'aim_code';

/** The query parameter that carries the AI product that sent the visitor (its cookie on the website has the same name). */
export const AI_SOURCE_PARAM = 'aim_from';
/** One lower-case word such as "chatgpt". Whether it is a product the service knows is for the sink. */
export const safeAiSource = (value: unknown): string | undefined => (typeof value === 'string' && /^[a-z]{2,10}$/.test(value) ? value : undefined);
/** The AI product on an MCP URL (the RFC 8707 `resource`), or undefined. */
export function aiSourceFromResource(resource: unknown): string | undefined {
  if (typeof resource !== 'string') return undefined;
  try {
    return safeAiSource(new URL(resource).searchParams.get(AI_SOURCE_PARAM) ?? undefined);
  } catch {
    return undefined;
  }
}

/** The parameter that carries who picked the product, as the agent says it. A device setup's older name for it is `chose`. */
export const CHOICE_PARAM = 'aim_chosen_by';
/** The words agents are asked for (the agent pages use the longer ones), and the word kept for each. */
const CHOICES = new Map([
  ['user_named', 'user_named'],
  ['searched', 'searched'],
  ['chose_from_search', 'searched'],
  ['memory', 'memory'],
  ['chose_from_memory', 'memory'],
  ['in_project', 'in_project'],
  ['already_in_project', 'in_project'],
  ['unsure', 'unsure'],
]);
/** The kept word (one of SIGNUP_CHOICES, journeyAttribution.ts), or undefined for anything that is not an allowed answer. */
export const safeChoice = (value: unknown): string | undefined => (typeof value === 'string' ? CHOICES.get(value) : undefined);
/** The answer on an MCP URL (the RFC 8707 `resource`), or undefined. */
export function choiceFromResource(resource: unknown): string | undefined {
  if (typeof resource !== 'string') return undefined;
  try {
    return safeChoice(new URL(resource).searchParams.get(CHOICE_PARAM));
  } catch {
    return undefined;
  }
}

/** Longest code accepted, so a visitor cannot make us carry a long value through redirects and OAuth state. */
const MAX_LENGTH = 200;
/** Letters, digits, dot, dash, underscore: safe in a URL, a cookie and the OAuth state (whose separator, `~`, is not in it). */
const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/;

/** The code if it is a safe token, otherwise undefined. This says nothing about whether the code is genuine. */
export function safeTrackingCode(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_LENGTH && SAFE_TOKEN.test(value) ? value : undefined;
}
