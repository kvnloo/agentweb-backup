/**
 * ENG-2840: how emma_get_session lays out a session for an outside agent.
 *
 * The public sanitiser visits an answer in order and nulls everything past its node budget. A long session spent that budget on its oldest
 * messages, so the newest ones and the fields that say whether Emma is still working came back null: exactly what a caller following a
 * long turn needs. So the state goes first, and the oldest messages are left out (and counted) instead of the newest being nulled.
 */
import { PUBLIC_NODE_BUDGET, publicNodeCount } from './publicResponseSanitizer';

/** What a caller acts on. Visited first. */
const STATE_KEYS = ['isGenerating', 'run', 'completion_confirmed', 'pendingApprovalDeck', 'pendingWorkPlanInput', 'pendingUserQuestion', 'workPlan'];
/** A session field up to this size is kept ahead of the messages; a bigger one goes after them. */
const SMALL_FIELD_NODES = 500;
/** Room for the envelope around the tool's answer. */
const NODE_MARGIN = 100;

/** A message with its text ahead of the rest, so an oversized one still shows what was said. */
function textFirst(message: unknown): unknown {
  if (!message || typeof message !== 'object') return message;
  const { role, content, timestamp, ...rest } = message as Record<string, unknown>;
  return { role, content, timestamp, ...rest };
}

export function sessionForExternalAgent(answer: Record<string, unknown>): Record<string, unknown> {
  const { messages, ...fields } = answer;
  const state: Record<string, unknown> = {};
  for (const key of STATE_KEYS) if (key in fields) state[key] = fields[key];
  const small: Record<string, unknown> = {};
  const large: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key in state) continue;
    (publicNodeCount(value) <= SMALL_FIELD_NODES ? small : large)[key] = value;
  }
  if (!Array.isArray(messages)) return { ...state, ...small, ...large };

  let room = PUBLIC_NODE_BUDGET - NODE_MARGIN - publicNodeCount({ ...state, ...small });
  let first = messages.length;
  while (first > 0) {
    const cost = publicNodeCount(messages[first - 1]);
    // The newest message is always kept.
    if (cost > room && first < messages.length) break;
    room -= cost;
    first -= 1;
  }
  return {
    ...state,
    ...small,
    ...(first > 0 ? { omittedEarlierMessages: first } : {}),
    messages: messages.slice(first).map(textFirst),
    ...large,
  };
}
