/**
 * Argument checks and result shapes shared by every Lemlist tool: Emma's (emma/lemlistTools.ts), the MCP tools (mcp/server/lemlistTools.ts)
 * and the REST routes (routes/lemlist.ts). One copy, so all validate the same way, and none ever hands the signed preview token to a model.
 */
import { idArg } from './smartleadPushToolShared';
import { LEMLIST_ID } from './lemlistService';
import { lemlistDisplayName } from './lemlistResult';

export { idArg };

export const BAD_ARGS = 'Invalid Lemlist arguments';

/** The arguments as an object with only the allowed keys; a null value counts as not given (models send null for omitted optionals). */
export function onlyKeys(args: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new Error(BAD_ARGS);
  const entries = Object.entries(args).filter(([, v]) => v !== null);
  if (entries.some(([k]) => !allowed.includes(k))) throw new Error(BAD_ARGS);
  return Object.fromEntries(entries);
}

export function lemlistCampaignArg(value: unknown): string {
  if (typeof value !== 'string' || !LEMLIST_ID.test(value) || !value.startsWith('cam_')) throw new Error('campaignId must be a Lemlist campaign id such as cam_AbC123 (from list_lemlist_campaigns)');
  return value;
}

export function optionalAccountId(value: unknown): string | undefined {
  return value === undefined ? undefined : idArg(value, 'accountId');
}

/** A service refusal becomes the tool's error, with the message written for the user. */
export function unwrapLemlist<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (result.ok) return result as Extract<T, { ok: true }>;
  const f = result as unknown as { message?: string; code?: string; details?: unknown };
  const choices = Array.isArray(f.details) ? (f.details as Array<{ accountId?: string; accountName?: string; shared?: boolean }>).filter(c => typeof c?.accountId === 'string') : [];
  const suffix = choices.length ? ` Available connections: ${choices.map(c => `${c.accountId}${c.accountName ? ` (${lemlistDisplayName(c.accountName)})` : ''}${c.shared ? ', shared by a teammate' : ''}`).join('; ')}. Call again with accountId set to one of them.` : '';
  throw new Error(`${f.message || f.code || 'The Lemlist request failed'}${suffix}`);
}

export interface LemlistPushArgs {
  listId: string;
  campaignId: string;
  accountId?: string;
  includeUnverified: boolean;
  cohort?: number;
}

export const LEMLIST_PUSH_KEYS = ['listId', 'campaignId', 'accountId', 'includeUnverified', 'cohort', 'confirm'] as const;

export function lemlistPushArgs(args: unknown): LemlistPushArgs {
  const a = onlyKeys(args, LEMLIST_PUSH_KEYS);
  if (a.includeUnverified !== undefined && typeof a.includeUnverified !== 'boolean') throw new Error('includeUnverified must be true or false');
  if (a.cohort !== undefined && (typeof a.cohort !== 'number' || !Number.isSafeInteger(a.cohort) || a.cohort < 1)) throw new Error('cohort must be a positive whole number');
  return {
    listId: idArg(a.listId, 'listId'),
    campaignId: lemlistCampaignArg(a.campaignId),
    ...(a.accountId !== undefined ? { accountId: idArg(a.accountId, 'accountId') } : {}),
    includeUnverified: a.includeUnverified === true,
    ...(a.cohort !== undefined ? { cohort: a.cohort as number } : {}),
  };
}

export interface ReplySettingsChange {
  campaignProgress?: 'continue' | 'pause' | 'stop';
  disableOutOfOffice?: boolean;
}

export function replySettingsChangeArg(a: Record<string, unknown>): ReplySettingsChange {
  const out: ReplySettingsChange = {};
  if (a.campaignProgress !== undefined) {
    if (a.campaignProgress !== 'continue' && a.campaignProgress !== 'pause' && a.campaignProgress !== 'stop') throw new Error('campaignProgress must be continue, pause or stop');
    out.campaignProgress = a.campaignProgress;
  }
  if (a.disableOutOfOffice !== undefined) {
    if (typeof a.disableOutOfOffice !== 'boolean') throw new Error('disableOutOfOffice must be true or false');
    out.disableOutOfOffice = a.disableOutOfOffice;
  }
  if (out.campaignProgress === undefined && out.disableOutOfOffice === undefined) throw new Error('Give campaignProgress and/or disableOutOfOffice');
  return out;
}

/** For the model, so it never tells the user that added contacts are being emailed when they wait in Lemlist. */
export const LAUNCH_NOTES = {
  all: "Auto-launch is off in Lemlist: added contacts are NOT emailed until someone launches them there. Say so.",
  some: "Lemlist auto-launch only takes contacts with a checked email: added contacts may wait, unsent, until someone launches them there. Say so.",
  unknown: "Lemlist's auto-launch setting could not be read: added contacts may wait, unsent, until someone launches them there. Do not promise they are being emailed.",
};

/** What a model is told about a preview: numbers and findings, never the signed token. */
export function lemlistPreviewSummary(p: any) {
  return {
    campaign: p.campaign,
    lemlistAccount: p.connection,
    list: p.list,
    cohort: p.cohort,
    blocks: p.blocks,
    warnings: p.warnings,
    notes: p.notes,
    sequence: p.sequence,
    replySettings: p.replySettings,
    campaignAlreadySending: p.requiresActiveConfirmation === true,
    ...(p.launchWait ? { launchNote: LAUNCH_NOTES[p.launchWait as keyof typeof LAUNCH_NOTES] } : {}),
    sendingWithNoUnsubscribeLink: p.requiresUnsubscribeAcknowledgement === true,
    emailsMayRenderBlank: p.requiresBlankAcknowledgement === true,
    canStart: p.canStart === true,
  };
}
