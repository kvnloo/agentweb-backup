/**
 * ENG-3134 — every Zoma tool response ends with one actionable next step, and nothing an agent
 * relays sends the user to the AgentWeb (Emma) app.
 *
 * Pure: no I/O. Applied at the MCP transport (routes/metaToolkit.ts) so every tool — Meta,
 * Google, Zoma — gets it without each handler re-implementing it. zoma_status already carries
 * its own next step (setup order), so it is passed through; the friend path ("just a friend")
 * gets nothing appended — its whole answer is the thank-you.
 */
import { ZOMA_NOT_INTERESTED_MESSAGE } from './zomaAdsExperience';
import { limitedChangeNextStep, retryNextStep, type RetryMarker } from './zomaRetryable';
import { googleToolkitEnabled } from './zomaToolDefinitions';
import { scheduleNoticeText, type ScheduleNotice } from './zomaReportSchedule';
import { isFeedRuleDeleteRefusal, isZomaUnavailableRefusal } from './zomaUnavailableTools';
import { isMetaCatalogReconnectRefusal } from './zomaCatalogAccess';
import { classifyMetaReadFailure } from '../utils/metaReadErrorClass';

/** Shared Meta refusals (also used by the Emma app) name the Emma settings screen; Zoma users never see it. */
const EMMA_RECONNECT = /under Settings -> ?Connected accounts/g;
const ZOMA_RECONNECT = 'with a fresh Zoma connect link (call zoma_status)';

export function toZomaVoice(text: string): string {
  return text.replace(EMMA_RECONNECT, ZOMA_RECONNECT);
}

const SETUP_NEXT = 'Call zoma_status: it returns the exact fix (with a link if one is needed), then retry this call.';
/** Meta rejected the request itself: zoma_status reports "all set" here, so pointing at it is a dead end. */
const META_FIX_NEXT =
  "Meta rejected a value in this request; the setup is not the problem. Read Meta's error_user_title / error_user_msg and the code / subcode in the error above, " +
  'correct the field they name (ads_get_errors explains a code), then preview the corrected call again. Do not retry it unchanged.';
/** A Meta-side permission/role: no field fixes it and zoma_status (which checks only ads_management) answers "All set". */
const META_PERMISSION_NEXT =
  'Meta refused this for a permission on its side; there is no field in this request to correct, and zoma_status will not show it (it only checks the ads_management connection). ' +
  'Tell the user which permission or object Meta names in the error above: it has to be granted in Meta, e.g. access to that business, ad account or Page in Meta Business settings. Do not retry until it is granted.';
const OTHER_NEXT = 'Fix what the error above names, then retry once. Only if it names a connection, permission or payment problem, call zoma_status for the fix.';

/** Meta's invalid / expired token: a reconnect, so a setup problem even when Meta words it as a request error. */
const META_TOKEN_ERROR = /\bcode (190|102)\b|error validating access token|session has expired/i;
/** A Graph error from Meta itself, including its permission codes (10, 2xx). ENG-3665: "Permissions error" is Meta's text for code 200. */
const META_GRAPH_ERROR = /\(#\d+\)|OAuthException|\bcode (10|2\d\d)\b|\bPermissions error\b/i;
/**
 * Within a Meta error, a permission refusal. ads_management is the one zoma_status checks (a
 * reconnect fixes it); any other ("(#200) Requires business_management permission", "(#10) ...")
 * names a role or asset grant on the Meta side that zoma_status cannot see.
 */
const META_PERMISSION_ERROR = /permission|\(#(10|2\d\d)\)|\bcode (10|2\d\d)\b/i;
const ADS_MANAGEMENT = /\bads_management\b/i;
/**
 * ENG-3671: Meta's one text for an ID it can't load, whether the ID is wrong or the login has no access to it. The
 * ID is a field the agent chose, so it is the first thing to correct. An ad account (act_...) comes from the connection.
 */
const META_UNKNOWN_OBJECT = /\bObject with ID '?(act_)?[^\s']*'? does not exist, cannot be loaded due to missing permissions/i;
/** Meta (or our own pre-validation) refused the request's content. */
const META_VALIDATION = /Invalid parameter|Meta refused|PARAM_VALIDATION_ERROR|subcode \d+|\(code \d+|\bcode 100\b|error_user_msg|fbtrace_id/i;
/** Meta's texts for a temporary problem, and ours for an answer that gave no reason. */
const META_TEMPORARY_TEXT =
  /unexpected error has occurred|unknown error (has )?occurred|temporarily unavailable|no response was received|Meta's answer could not be read|Meta request failed/i;
/** No value in the request is wrong: Meta's code says so (1, 2, rate limits); without a code, the text does. */
function isTemporaryMetaError(message: string): boolean {
  const code = /\((?:#|code )(\d+)/i.exec(message)?.[1];
  return code ? classifyMetaReadFailure({ code }).kind === 'transient' : META_TEMPORARY_TEXT.test(message);
}
/** Connection / auth / onboarding: the only failures zoma_status can actually fix. */
const SETUP_FAILURE =
  /no usable|not connected|\breconnect|re-connect|connect (meta|google|x|linkedin)|expired|revoked|access token|invalid token|oauth|permission|ads_management|granted scope|not ready|finish setup|sign in|log in|zoma_status/i;

/** A Databricks confirm of a spend-raising change without a valid approval code (zomaDatabricksApproval.ts). */
const DATABRICKS_APPROVAL_NEXT =
  'Call again without confirm to get a fresh preview with an approval_url, and follow its next_step: send the user that link; when they ' +
  'click Approve, Zoma makes the change itself. Then repeat the call with confirm=true and the new preview_token to get the result.';

/** ENG-3246: asset-tier Meta refusal (metaAdsScope.ts META_ADS_ASSET_ACCESS_MESSAGE). */
const META_ASSET_ACCESS_REFUSAL = /ad account itself has not granted this person access/i;
const META_ASSET_ACCESS_NEXT =
  'Tell the user whoever manages this ad account in Meta Business Settings must add them with Ads permissions. ' +
  'Do not suggest reconnecting and do not call zoma_status for a reconnect link: reconnecting cannot fix this. Retry once they confirm access was added.';

/** ENG-3226: next step after a refusal for a tool that is not available in Zoma yet. */
const UNAVAILABLE_NEXT =
  'Tell the user this is not available in Zoma yet. Do not retry it, do not call zoma_status and do not suggest reconnecting: ' +
  'nothing on their side can fix it. Offer what Zoma can do instead, such as campaign, ad set and ad reports, audiences or pixel health.';

/** meta_feed_rule_delete: Meta retired it. Deleting the feed works but is a bigger change, so only the user may choose it. */
const FEED_RULE_DELETE_NEXT =
  'Tell the user this rule cannot be removed on its own, and do not retry. Only if they ask for it, preview meta_product_feed_delete ' +
  'for the whole feed: its products stop updating until the feed is created again.';

/**
 * After a write refused for want of a Zoma plan, worded for a ChatGPT caller
 * (zomaBilling.ts DIRECTORY_PLAN_NEEDED_MESSAGE): the plan is handled outside the chat, so nothing here fixes it.
 */
const DIRECTORY_PLAN_NEEDED = /needs an active Zoma plan/i;
const DIRECTORY_PLAN_NEXT =
  'This change needs an active Zoma plan, which is managed outside this chat. Do not retry it until the user says the plan is active.';

/**
 * A message that sends the user to a browser step Zoma can see finishing: a Meta / Google / LinkedIn / X
 * connect or reconnect, or one of Zoma's own setup pages. The agent then waits in zoma_status (wait=true)
 * instead of the user coming back to say they are done.
 */
const BROWSER_STEP_LINK =
  /https:\/\/(www\.)?facebook\.com\/v[\d.]+\/dialog\/oauth|https:\/\/accounts\.google\.com\/|https:\/\/www\.linkedin\.com\/oauth\/|https:\/\/(api\.)?(x|twitter)\.com\/oauth|https:\/\/[^\s]+\/api\/(zoma|oauth)\//i;

export const ZOMA_WAIT_AFTER_LINK =
  'Before any retry: after giving the user the link, call zoma_status with wait=true. It returns as soon as they finish in the browser, so they do not need to come back and say so; retry after it returns.';

/** Meta refused because the AD ACCOUNT has no payment method (Meta's billing, not the Zoma plan). */
// Case-sensitive on Meta's own capitalisation: Zoma's write gate says "No payment method on file" (zomaOnboarding.ts),
// which is the Zoma plan's card and must keep routing to zoma_status.
const META_NO_PAYMENT_METHOD = /\bNo Payment Method\b(?! on file)|Billing and payment center/;
const META_BILLING_NEXT =
  "Tell the user Meta needs a payment method on this ad account before it can run ads (this is Meta's billing, not the Zoma plan). " +
  'They add it at https://business.facebook.com/billing_hub/payment_settings for this ad account. Then call zoma_status with wait=true, ' +
  'waiting_for=meta_payment_method and account_id set to this ad account: it returns when Meta has the payment method; then retry.';

/**
 * ENG-3574: a call the tool cannot take: an action it does not have (the list can name PREVIEW, the ad preview read),
 * confirm / preview_token on a tool without a preview, or arguments that are refused before any preview is made
 * (going live together with another change, micros, a change too large to show). A fresh change preview fixes none of them.
 */
const WRONG_CALL = new RegExp(
  [
    '\\baction must be one of\\b',
    '\\bis read-only and does not take\\b',
    '\\btakes no confirm\\b',
    '\\bdoes not accept: ',
    '\\bpreview and approval\\b',
    '\\bis not accepted by the Google Ads toolkit\\b',
    '\\bis not available to external Meta Toolkit callers\\b',
    '\\bso it is not previewed\\b',
  ].join('|'),
  'i',
);

/**
 * ENG-3594: the object (or the parent to create in) is deleted, archived, removed or has ended, so no retry can work.
 * Matched up to the end of the message: object names come earlier in it and are the user's own text.
 */
const OBJECT_GONE = new RegExp(
  [
    'is deleted and cannot be (changed|copied|archived)\\.( Nothing was sent to Meta\\.)?', // metaToolkitWrites, metaToolkitLifecycle
    'is archived\\. Meta only allows renaming or deleting it\\. Nothing was sent to Meta\\.',
    'is removed in Google Ads and cannot be changed\\. Nothing was sent\\.', // googleToolkitWrites, youtubeAdsToolkitWrites
    // linkedInAdsToolkitWrites TERMINAL
    'is (ARCHIVED|CANCELED|COMPLETED|REMOVED|PENDING_DELETION)(, so no (campaign|creative) can be added to it| and cannot be (activated|paused|edited))\\. Nothing was sent\\.',
  ].map((text) => `\\b${text}$`).join('|'),
);
const OBJECT_GONE_NEXT =
  'Do not retry this change. Tell the user what the message above says, and offer to use a different one or create a new one.';

/**
 * ENG-3960, ENG-3961: Meta or Google refused the request in the check before the preview. The same call would be refused
 * again. After a confirm (CHECKED_ON_CONFIRM), an earlier confirm may have made the change already.
 */
const REFUSED_IN_CHECK = /^(Meta|Google Ads) rejected this request when checking it: /;
export const CHECKED_ON_CONFIRM = 'This call changed nothing, but an earlier confirm may already have made this change. Look for it before trying again.';
const REFUSED_IN_CHECK_NEXT =
  'Do not repeat the same call: it would be refused again. Fix what the error names, and ask the user if that changes what they wanted. Then call again without confirm for a new preview.';
const REFUSED_ON_CONFIRM_NEXT =
  'Read the object back (GET), or list what is new, to see whether an earlier confirm already made this change. If it did, tell the user and stop. If it did not, fix what the error names, then call again without confirm for a new preview.';

/** Next step after a refused / failed call, from its message. */
export function zomaErrorNextStep(message: string, options: ZomaNextStepOptions = {}): string {
  const step = baseErrorNextStep(message, options);
  return BROWSER_STEP_LINK.test(message) && !/wait=true/.test(step) ? `${step} ${ZOMA_WAIT_AFTER_LINK}` : step;
}

function baseErrorNextStep(message: string, options: ZomaNextStepOptions): string {
  // First, because a name in the message ("PREVIEW", "Sign in") could match a pattern below.
  if (OBJECT_GONE.test(message)) return OBJECT_GONE_NEXT;
  // Before the preview_token / PREVIEW rule below: that one says to call again, and unchanged arguments would only be refused again.
  if (REFUSED_IN_CHECK.test(message)) return message.endsWith(CHECKED_ON_CONFIRM) ? REFUSED_ON_CONFIRM_NEXT : REFUSED_IN_CHECK_NEXT;
  // ENG-3226: a tool no customer can use yet (zomaUnavailableTools.ts). Its message says "permission", which
  // would otherwise route to zoma_status + retry: a dead end, since nothing on the user's side can fix it.
  if (isZomaUnavailableRefusal(message)) return UNAVAILABLE_NEXT;
  if (isFeedRuleDeleteRefusal(message)) return FEED_RULE_DELETE_NEXT;
  // ENG-3246: the ad account was never shared with this person. Reconnecting cannot fix it, and zoma_status
  // would only offer a reconnect link, so name the human who can.
  if (META_ASSET_ACCESS_REFUSAL.test(message)) return META_ASSET_ACCESS_NEXT;
  // A catalog tool on a connection that did not grant the catalog permissions (zomaCatalogAccess.ts): the fix is
  // the reconnect link in the message, not zoma_status or Meta Business settings.
  if (isMetaCatalogReconnectRefusal(message)) {
    return 'Give the user the reconnect link from this message. Then call zoma_status with wait=true: it returns when they approve product catalog access on Meta\'s screen. Then retry once.';
  }
  // Databricks stage 2: a spend-raising change confirmed without the user's approval code (zomaDatabricksApproval.ts).
  if (options.databricks && /needs the user's approval in their browser/i.test(message)) return DATABRICKS_APPROVAL_NEXT;
  if (/Multiple LinkedIn Ads accounts/i.test(message)) {
    return 'Ask the user which LinkedIn ad account to use, then retry with account_id set to it.';
  }
  if (/Multiple (Meta ad accounts|Google Ads accounts)/i.test(message)) {
    return googleToolkitEnabled()
      ? 'Ask the user which account to use, then retry with account_id (Meta) or customer_id (Google) set to it.'
      : 'Ask the user which account to use, then retry with account_id set to it.';
  }
  // LinkedIn Ads: these messages exist only while the LinkedIn flag is on, so nothing else can match them.
  if (/rate limiting this app|Too many LinkedIn Ads calls/i.test(message)) {
    return 'Wait the number of seconds in retry_after_seconds (about a minute), then try once more. Do not retry in a loop.';
  }
  if (/LinkedIn (write access is not enabled|has not enabled the Zoma app)/i.test(message)) {
    return 'Tell the user LinkedIn has not enabled this ad account for the Zoma app yet, so this cannot be done here; offer reporting (linkedin_ads_read GET_ANALYTICS) instead and do not retry.';
  }
  if (/LinkedIn Ads changes are not available yet/i.test(message)) {
    return 'Tell the user LinkedIn changes are not available yet (they need LinkedIn Standard-tier approval); offer reading and reporting with linkedin_ads_read.';
  }
  if (/LinkedIn Ads account needs to be reconnected|connection has expired or was revoked/i.test(message)) {
    return 'Tell the user their LinkedIn Ads connection needs to be reconnected; call zoma_status to see the state of the connection.';
  }
  if (DIRECTORY_PLAN_NEEDED.test(message)) return DIRECTORY_PLAN_NEXT;
  if (WRONG_CALL.test(message)) return OTHER_NEXT;
  if (/preview_token|PREVIEW/i.test(message)) {
    return 'Call again without confirm to get a fresh PREVIEW, show it to the user, and confirm only after they approve it.';
  }
  if (META_NO_PAYMENT_METHOD.test(message)) return META_BILLING_NEXT;
  if (/payment method/i.test(message)) return 'Call zoma_status to see how to add a payment method, then retry.';
  if (META_TOKEN_ERROR.test(message)) return SETUP_NEXT;
  const unknownObject = META_UNKNOWN_OBJECT.exec(message);
  if (unknownObject) return unknownObject[1] ? META_PERMISSION_NEXT : META_FIX_NEXT;
  if (isTemporaryMetaError(message)) return OTHER_NEXT;
  if (META_GRAPH_ERROR.test(message) || META_VALIDATION.test(message)) {
    if (!META_PERMISSION_ERROR.test(message)) return META_FIX_NEXT;
    return ADS_MANAGEMENT.test(message) ? SETUP_NEXT : META_PERMISSION_NEXT;
  }
  if (SETUP_FAILURE.test(message)) return SETUP_NEXT;
  return OTHER_NEXT;
}

/** A change that was sent but whose result could not be confirmed. */
const unconfirmedNextStep = (verification: string) =>
  `The change was sent but not confirmed (${verification}). Re-read the object (GET) before retrying so nothing is duplicated.`;

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What else is available after a read. Uploads run without a preview, so this must not say every change has one (on Databricks, with its approval step: DATABRICKS_NOTE). */
const CHANGE_NOTE = ' Changes are available too; changes to campaigns, ad sets, ads, budgets and audiences are previewed before they run.';
/** Databricks stage 2 (zomaDatabricksApproval.ts): the same changes, and spend-raising ones need the user's approval. */
const DATABRICKS_NOTE =
  " Changes are available too; changes to campaigns, ad sets, ads, budgets and audiences are previewed before they run, and a change that can raise spend also needs the user's approval at the preview's approval_url.";

export interface ZomaNextStepOptions {
  /** A Databricks-origin connection: spend-raising changes need the user's approval (zomaDatabricksApproval.ts). */
  databricks?: boolean;
}

/** Next step after a successful call, or null when the response already carries its own. */
export function zomaNextStep(toolName: string, args: any, result: unknown, options: ZomaNextStepOptions = {}): string | null {
  const changes = options.databricks ? DATABRICKS_NOTE : CHANGE_NOTE;
  if (isObject(result)) {
    if (result.ads_experience === 'not_interested' || result.summary === ZOMA_NOT_INTERESTED_MESSAGE) return null;
    if (toolName === 'zoma_status') return null; // its summary/next_step is the setup order
    if (typeof result.next_step === 'string' && result.next_step) return null;
    if (result.status === 'TERMS_NOT_ACCEPTED' && typeof result.terms_url === 'string') {
      return "Give the user terms_url to accept Meta's Custom Audience Terms. Then call zoma_status with wait=true, waiting_for=meta_custom_audience_terms and account_id set to this ad account: it returns as soon as they accept; then repeat the same request.";
    }
    // ENG-3565: checked before success:false. The write tools report these two with success:false, but the change may
    // have been made, so "retry once" could create a duplicate.
    if (result.verification === 'UNCONFIRMED' || result.verification === 'MISMATCH') return unconfirmedNextStep(result.verification);
    if (result.success === false && result.retryable === true) return retryNextStep(result as unknown as RetryMarker, args);
    if (result.success === false && result.rate_limited === true) return limitedChangeNextStep(result.retry_after_seconds);
    if (result.success === false) return zomaErrorNextStep(String(result.message ?? result.error ?? ''), options);
    if (typeof result.preview_token === 'string') {
      return 'Show this preview to the user. Only after they approve it, repeat the exact same call with confirm=true and this preview_token.';
    }
    if (toolName === 'youtube_ads_write' && result.verification === 'CONFIRMED') {
      return 'Done and verified. Tell the user exactly what changed and what is still PAUSED. Do not say a YouTube campaign is live until its result shows the campaign, an ad group and an ad all enabled (delivery); offer the next enable as its own preview.';
    }
    if (toolName === 'linkedin_ads_write' && result.verification === 'CONFIRMED') {
      return 'Done and verified. Tell the user what changed; anything created on LinkedIn is DRAFT and cannot deliver until they approve ACTIVATE (its own preview).';
    }
    if (typeof result.verification === 'string') {
      // ENG-3155: a confirmed launch that enrolled the account in measurement reports says so.
      const schedule = isObject(result.report_schedule) ? ` ${scheduleNoticeText(result.report_schedule as ScheduleNotice)} Tell the user.` : '';
      return result.verification === 'CONFIRMED'
        ? `Done and verified. Tell the user what changed; new campaigns, ad sets and ads stay PAUSED until they approve activation (its own preview).${schedule}`
        : unconfirmedNextStep(result.verification);
    }
  }
  if (toolName === 'zoma_ads_report') {
    return `zoma_ads_report can be rerun with campaign_ids or a different date range to look at one campaign in detail.${changes}`;
  }
  if (toolName === 'zoma_measurement_report') {
    return 'Share report_url with the user and walk through the findings. Campaigns marked new_delivery are qualitative signals only: no winner/loser or pause/scale call on them.';
  }
  if (toolName === 'zoma_report_schedule' || toolName === 'zoma_report_schedule_write' || toolName === 'zoma_report_schedule_read') return 'Tell the user the schedule now in effect; they can change cadence, pause, resume or stop it any time.';
  if (toolName === 'zoma_usage') return 'zoma_ads_report shows results, e.g. spend and ROAS by campaign for the last 7 days.';
  if (toolName === 'zoma_prepare_upload') return 'Run the upload_command with the real file path, then pass file_url to the creative upload call.';
  if (args?.confirm === true) return 'Read the object back (GET) to confirm the change, then tell the user what changed.';
  if (toolName === 'youtube_ads_read') {
    return 'Summarize this for the user. A campaign labelled MULTI_CHANNEL or UNKNOWN is not shown to be YouTube only: say so. Offer the next useful question, such as a report split by YouTube surface or why a campaign is not delivering. Offer creating or changing YouTube ads only if youtube_ads_write is among your tools; otherwise do not offer it.';
  }
  // zoma_ads_report is Meta-only: a Google answer points at the Google report instead.
  if (toolName === 'call_google_ads_api' || toolName === 'call_google_ads_reporting_api' || toolName.startsWith('google_ads_')) {
    return `Follow-up questions such as "How did my Google campaigns do this month?" are answered by call_google_ads_reporting_api mode=dashboard.${changes}`;
  }
  if (toolName === 'linkedin_ads_read' || toolName === 'linkedin_ads_write') {
    return `More LinkedIn data, such as GET_ANALYTICS by campaign for a date range, can be read with linkedin_ads_read.${changes}`;
  }
  if (toolName === 'x_ads_read' || toolName === 'x_ads_write') {
    return `More X Ads data can be read with x_ads_read.${changes}`;
  }
  return `Follow-up questions such as "Which campaign had the best ROAS this week?" are answered by zoma_ads_report.${changes}`;
}
