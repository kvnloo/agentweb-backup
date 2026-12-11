import { lemlistEnv } from "./lemlistSettings";

/**
 * The two switches of the Lemlist integration. Both are read on every call and are OFF unless set to exactly "true", from the settings
 * secret or the environment (see lemlistSettings.ts).
 *
 * LEMLIST_INTEGRATION_ENABLED: the whole integration (routes answer 404, Emma and MCP tools refuse, the poll does nothing). Off by default:
 * the integration ships dark and is turned on per environment.
 *
 * LEMLIST_PUSH_ENABLED: the kill switch for adding contacts to a customer's Lemlist campaign, the one action that leads to email being sent.
 * Like SMARTLEAD_PUSH_ENABLED it does NOT stop opt-outs, bounces or the stop-on-reply: those only ever reduce email, so they keep working
 * whenever the integration itself is on.
 */
export const lemlistEnabled = (env: Record<string, string | undefined> = lemlistEnv()): boolean => env.LEMLIST_INTEGRATION_ENABLED === "true";

export const lemlistPushEnabled = (env: Record<string, string | undefined> = lemlistEnv()): boolean => lemlistEnabled(env) && env.LEMLIST_PUSH_ENABLED === "true";

export const LEMLIST_DISABLED_MESSAGE = "The Lemlist integration is not enabled for this workspace.";

/**
 * Emma's eight Lemlist tools (emma/lemlistTools.ts). They are listed with the other foundation tools, but the model is offered them only while the
 * integration flag is on: AgentModeService.buildSkillContext and getFilteredTools drop them otherwise, so a deployment where the integration ships
 * dark shows the model nothing about Lemlist. Each tool also refuses on its own while the flag is off (defence in depth).
 */
export const LEMLIST_EMMA_TOOL_NAMES: ReadonlyArray<string> = [
  "list_lemlist_campaigns",
  "get_lemlist_campaign_sequence",
  "list_lemlist_senders",
  "get_lemlist_campaign_stats",
  "get_lemlist_campaign_reply_settings",
  "update_lemlist_campaign_reply_settings",
  "preview_lemlist_push",
  "start_lemlist_push",
];

const LEMLIST_EMMA_TOOL_SET: ReadonlySet<string> = new Set(LEMLIST_EMMA_TOOL_NAMES);

/** True for the name of one of Emma's Lemlist tools. */
export const isLemlistEmmaTool = (name: unknown): boolean => typeof name === "string" && LEMLIST_EMMA_TOOL_SET.has(name);

/**
 * A change to a campaign's reply handling that makes Lemlist keep emailing a contact who replied, or count an out-of-office as a reply: `continue` (instead of
 * stop or pause) and turning Lemlist's out-of-office detection OFF. Anything else (stop, pause, detection on) only ever reduces email.
 * LEMLIST_PUSH_ENABLED is the kill switch for the actions that lead to more email being sent, so these changes need it too; a protective change must NEVER be
 * blocked by it: the owner's stop-on-reply has to stay possible while pushes are switched off.
 */
export const isLooseningReplyChange = (change: { campaignProgress?: string; disableOutOfOffice?: boolean }): boolean =>
  change.campaignProgress === "continue" || change.disableOutOfOffice === true;

export const LEMLIST_LOOSENING_BLOCKED_MESSAGE = "Changing a campaign so that contacts who reply keep being emailed, or so that out-of-office replies count as replies, is switched off right now (Lemlist sending is paused). Making replies stop a contact is still allowed. Nothing was changed.";
