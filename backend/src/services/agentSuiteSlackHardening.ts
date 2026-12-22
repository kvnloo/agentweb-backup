/**
 * ENG-3294: AgentSuite Slack Connect provisioning hardening.
 *
 *  1. Channel create retries with bounded backoff; on `name_taken` a deterministic suffix
 *     (`-2`, `-3`, ...) is tried, stopping after `maxNameAttempts`.
 *  2. Every Slack error code maps to a typed kind (`mapSlackError`) — no silent failures.
 *  3. `runAgentSuiteInviteResendSweep` re-sends unaccepted Connect invites at 24h and 72h,
 *     keyed on the intake record (the user record the provisioner stamps). Idempotent: each
 *     resend stamps its own marker field and a stamped stage is never re-sent.
 *  4. `sendAgentSuiteProvisionFailureAlert` notifies the internal ops alert email list.
 *     Nothing goes to the customer.
 *
 * Only the AgentSuite path uses this. The Emma `provisionOnboardingSlackConnect` path is
 * untouched: hardening is applied by wrapping the injected Slack client.
 */

import type { SlackConnectClient } from "./slackConnectService";

export type SlackErrorKind =
  | "name_taken"
  | "rate_limited"
  | "invite_blocked"
  | "invalid_email"
  | "already_invited"
  | "auth"
  | "missing_scope"
  | "channel_not_found"
  | "restricted"
  | "transient"
  | "unknown";

const ERROR_MAP: Record<string, SlackErrorKind> = {
  name_taken: "name_taken",
  ratelimited: "rate_limited",
  rate_limited: "rate_limited",
  // Customer workspace (or our own) refuses external shared channels.
  not_allowed_by_policy: "invite_blocked",
  shared_channel_denied: "invite_blocked",
  team_not_allowed: "invite_blocked",
  connect_disabled: "invite_blocked",
  invite_not_allowed: "invite_blocked",
  approval_required: "invite_blocked",
  invalid_email: "invalid_email",
  no_valid_emails: "invalid_email",
  invalid_emails: "invalid_email",
  already_invited: "already_invited",
  already_in_channel: "already_invited",
  not_authed: "auth",
  invalid_auth: "auth",
  account_inactive: "auth",
  token_revoked: "auth",
  token_expired: "auth",
  missing_scope: "missing_scope",
  channel_not_found: "channel_not_found",
  restricted_action: "restricted",
  paid_teams_only: "restricted",
  not_paid: "restricted",
  internal_error: "transient",
  fatal_error: "transient",
  service_unavailable: "transient",
  request_timeout: "transient",
};

/** Map a Slack error code (or thrown error) to a typed kind. Unmapped codes are `unknown`. */
export function mapSlackError(error: unknown): SlackErrorKind {
  const code =
    typeof error === "string"
      ? error
      : (error as any)?.data?.error ?? (error as any)?.code ?? (error as any)?.message;
  if (typeof code !== "string" || !code) return "unknown";
  const norm = code.trim().toLowerCase();
  if (ERROR_MAP[norm]) return ERROR_MAP[norm];
  if (norm.includes("rate") && norm.includes("limit")) return "rate_limited";
  if (/timeout|econnreset|etimedout|socket hang up|503|502/.test(norm)) return "transient";
  // Provisioner reasons look like "create failed: name_taken" / "inviteShared failed: x".
  const tail = norm.split(":").pop()?.trim();
  if (tail && tail !== norm && ERROR_MAP[tail]) return ERROR_MAP[tail];
  return "unknown";
}

export function isRetryableKind(kind: SlackErrorKind): boolean {
  return kind === "rate_limited" || kind === "transient";
}

export interface HardeningOptions {
  /** Max attempts per Slack call for retryable errors (rate limit / transient). */
  maxAttempts?: number;
  /** Max distinct channel names tried on `name_taken` (base, -2, -3, ...). */
  maxNameAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Exponential backoff, capped. attempt is 1-based (delay before attempt+1). */
export function backoffDelayMs(attempt: number, baseDelayMs = 500, maxDelayMs = 8000): number {
  return Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
}

/** Deterministic channel-name candidate: 1 -> base, n -> base-n (kept within Slack's 80 chars). */
export function channelNameCandidate(base: string, n: number): string {
  if (n <= 1) return base.slice(0, 80);
  const suffix = `-${n}`;
  return `${base.slice(0, 80 - suffix.length)}${suffix}`;
}

type SlackResp = { ok?: boolean; error?: string; [k: string]: unknown };

async function callWithRetry<T extends SlackResp>(
  fn: () => Promise<T>,
  opts: Required<Omit<HardeningOptions, "maxNameAttempts">>,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      const res = await fn();
      if (res?.ok || !isRetryableKind(mapSlackError(res?.error)) || attempt === opts.maxAttempts) return res;
      lastErr = undefined;
    } catch (err) {
      if (!isRetryableKind(mapSlackError(err)) || attempt === opts.maxAttempts) throw err;
      lastErr = err;
    }
    await opts.sleep(backoffDelayMs(attempt, opts.baseDelayMs, opts.maxDelayMs));
  }
  // Unreachable: the loop returns or throws on the final attempt.
  throw lastErr ?? new Error("retry exhausted");
}

/**
 * Wrap a Slack client so every call retries retryable errors with bounded backoff, and
 * `conversations.create` walks deterministic suffixes on `name_taken`.
 */
export function hardenSlackConnectClient(
  client: SlackConnectClient,
  options: HardeningOptions = {},
): SlackConnectClient {
  const opts = {
    maxAttempts: Math.max(1, options.maxAttempts ?? 3),
    baseDelayMs: options.baseDelayMs ?? 500,
    maxDelayMs: options.maxDelayMs ?? 8000,
    sleep: options.sleep ?? defaultSleep,
  };
  const maxNameAttempts = Math.max(1, options.maxNameAttempts ?? 5);

  return {
    conversations: {
      async create(args) {
        let last: Awaited<ReturnType<SlackConnectClient["conversations"]["create"]>> = {
          ok: false,
          error: "name_taken",
        };
        for (let n = 1; n <= maxNameAttempts; n++) {
          const name = channelNameCandidate(args.name, n);
          try {
            last = await callWithRetry(() => client.conversations.create({ ...args, name }), opts);
          } catch (err) {
            // The real @slack/web-api client throws API errors instead of returning them (ENG-3523).
            if (mapSlackError(err) !== "name_taken") throw err;
            last = { ok: false, error: "name_taken" };
          }
          if (last?.ok || mapSlackError(last?.error) !== "name_taken") return last;
        }
        return last;
      },
      invite: (args) => callWithRetry(() => client.conversations.invite(args), opts),
      inviteShared: (args) => callWithRetry(() => client.conversations.inviteShared(args), opts),
    },
    chat: {
      postMessage: (args) => callWithRetry(() => client.chat.postMessage(args), opts),
    },
  };
}

// ---------------------------------------------------------------------------
// Invite resend (24h / 72h)
// ---------------------------------------------------------------------------

export const INVITE_RESEND_STAGES = [
  { stage: "24h" as const, afterMs: 24 * 60 * 60 * 1000, field: "slackConnectInviteResent24hAt" },
  { stage: "72h" as const, afterMs: 72 * 60 * 60 * 1000, field: "slackConnectInviteResent72hAt" },
];
export type InviteResendStage = (typeof INVITE_RESEND_STAGES)[number]["stage"];

/** The intake/user record fields the provisioner stamps (see slackConnectService). */
export interface InviteResendRecord {
  userId: string;
  slackConnectStatus?: string;
  slackConnectChannelId?: string;
  slackConnectInviteEmail?: string;
  slackConnectInvitedAt?: string;
  slackConnectInviteAcceptedAt?: string | null;
  slackConnectInviteResent24hAt?: string | null;
  slackConnectInviteResent72hAt?: string | null;
}

/**
 * Which resend stage (if any) is due for a record now. Pure. Only the latest due,
 * un-stamped stage is returned, so a record found late (e.g. at 80h with nothing sent)
 * gets one resend, not two.
 */
export function dueInviteResendStage(rec: InviteResendRecord, now: Date): InviteResendStage | null {
  if (rec.slackConnectStatus !== "created" || !rec.slackConnectChannelId || !rec.slackConnectInviteEmail) return null;
  if (rec.slackConnectInviteAcceptedAt) return null;
  const invitedAt = rec.slackConnectInvitedAt ? Date.parse(rec.slackConnectInvitedAt) : NaN;
  if (!Number.isFinite(invitedAt)) return null;
  const age = now.getTime() - invitedAt;
  for (const s of [...INVITE_RESEND_STAGES].reverse()) {
    if (age < s.afterMs) continue;
    if ((rec as any)[s.field]) return null; // latest due stage already sent
    return s.stage;
  }
  return null;
}

export interface InviteResendDeps {
  listPending: () => Promise<InviteResendRecord[]>;
  client: SlackConnectClient;
  persist: (userId: string, patch: Record<string, unknown>) => Promise<void>;
  /** Live acceptance check (e.g. conversations.info is_ext_shared). True = accepted, skip. */
  isAccepted?: (rec: InviteResendRecord) => Promise<boolean>;
  alert?: (failure: AgentSuiteProvisionFailure) => Promise<void>;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface InviteResendOutcome {
  userId: string;
  stage: InviteResendStage;
  result: "resent" | "accepted" | "failed";
  kind?: SlackErrorKind;
}

/** Scheduled-job body. Idempotent: the stage marker is persisted before success is reported. */
export async function runAgentSuiteInviteResendSweep(deps: InviteResendDeps): Promise<InviteResendOutcome[]> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((l: string) => console.log(l));
  const out: InviteResendOutcome[] = [];
  const records = await deps.listPending();
  for (const rec of records) {
    const stage = dueInviteResendStage(rec, now());
    if (!stage) continue;
    const field = INVITE_RESEND_STAGES.find((s) => s.stage === stage)!.field;
    try {
      if (deps.isAccepted && (await deps.isAccepted(rec))) {
        await deps.persist(rec.userId, { slackConnectInviteAcceptedAt: now().toISOString() });
        log(`[AgentSuiteInviteResend] user=${rec.userId} stage=${stage} skipped: accepted`);
        out.push({ userId: rec.userId, stage, result: "accepted" });
        continue;
      }
      const res = await deps.client.conversations.inviteShared({
        channel: rec.slackConnectChannelId!,
        emails: [rec.slackConnectInviteEmail!],
      });
      if (!res?.ok) throw Object.assign(new Error(res?.error ?? "unknown"), { code: res?.error });
      await deps.persist(rec.userId, { [field]: now().toISOString() });
      log(`[AgentSuiteInviteResend] user=${rec.userId} stage=${stage} resent channel=${rec.slackConnectChannelId}`);
      out.push({ userId: rec.userId, stage, result: "resent" });
    } catch (err) {
      const kind = mapSlackError(err);
      log(`[AgentSuiteInviteResend] user=${rec.userId} stage=${stage} failed kind=${kind}`);
      out.push({ userId: rec.userId, stage, result: "failed", kind });
      if (deps.alert) {
        await deps.alert({
          userId: rec.userId,
          step: `invite_resend_${stage}`,
          kind,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Internal failure alert (ops only, never the customer)
// ---------------------------------------------------------------------------

export interface AgentSuiteProvisionFailure {
  userId: string;
  orgId?: string;
  step: string;
  kind: SlackErrorKind | "disabled" | "not_allowlisted" | "token_missing";
  detail?: string;
}

export const AGENTSUITE_PROVISION_ALERT_EMAILS_SETTING = "agentsuite_provision_alert_emails";

/** Sends to the internal ops alert email list. Never throws; returns true only when sent. */
export async function sendAgentSuiteProvisionFailureAlert(failure: AgentSuiteProvisionFailure): Promise<boolean> {
  console.error(
    `[AgentSuiteProvision] failure user=${failure.userId} org=${failure.orgId ?? "-"} step=${failure.step} kind=${failure.kind} detail=${failure.detail ?? "-"}`,
  );
  if (process.env.NODE_ENV !== "production") return false;
  try {
    // Lazy imports keep this module test-friendly and avoid a DB/email import cycle.
    const { settingsService } = await import("./settingsService");
    const { emailService } = await import("./emailService");
    const { DEFAULT_META_CONNECTION_ALERT_EMAILS } = await import("./metaConnectionExpiredAlert");
    const recipients = await settingsService.getJsonArraySetting<string>(
      AGENTSUITE_PROVISION_ALERT_EMAILS_SETTING,
      DEFAULT_META_CONNECTION_ALERT_EMAILS,
    );
    const lines = [
      `User: ${failure.userId}`,
      `Org: ${failure.orgId ?? "unknown"}`,
      `Step: ${failure.step}`,
      `Error kind: ${failure.kind}`,
      `Detail: ${failure.detail ?? "none"}`,
    ];
    const subject = `AgentSuite Slack provisioning failed: ${failure.kind} (${failure.step})`;
    const html = `<div style="font-family: Arial, sans-serif;">${lines
      .map((l) => `<p style="margin:4px 0;">${emailService.escapeHtml(l)}</p>`)
      .join("")}</div>`;
    return (await emailService.sendEmail(recipients, subject, lines.join("\n"), html)) === "sent";
  } catch (error) {
    console.error("[AgentSuiteProvision] alert send failed:", error);
    return false;
  }
}
