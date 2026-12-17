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

type Step = Record<string, any> | null | undefined;

// The worker's own channel derivation (dripSequenceWorker.ts).
export const isLinkedInStep = (step: Step): boolean => String(step?.channel ?? 'email').trim().toLowerCase() === 'linkedin';
export const isInviteStep = (step: Step): boolean => isLinkedInStep(step) && step?.linkedInAction === 'invite';
const some = (steps: unknown, is: (step: Step) => boolean): boolean => Array.isArray(steps) && steps.some((s) => is(s));
export const hasLinkedInStep = (steps: unknown): boolean => some(steps, isLinkedInStep);
export const hasInviteStep = (steps: unknown): boolean => some(steps, isInviteStep);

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
    if (linkedInAction !== undefined && linkedInAction !== 'invite' && linkedInAction !== 'message') {
      return `${at}: the LinkedIn action is not known. Choose a LinkedIn message or a connection request.`;
    }
    if (linkedInAction !== undefined && !isLinkedInStep(step)) {
      return `${at}: only a LinkedIn step can send a LinkedIn message or a connection request. Make it a LinkedIn step again, or set it up anew as an email.`;
    }
    if (onNoteRefused !== undefined && onNoteRefused !== 'skip' && onNoteRefused !== 'send_without_note') {
      return `${at}: the choice for a refused note is not known. Choose to skip the request or to send it without the note.`;
    }
    if (onNoteRefused !== undefined && !isInviteStep(step)) {
      return `${at}: only a connection request has a choice for a refused note. Make it a connection request again, or set the step up anew.`;
    }
    if (!isInviteStep(step) || messageText === undefined || messageText === null) continue;
    if (typeof messageText !== 'string') return `${at}: the note must be text.`;
    const length = messageText.length > INVITE_NOTE_TEMPLATE_MAX_CHARS ? messageText.length : messageText.replace(/\{\{[^{}]*\}\}/g, '').trim().length;
    if (length <= INVITE_NOTE_ALWAYS_FITS_CHARS) continue;
    const limit = await noteLimit(step);
    if (length > limit) {
      return `${at}: the note is too long. It has ${length} characters, not counting merge fields, and this LinkedIn account can send at most ${limit}. Please shorten it.`;
    }
  }
  return null;
}
