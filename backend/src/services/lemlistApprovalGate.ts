/**
 * Human approval for Emma's Lemlist actions that change what a customer's Lemlist does: adding contacts to a campaign (which leads to real
 * people being emailed) and changing a campaign's reply handling. Same mechanism and rules as the Smartlead gate (smartleadPushApprovalGate.ts,
 * whose attended-session check and approval lookup are reused): a one-question card worded here from live values, bound by a digest to exactly
 * what it showed, approvable only by the person in an attended chat, single use, valid for APPROVAL_TTL_MS. Pure module.
 */
import { createHash, randomBytes } from 'crypto';
import type { QuestionDeckQuestionInput } from './agentMode/core/approvalDeck';
import type { AskUserQuestionOption } from './agentMode/core/askUserQuestion';
import { APPROVE_OPTION_ID, DECLINE_OPTION_ID, cardText, checkAttended, findApproval } from './smartleadPushApprovalGate';

export { APPROVE_OPTION_ID, DECLINE_OPTION_ID, cardText, checkAttended, findApproval };

export type LemlistApprovalAction = 'push' | 'settings';

/** Card kinds starting with this are written only by this module; ask_user_question refuses them and only a person may approve them. */
export const LEMLIST_APPROVAL_KIND_PREFIX = 'lemlist_approval:';
export const LEMLIST_CONSUMED_KEY_PREFIX = 'lemlist:';

const sha = (material: unknown): string => createHash('sha256').update(JSON.stringify(material)).digest('hex');

export function computePushDigest(input: {
  userId: string; sessionId: string; listId: string; campaignId: string; campaignStatus: string; fingerprint: string; cohort: number;
  includeUnverified: boolean; requiresActiveConfirmation: boolean; requiresUnsubscribeAcknowledgement: boolean;
  requiresBlankAcknowledgement: boolean; warnings: string[]; launchWait?: string;
}): string {
  return sha({ v: 1, action: 'push', ...input });
}

export function computeSettingsDigest(input: { userId: string; sessionId: string; accountId: string; campaignId: string; campaignProgress?: string; disableOutOfOffice?: boolean }): string {
  return sha({ v: 1, action: 'settings', userId: input.userId, sessionId: input.sessionId, accountId: input.accountId, campaignId: input.campaignId, campaignProgress: input.campaignProgress ?? null, disableOutOfOffice: input.disableOutOfOffice ?? null });
}

export const approvalKindPrefix = (action: LemlistApprovalAction, digest: string): string => `${LEMLIST_APPROVAL_KIND_PREFIX}${action}:${digest}:`;
export const newApprovalKind = (action: LemlistApprovalAction, digest: string): string => approvalKindPrefix(action, digest) + randomBytes(8).toString('hex');
export const consumedKeyOf = (kind: string): string => `${LEMLIST_CONSUMED_KEY_PREFIX}${kind}`;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Why contacts of the list are left out, in words (a missing field has its own sentence on the card). */
const SKIP_WORDS: Record<string, string> = {
  no_email: 'with no email address',
  invalid_email: 'with an email address that is not valid',
  do_not_contact: 'marked do-not-contact or opted out',
  replied: 'who replied to one of your outreach emails, so they get no more automated outreach',
  undeliverable: 'with an undeliverable email address',
  unverified: 'with an email address that is not verified',
  already_pushed: 'already added to this campaign',
  duplicate: 'repeating an address already counted',
  unsafe_text: 'with text in a field that cannot safely go into an email',
};
const MISSING = 'missing_';

export function buildPushQuestion(input: {
  kind: string; listName: string; campaignName: string; campaignStatus: string; cohort: number; eligible: number; listTotal: number;
  includeUnverified: boolean; requiresActiveConfirmation: boolean; requiresUnsubscribeAcknowledgement: boolean; connection: { name: string; shared: boolean };
  /** The preview's counts of contacts left out, by reason. */
  skipped?: Partial<Record<string, number>>;
  /** Everything the preview warns about, said on the card in the same words. */
  warnings?: string[];
  requiresBlankAcknowledgement?: boolean;
  /** Added contacts may wait in Lemlist until someone launches them: auto-launch off, on for checked contacts only, or its setting not read. */
  launchWait?: 'all' | 'some' | 'unknown';
}): QuestionDeckQuestionInput {
  const account = input.connection.shared ? `a teammate's shared Lemlist account "${cardText(input.connection.name)}"` : `your Lemlist account "${cardText(input.connection.name)}"`;
  const parts = [
    `Add ${plural(input.cohort, 'contact')} from "${cardText(input.listName)}" to the Lemlist campaign "${cardText(input.campaignName)}" in ${account}?`,
    `Lemlist sends the emails, from that account's own mailboxes and with the campaign's own sequence; AgentWeb only adds the contacts. ${input.eligible.toLocaleString('en-US')} of ${input.listTotal.toLocaleString('en-US')} contacts in the list can be added${input.cohort < input.eligible ? `, and this adds ${input.cohort.toLocaleString('en-US')} of them` : ''}.`,
  ];
  parts.push('Any this push finds already in another Lemlist campaign are skipped, and AgentWeb then stops emailing them from this list.');
  const skipped = Object.entries(input.skipped ?? {}).map(([reason, count]) => ({ reason, count: Number(count) })).filter(s => s.count > 0);
  for (const s of skipped.filter(x => x.reason.startsWith(MISSING))) {
    const field = cardText(s.reason.slice(MISSING.length), 30);
    parts.push(`${plural(s.count, 'contact')} ${s.count === 1 ? 'is' : 'are'} left out because ${s.count === 1 ? 'it has' : 'they have'} no ${field} and the campaign's emails use {{${field}}} (the email would show an empty gap there).`);
  }
  const others = skipped.filter(x => !x.reason.startsWith(MISSING));
  if (others.length) parts.push(`Left out of this list: ${others.map(s => `${s.count.toLocaleString('en-US')} ${SKIP_WORDS[s.reason] ?? cardText(s.reason, 30)}`).join(', ')}.`);
  if (input.includeUnverified) parts.push('This includes contacts whose email address is not verified.');
  if (input.requiresActiveConfirmation) {
    if (input.launchWait === 'all') parts.push('This campaign is running, but its auto-launch is off: the contacts you add wait in Lemlist, unsent, until someone launches them there.');
    else if (input.launchWait === 'some') parts.push('This campaign is running, but its auto-launch only takes contacts whose email Lemlist has checked: the ones you add may wait, unsent, until someone launches them there.');
    else if (input.launchWait === 'unknown') parts.push('This campaign is running: added contacts may be emailed right away. If its auto-launch is off in Lemlist, they wait, unsent, until someone launches them there.');
    else parts.push(`This campaign is ALREADY SENDING (${cardText(input.campaignStatus, 20).toLowerCase()}): contacts start receiving email as soon as they are added.`);
  }
  if (input.requiresUnsubscribeAcknowledgement) parts.push(`These emails have NO UNSUBSCRIBE LINK${input.launchWait ? '' : ', and the campaign is already sending'}: recipients get them with no way to opt out. Approving accepts that. Declining and turning the unsubscribe link on in Lemlist first is safer.`);
  for (const warning of input.warnings ?? []) parts.push(`Warning: ${cardText(warning, 700)}`);
  if (input.requiresBlankAcknowledgement) parts.push('Approving accepts that these emails may go out with an EMPTY GAP where a value is missing. Declining and fixing the campaign in Lemlist first is safer.');
  parts.push('By approving you confirm that you have a lawful basis to email these contacts.');
  const options: AskUserQuestionOption[] = [
    { id: DECLINE_OPTION_ID, label: 'Decline', consequence: 'Nothing is added to Lemlist.', recommended: true, why: 'Nothing is sent unless you approve.' },
    { id: APPROVE_OPTION_ID, label: `Add ${plural(input.cohort, 'contact')}`, consequence: `Adds ${plural(input.cohort, 'contact')} to the campaign now.` },
  ];
  return { question: parts.join(' '), options, allowEmmaDecide: false, kind: input.kind, immutable: true };
}

const PROGRESS_WORDS: Record<string, string> = {
  stop: 'stop the contact in this campaign',
  pause: 'pause the contact in this campaign',
  continue: 'keep sending the rest of the sequence',
};

export function buildSettingsQuestion(input: { kind: string; campaignName: string; campaignProgress?: string; disableOutOfOffice?: boolean; current: { campaignProgress?: string; disableOutOfOffice?: boolean }; connection: { name: string; shared: boolean } }): QuestionDeckQuestionInput {
  const changes: string[] = [];
  if (input.campaignProgress !== undefined) {
    changes.push(`when a contact replies, ${PROGRESS_WORDS[input.campaignProgress] ?? cardText(input.campaignProgress, 20)} (now: ${input.current.campaignProgress ? PROGRESS_WORDS[input.current.campaignProgress] ?? cardText(input.current.campaignProgress, 20) : 'unknown'})`);
  }
  if (input.disableOutOfOffice !== undefined) {
    changes.push(`${input.disableOutOfOffice ? 'turn OFF' : 'turn on'} Lemlist's out-of-office detection${input.disableOutOfOffice ? ', so an out-of-office reply counts as a reply' : ', so an out-of-office reply does not count as a reply'}`);
  }
  // Which Lemlist account is changed, as on the push card: a teammate's shared account is said to be one.
  const account = input.connection.shared ? `a teammate's shared Lemlist account "${cardText(input.connection.name)}"` : `your Lemlist account "${cardText(input.connection.name)}"`;
  const question = `Change the Lemlist campaign "${cardText(input.campaignName)}" in ${account} to ${changes.join(', and ')}? This changes the campaign in Lemlist for every contact in it.`;
  const options: AskUserQuestionOption[] = [
    { id: DECLINE_OPTION_ID, label: 'Decline', consequence: 'The campaign is not changed.', recommended: true, why: 'Nothing changes unless you approve.' },
    { id: APPROVE_OPTION_ID, label: 'Change the campaign', consequence: 'Updates the campaign settings in Lemlist now.' },
  ];
  return { question, options, allowEmmaDecide: false, kind: input.kind, immutable: true };
}
