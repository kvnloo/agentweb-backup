/**
 * ENG-3293: AgentSuite Slack Connect provisioning, decoupled from the Emma brand build.
 *
 * The Emma path (`onboardingBrandBuildService` -> `provisionOnboardingSlackConnect` with Emma's
 * SLACK_BOT_TOKEN behind SLACK_CONNECT_ENABLED) is untouched. This entry point:
 *   - is gated by its own SLACK_START_PROVISION_ENABLED flag (default off) AND an org/email allowlist
 *     (SLACK_START_PROVISION_ALLOWLIST: comma-separated org ids, emails or `@domain` entries);
 *   - uses only the AgentSuite app token AGENTSUITE_SLACK_BOT_TOKEN (provisioned from Secrets
 *     Manager into the runtime env). It never falls back to Emma's token;
 *   - does nothing and returns a typed error when gated off or when the token is missing.
 * Creating/installing the AgentSuite Slack app and storing its token is Harsha's admin step.
 */

import {
  provisionOnboardingSlackConnect,
  type ProvisionDeps,
  type SlackConnectClient,
  type SlackConnectResult,
} from "./slackConnectService";
import {
  hardenSlackConnectClient,
  mapSlackError,
  sendAgentSuiteProvisionFailureAlert,
  type AgentSuiteProvisionFailure,
  type HardeningOptions,
  type SlackErrorKind,
} from "./agentSuiteSlackHardening";
import { emitSlackStartFunnel, type SlackStartFunnelStep } from "./slackStartFunnelEvents";

export type AgentSuiteProvisionErrorCode = "disabled" | "not_allowlisted" | "token_missing";

export type AgentSuiteProvisionOutcome =
  | { ok: true; result: SlackConnectResult; errorKind?: SlackErrorKind }
  | { ok: false; error: AgentSuiteProvisionErrorCode };

export interface AgentSuiteProvisionInput {
  userId: string;
  /** Every funnel event needs it, even when the allowlist matched on email or domain. */
  orgId: string;
  companyName?: string;
  companyEmail: string;
  existingChannelId?: string;
  /** When the slack-start form was submitted. Funnel events report their time since this. */
  submittedAt: Date;
}

export interface AgentSuiteProvisionDeps {
  /** Override SLACK_START_PROVISION_ENABLED (tests). */
  enabled?: boolean;
  /** Override SLACK_START_PROVISION_ALLOWLIST (tests). */
  allowlist?: string[];
  /** Resolve the AgentSuite bot token. Defaults to AGENTSUITE_SLACK_BOT_TOKEN. */
  getToken?: () => string | undefined | Promise<string | undefined>;
  /** Build a Slack client from the AgentSuite token. Defaults to @slack/web-api WebClient. */
  clientFactory?: (token: string) => SlackConnectClient;
  teamUserIds?: string[];
  persist?: ProvisionDeps["persist"];
  now?: ProvisionDeps["now"];
  /** ENG-3294: retry/backoff + name_taken suffix options (tests inject a no-op sleep). */
  hardening?: HardeningOptions;
  /** ENG-3294: internal ops alert sink. Defaults to the ops alert email list. */
  alert?: (failure: AgentSuiteProvisionFailure) => Promise<unknown>;
  /** ENG-3296: funnel event sink. Defaults to the loop-events table; never throws. */
  emit?: typeof emitSlackStartFunnel;
}

function envAllowlist(): string[] {
  return (process.env.SLACK_START_PROVISION_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAgentSuiteProvisionAllowed(
  input: Pick<AgentSuiteProvisionInput, "orgId" | "companyEmail">,
  allowlist: string[],
): boolean {
  const entries = allowlist.map((s) => s.trim().toLowerCase()).filter(Boolean);
  const email = (input.companyEmail ?? "").trim().toLowerCase();
  const at = email.lastIndexOf("@");
  const domain = at > 0 ? email.slice(at) : "";
  const orgId = (input.orgId ?? "").trim().toLowerCase();
  return entries.some(
    (entry) => (orgId && entry === orgId) || (email && entry === email) || (domain && entry === domain),
  );
}

function defaultClientFactory(token: string): SlackConnectClient {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { WebClient } = require("@slack/web-api");
  return new WebClient(token) as unknown as SlackConnectClient;
}

/**
 * Report what Slack answered for channel create and Connect invite. This watches the client rather
 * than the provisioning result because the real WebClient throws on an API error, and the result of
 * a thrown invite no longer says that the channel exists.
 */
function observeFunnelSteps(
  client: SlackConnectClient,
  onStep: (step: SlackStartFunnelStep) => Promise<unknown>,
): SlackConnectClient {
  return {
    chat: client.chat,
    conversations: {
      invite: (args) => client.conversations.invite(args),
      async create(args) {
        const res = await client.conversations.create(args);
        if (res?.ok && res.channel?.id) await onStep("slack_start_channel_created");
        return res;
      },
      async inviteShared(args) {
        try {
          const res = await client.conversations.inviteShared(args);
          if (res?.ok) await onStep("slack_start_invite_sent");
          else if (mapSlackError(res?.error) === "invite_blocked") await onStep("slack_start_invite_blocked");
          return res;
        } catch (err) {
          if (mapSlackError(err) === "invite_blocked") await onStep("slack_start_invite_blocked");
          throw err;
        }
      },
    },
  };
}

export async function provisionAgentSuiteSlackConnect(
  input: AgentSuiteProvisionInput,
  deps: AgentSuiteProvisionDeps = {},
): Promise<AgentSuiteProvisionOutcome> {
  const enabled = deps.enabled ?? process.env.SLACK_START_PROVISION_ENABLED === "true";
  if (!enabled) return { ok: false, error: "disabled" };

  if (!isAgentSuiteProvisionAllowed(input, deps.allowlist ?? envAllowlist())) {
    return { ok: false, error: "not_allowlisted" };
  }

  const getToken = deps.getToken ?? (() => process.env.AGENTSUITE_SLACK_BOT_TOKEN);
  let token: string | undefined;
  try {
    token = (await getToken())?.trim() || undefined;
  } catch {
    token = undefined;
  }
  if (!token) return { ok: false, error: "token_missing" };

  let client: SlackConnectClient;
  try {
    client = hardenSlackConnectClient((deps.clientFactory ?? defaultClientFactory)(token), deps.hardening);
  } catch {
    return { ok: false, error: "token_missing" };
  }

  const emit = deps.emit ?? emitSlackStartFunnel;
  let channelCreated = false;
  const observed = observeFunnelSteps(client, (step) => {
    if (step === "slack_start_channel_created") channelCreated = true;
    return emit({ step, orgId: input.orgId, submittedAt: input.submittedAt, now: deps.now?.() });
  });

  const result = await provisionOnboardingSlackConnect(
    {
      userId: input.userId,
      companyName: input.companyName,
      companyEmail: input.companyEmail,
      existingChannelId: input.existingChannelId,
    },
    {
      client: observed,
      enabled: true,
      teamUserIds: deps.teamUserIds,
      persist: deps.persist,
      now: deps.now,
    },
  );
  if (result.status === "failed") {
    const errorKind = mapSlackError(result.reason);
    const alert = deps.alert ?? sendAgentSuiteProvisionFailureAlert;
    try {
      await alert({
        userId: input.userId,
        orgId: input.orgId,
        step: channelCreated ? "invite_shared" : "create_channel",
        kind: errorKind,
        detail: result.reason,
      });
    } catch {
      /* alerting must never break provisioning */
    }
    return { ok: true, result, errorKind };
  }
  return { ok: true, result };
}
