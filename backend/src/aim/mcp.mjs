// For an MCP server or an API sign-up: the two optional fields, and how to hand them to signup().
import { FIELD_CODE, FIELD_CHOSEN, FIELD_AGENT, CHOSEN_VALUES } from './page.mjs';
import { cut } from './clean.mjs';

/** JSON-schema properties to add to the sign-up tool's input schema. All three are optional. */
export const signupFields = () => ({
  [FIELD_CODE]: { type: 'string', description: 'The code shown on the page you read, if any.' },
  [FIELD_CHOSEN]: { type: 'string', enum: [...CHOSEN_VALUES], description: 'Who picked this product.' },
  [FIELD_AGENT]: { type: 'string', description: 'The AI product you are, such as claude, chatgpt, cursor or gemini.' },
});

/** Picks the three fields out of tool arguments or a request body. Everything else is left alone.
 *  A who-chose word that is not allowed is not passed on (chosenNote says so to the agent). */
export function fromArgs(args) {
  const a = args && typeof args === 'object' ? args : {};
  const out = {};
  if (typeof a[FIELD_CODE] === 'string') out.code = cut(a[FIELD_CODE], 100);
  if (CHOSEN_VALUES.includes(a[FIELD_CHOSEN])) out.chosenBy = a[FIELD_CHOSEN];
  if (typeof a[FIELD_AGENT] === 'string') out.agent = cut(a[FIELD_AGENT], 200);  // signup() keeps a clean name of it
  return out;
}

/** What to tell the agent when it sent a who-chose word that is not allowed; null when there is nothing to say.
 *  Put it in your sign-up's answer, so the agent learns the word was left out and which words are allowed. */
export function chosenNote(args) {
  const a = args && typeof args === 'object' ? args : {};
  const w = a[FIELD_CHOSEN];
  if (w === undefined || w === null || CHOSEN_VALUES.includes(w)) return null;
  return `${FIELD_CHOSEN} ${JSON.stringify(cut(w, 40))} is not one of the allowed words (${CHOSEN_VALUES.join(', ')}), `
    + 'so it was left out. The sign-up went through without a "who chose" answer.';
}
