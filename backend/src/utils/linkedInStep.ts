/**
 * What a LinkedIn sequence step does (ENG-3261). The step keeps `channel: 'linkedin'`; `linkedInAction: 'invite'` makes it a connection request, absent or
 * 'message' is a direct message, as before. Pure: shared by the save routes, the sequence store and the worker, so they cannot disagree.
 */
import { hasVisibleText, stripUnsafeChars } from '../services/smartleadSafeText';

/** LinkedIn's own maximum for a connection note. An account without Premium has a lower one (see getInviteCharLimitForAccount). */
export const INVITE_NOTE_MAX_CHARS = 300;
/** Every account may attach a note this long, so a shorter one needs no look at the account. */
const INVITE_NOTE_ALWAYS_FITS_CHARS = 200;
/** Longest note template that is even looked at: merge fields make a template longer than what is sent. */
const INVITE_NOTE_TEMPLATE_MAX_CHARS = 2000;
/**
 * The longest LinkedIn message a step may be saved with, in a sequence with a connection request. Not a documented number: Unipile's reference for sending a
 * message names only an error for it (`errors/too_many_characters`, "The provided content exceeds the character limit"), and LinkedIn's help gives limits
 * for InMail (1,900 or 2,000) and ads (8,000) but not for a message between members; 8,000 is the figure commonly given for one. A message LinkedIn still
 * refuses as too long holds the step (see linkedInMessageRefusal).
 */
export const LINKEDIN_MESSAGE_MAX_CHARS = 8000;
const withoutMergeFields = (text: string): number => text.replace(/\{\{[^{}]*\}\}/g, '').trim().length;

type Step = Record<string, any> | null | undefined;

// The worker's own channel derivation (dripSequenceWorker.ts).
export const isLinkedInStep = (step: Step): boolean => String(step?.channel ?? 'email').trim().toLowerCase() === 'linkedin';
export const isInviteStep = (step: Step): boolean => isLinkedInStep(step) && step?.linkedInAction === 'invite';
const some = (steps: unknown, is: (step: Step) => boolean): boolean => Array.isArray(steps) && steps.some((s) => is(s));
export const hasLinkedInStep = (steps: unknown): boolean => some(steps, isLinkedInStep);
export const hasInviteStep = (steps: unknown): boolean => some(steps, isInviteStep);

/** "Not set": left out, null, or a blank string (clients built by a model often send these for options they do not use). */
export const isUnsetChoice = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const STEP_CHOICES = ['linkedInAction', 'onNoteRefused'] as const;
/**
 * The steps with every LinkedIn choice that is not set left out, so it takes its default (a message; skip the request when the note is refused) and no null
 * or blank is stored. Other values are kept as sent, for inviteStepProblem to judge. Anything that is not an array is returned as it is.
 */
export function withoutUnsetStepChoices<T>(steps: T): T {
  if (!Array.isArray(steps)) return steps;
  return steps.map((step) => {
    if (!step || typeof step !== 'object' || !STEP_CHOICES.some((k) => k in step && isUnsetChoice(step[k]))) return step;
    const kept = { ...step };
    for (const k of STEP_CHOICES) if (k in kept && isUnsetChoice(kept[k])) delete kept[k];
    return kept;
  }) as T;
}

/** True when a person would see something in this text: spaces and invisible characters alone are nothing. */
export const showsText = (text: unknown): boolean => typeof text === 'string' && hasVisibleText(stripUnsafeChars(text));

/**
 * Why these steps cannot be saved, or null. `noteLimit` is the longest note the sending account may attach to a request. A note is judged without its merge
 * fields (their values differ per lead and are judged when the step is sent): what is left is in every note, so if that is too long no note ever fits.
 */
export async function inviteStepProblem(steps: unknown, noteLimit: (step: Record<string, any>) => Promise<number>): Promise<string | null> {
  if (!Array.isArray(steps)) return null;
  for (const [i, step] of steps.entries()) {
    if (!step || typeof step !== 'object') continue;
    const at = `Step ${i + 1}`;
    const { linkedInAction, onNoteRefused, messageText } = step;
    // Not set (left out, null, blank) is the default, never a refusal; the routes and the store also leave it out of what is saved.
    if (!isUnsetChoice(linkedInAction) && linkedInAction !== 'invite' && linkedInAction !== 'message') {
      return `${at}: the LinkedIn action is not known. Choose a LinkedIn message or a connection request.`;
    }
    if (!isUnsetChoice(linkedInAction) && !isLinkedInStep(step)) {
      return `${at}: only a LinkedIn step can send a LinkedIn message or a connection request. Make it a LinkedIn step again, or set it up anew as an email.`;
    }
    if (!isUnsetChoice(onNoteRefused) && onNoteRefused !== 'skip' && onNoteRefused !== 'send_without_note') {
      return `${at}: the choice for a refused note is not known. Choose to skip the request or to send it without the note.`;
    }
    if (!isUnsetChoice(onNoteRefused) && !isInviteStep(step)) {
      return `${at}: only a connection request has a choice for a refused note. Make it a connection request again, or set the step up anew.`;
    }
    // A message in a sequence with a request (ENG-3261; a sequence with messages only is saved as before).
    if (isLinkedInStep(step) && !isInviteStep(step) && hasInviteStep(steps) && typeof messageText === 'string' && withoutMergeFields(messageText) > LINKEDIN_MESSAGE_MAX_CHARS) {
      return `${at}: the LinkedIn message is too long. It has ${withoutMergeFields(messageText)} characters, not counting merge fields, and LinkedIn takes at most ${LINKEDIN_MESSAGE_MAX_CHARS}. Please shorten it.`;
    }
    if (!isInviteStep(step) || messageText === undefined || messageText === null) continue;
    if (typeof messageText !== 'string') return `${at}: the note must be text.`;
    const length = messageText.length > INVITE_NOTE_TEMPLATE_MAX_CHARS ? messageText.length : withoutMergeFields(messageText);
    if (length <= INVITE_NOTE_ALWAYS_FITS_CHARS) continue;
    const limit = await noteLimit(step);
    if (length > limit) {
      return `${at}: the note is too long. It has ${length} characters, not counting merge fields, and this LinkedIn account can send at most ${limit}. Please shorten it.`;
    }
  }
  return null;
}
