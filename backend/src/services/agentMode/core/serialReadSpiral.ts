/**
 * ENG-2863: serial-read spiral detection.
 *
 * Session 5bfb9d06 (scheduled "Daily ICP Lead Finder") hit the 40-step cap after 39
 * steps that each carried exactly ONE read-only tool call: get_leads cursor pages,
 * get_lead_details one lead at a time, then linkedin_outreach get-profile / get-company
 * one candidate at a time. Every call was unique, so neither the exact-signature guards
 * nor the ENG-2778 paging detector fired. The dispatcher already runs several tool calls
 * from one response in a single step — the model just never batched.
 *
 * This module counts consecutive steps that each issued a single read-only call and,
 * once per turn, tells the model to batch independent lookups into one response.
 */
import { isWriteToolCall } from '../../../utils/toolWriteClassification';

/** Consecutive single-read steps before the batching nudge fires. */
export const SERIAL_READ_THRESHOLD = 6;

export const SERIAL_READ_BATCH_MESSAGE =
  '[SYSTEM] Your step budget is limited and you have spent several steps in a row issuing ONE read-only lookup per step. ' +
  'When the next lookups do not depend on each other (several profiles, companies, leads, or searches), issue them ALL as ' +
  'multiple tool calls in a SINGLE response — they run together and cost one step. Skip lookups the task does not need ' +
  '(e.g. paging through a whole list when a tool already de-duplicates), and keep enough budget to finish the write and report steps.';

/**
 * ENG-3285: session 022db146 ignored the single nudge and ran 30 more one-search steps
 * (you_search_web) into the 40-step cap before its required update_lead_status write.
 * The nudge now re-fires, escalated, every further SERIAL_READ_THRESHOLD single-read
 * steps of the same unbroken streak, at most SERIAL_READ_MAX_NUDGES times per turn.
 */
export const SERIAL_READ_MAX_NUDGES = 3;

export const SERIAL_READ_ESCALATED_MESSAGE =
  '[SYSTEM WARNING] You are still issuing ONE read-only lookup per step and the step budget is running out. ' +
  'Stop researching now: finish the required writes and status updates with what you already have, batch any lookup ' +
  'that is truly still needed into a single response, then give the report.';

export interface SerialReadState {
  streak: number;
  nudged: boolean;
  nudges: number;
}

export function createSerialReadState(): SerialReadState {
  return { streak: 0, nudged: false, nudges: 0 };
}

/**
 * Record one step's tool calls (OpenAI shape: { function: { name, arguments } }).
 * Returns true on the step the streak reaches `threshold`, and again (ENG-3285) every
 * further `threshold` steps of the same streak, up to SERIAL_READ_MAX_NUDGES per turn.
 * Any step with zero, several, or a write call resets the streak.
 */
export function recordSerialReadStep(
  state: SerialReadState,
  toolCalls: any[] | null | undefined,
  threshold: number = SERIAL_READ_THRESHOLD,
): boolean {
  const calls = toolCalls ?? [];
  const single = calls.length === 1 ? calls[0] : null;
  const isSingleRead =
    !!single &&
    typeof single?.function?.name === 'string' &&
    !isWriteToolCall({ name: single.function.name, arguments: single.function.arguments });
  state.streak = isSingleRead ? state.streak + 1 : 0;
  if (state.streak < threshold || state.streak % threshold !== 0) return false;
  if (state.nudges >= SERIAL_READ_MAX_NUDGES) return false;
  state.nudges += 1;
  state.nudged = true;
  return true;
}

/** First nudge asks to batch; later ones (ENG-3285) tell the model to stop and write. */
export function serialReadNudgeMessage(state: SerialReadState, requiredToolsNote = ''): string {
  return state.nudges <= 1 ? SERIAL_READ_BATCH_MESSAGE : SERIAL_READ_ESCALATED_MESSAGE + requiredToolsNote;
}
