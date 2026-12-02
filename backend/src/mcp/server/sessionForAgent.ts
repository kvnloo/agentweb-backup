/**
 * ENG-2840: how emma_get_session lays out a session for an outside agent.
 *
 * The public sanitiser visits an answer in order and nulls everything past its node budget. A long session spent that budget on its oldest
 * messages, so the newest ones and the fields that say whether Emma is still working came back null: exactly what a caller following a
 * long turn needs. So the state goes first and the budget is spent from the newest message back: a message too big to fit whole keeps its
 * text and drops its details, and only what does not fit even so (the oldest) is left out and counted.
 */
import { PUBLIC_NODE_BUDGET, publicNodeCount } from './publicResponseSanitizer';

/** What a caller acts on. Visited first. */
const STATE_KEYS = ['isGenerating', 'run', 'completion_confirmed', 'pendingApprovalDeck', 'pendingWorkPlanInput', 'pendingUserQuestion', 'workPlan'];
/** A session field up to this size is kept ahead of the messages; a bigger one goes after them. */
const SMALL_FIELD_NODES = 500;
/** Room for the envelope around the tool's answer. */
const NODE_MARGIN = 100;

/** What was said, without the details (tool results and the like), and a note that they were left off. */
function textOnly(message: unknown): unknown {
  if (!message || typeof message !== 'object') return message;
  const { role, content, timestamp } = message as Record<string, unknown>;
  return { role, content, timestamp, detailsOmitted: true };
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
  const kept: unknown[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    let message: unknown = messages[index];
    let cost = publicNodeCount(message);
    if (cost > room) {
      message = textOnly(message);
      cost = publicNodeCount(message);
      // The newest message is always kept.
      if (cost > room && kept.length > 0) break;
    }
    room -= cost;
    kept.unshift(message);
  }
  const omitted = messages.length - kept.length;
  return {
    ...state,
    ...small,
    ...(omitted > 0 ? { omittedEarlierMessages: omitted } : {}),
    messages: kept,
    ...large,
  };
}
