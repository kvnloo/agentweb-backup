/**
 * Send through a CRM sender's real provider — Resend, Gmail, or Outlook.
 *
 * Bridges two incompatible send interfaces (ENG-266 Part 3): Resend's params
 * (explicit `from`, `html` + `text`, `inReplyTo` = an RFC Message-ID, returns
 * `null` on failure) and IEmailService's SendEmailParams (no `from` — the
 * provider stamps the authenticated mailbox — single `body` + `isHtml`,
 * `replyToMessageId` = a provider-native handle, throws on failure).
 *
 * Callers get one params shape in, one result shape out, and don't need to
 * know which provider a sender resolves to.
 */

import { recordSuccessfulSend } from './sentMessageShadow';
import { resendService } from './resendService';
import { getEmailProvider, bootstrapEmailProviders, type IEmailService, type ReplyThread, type SentEmailResult } from './emailProviderService';
import { CrmSender, SenderProvider, PROVIDER_TO_PLATFORM, isMailboxSender } from './crmSenderTypes';
import { effectiveDailyLimit, SenderDailyLimitExceededError, SenderLimitUnverifiedError } from './senderUsageTracker';
import { senderUsageTracker } from './senderUsageTrackerFactory';
import { assertSenderAddressAllowed, formatFromLine } from './senderAddressPolicy';
import { assertOutreachNotPaused } from './outreachPause';
import { markNotSent, provesNotSent } from './sendOutcome';

export { SenderDailyLimitExceededError };

export interface SendAsSenderParams {
  to: string | string[];
  subject: string;
  /** At least one of html/text is required. */
  html?: string;
  /** Only used for the resend branch — dropped for mailbox providers (no multipart support). */
  text?: string;
  cc?: string | string[];
  bcc?: string | string[];
  /** Best-effort passthrough. Only meaningful if it happens to be a native id for the resolved provider. */
  replyToMessageId?: string;
  /**
   * ENG-2367: extra RFC 5322 headers (e.g. List-Unsubscribe). Honoured by Resend and
   * Gmail. Dropped for Outlook: Graph's internetMessageHeaders only accepts `x-` headers.
   */
  headers?: Record<string, string>;
  /** ENG-3401: see SendEmailParams.correlationId. Ignored by Resend and Gmail, which return real ids. */
  correlationId?: string;
  /** ENG-3401: see SendEmailParams.outreach. Also: an outreach send is reported to the HubSpot activity sync (hubspotActivitySync) after it went out. */
  outreach?: true | { leads: string[] };
  /**
   * HubSpot activity sync: what makes this send one event when it is repeated (the drip worker passes `drip:<enrollmentId>:<step>`, so a step sent twice
   * after an ambiguous failure is logged once). Absent: the provider's message id.
   */
  activityKey?: string;
  /**
   * ENG-3401 (drip worker only): asked for a MAILBOX send after every refusal, the outreach pause and the daily-limit reservation passed, right before the
   * provider is called. Resolving true stops the send (SendVetoedError, nothing dispatched; the reserved slot stays used, as for any send that was let
   * through). Anything else, a rejection included, sends exactly as without it. Absent for every other caller.
   */
  vetoBeforeDispatch?: () => Promise<boolean>;
  /** Mailbox senders only (see SendEmailParams.replyThread): send as a real reply in that thread. Ignored for Resend, which cannot cite our own Message-ID. */
  replyThread?: ReplyThread;
}

/** ENG-3401: the caller's vetoBeforeDispatch stopped a mailbox send before the provider was called. Nothing was sent. */
export class SendVetoedError extends Error {
  constructor() {
    super('The send was stopped by its caller before it was dispatched; nothing was sent.');
    this.name = 'SendVetoedError';
  }
}

export interface SendAsSenderResult {
  provider: SenderProvider;
  messageId: string;
  threadId?: string;
}

export class SenderSendError extends Error {
  public readonly provider: SenderProvider;
  public readonly senderId: string;

  constructor(sender: Pick<CrmSender, 'senderProvider' | 'id'>, cause?: string) {
    super(cause ?? `Failed to send through the ${sender.senderProvider} sender.`);
    this.name = 'SenderSendError';
    this.provider = sender.senderProvider;
    this.senderId = sender.id;
  }
}

/**
 * ENG-3236: a mailbox send that did not settle within MAILBOX_SEND_TIMEOUT_MS. Like any
 * other post-dispatch failure it is ambiguous — the provider may still have sent it.
 */
export class SenderSendTimeoutError extends SenderSendError {
  constructor(sender: Pick<CrmSender, 'senderProvider' | 'id'>, timeoutMs: number) {
    super(sender, `The ${sender.senderProvider} send did not finish within ${Math.round(timeoutMs / 1000)}s and was abandoned.`);
    this.name = 'SenderSendTimeoutError';
  }
}

// ENG-3236: a provider request that never settles used to hang a background group-email run
// forever. Must stay well under crm.ts BACKGROUND_RUN_STALE_MS (2 min) so a live run's
// heartbeat never goes stale while it waits on one send.
export const MAILBOX_SEND_TIMEOUT_MS = 60 * 1000;

// resendService throttles itself via its own send queue. Mailbox providers
// (Gmail/Graph) have no equivalent, and bypass that queue entirely — so a
// bulk send through a mailbox sender needs its own floor between requests to
// avoid tripping per-mailbox rate limits.
const MAILBOX_SEND_INTERVAL_MS = 300;
let lastMailboxSendAt = 0;

async function waitForMailboxSendWindow(): Promise<void> {
  const elapsed = Date.now() - lastMailboxSendAt;
  if (elapsed < MAILBOX_SEND_INTERVAL_MS) {
    await new Promise((resolve) => setTimeout(resolve, MAILBOX_SEND_INTERVAL_MS - elapsed));
  }
  lastMailboxSendAt = Date.now();
}

export async function sendAsSender(
  userId: string,
  sender: CrmSender,
  params: SendAsSenderParams,
): Promise<SendAsSenderResult> {
  const handover: Handover = { handedOver: false, dispatch: {} };
  try {
    return await sendThrough(userId, sender, params, handover);
  } catch (err) {
    // ENG-3551: whether the email may have gone out all the same is known here and nowhere else (see sendOutcome). The error itself is unchanged.
    const beforeTheRequest = !handover.handedOver || (handover.dispatch.started === false && !(err instanceof SenderSendTimeoutError));
    if (beforeTheRequest || provesNotSent(err)) markNotSent(err);
    throw err;
  }
}

/** How far a send got: `handedOver` once the provider was called; `dispatch.started` as the provider reports it (undefined: it does not). */
interface Handover {
  handedOver: boolean;
  dispatch: { started?: boolean };
}

async function sendThrough(
  userId: string,
  sender: CrmSender,
  params: SendAsSenderParams,
  handover: Handover,
): Promise<SendAsSenderResult> {
  // Pre-flight: resolved/validated before reserving quota below, so none of it can be
  // confused with an ambiguous dispatch-time failure. bootstrapEmailProviders() and
  // getEmailProvider() belong here too, not just the sync checks — a registry-lookup or
  // client-init failure proves just as little was dispatched as a missing connectedAccountId
  // does, so it shouldn't needlessly consume a reservation either.
  let mailboxProvider: IEmailService | null = null;
  let checkedFrom: { address: string; name?: string } | null = null;
  if (sender.senderProvider === 'resend') {
    // resendService has never supported bcc (checked as of this branch: neither the
    // service nor any pre-existing caller ever wired it up) — fail loud instead of
    // silently dropping recipients a caller believed were bcc'd.
    if (params.bcc) {
      throw new SenderSendError(sender, 'This Resend sender does not support bcc.');
    }
    // ENG-3401: an address sent through AgentWeb's Resend account must be on one of this account's own sending domains (see senderAddressPolicy).
    // The From line is built from exactly what was checked.
    checkedFrom = { address: sender.email, name: sender.fromName };
    await assertSenderAddressAllowed(userId, checkedFrom.address, checkedFrom.name);
  } else {
    const platform = resolvePlatform(sender);
    await bootstrapEmailProviders();
    mailboxProvider = getEmailProvider(platform);
  }

  // ENG-3401: the account-level outreach pause, checked after every other refusal and before a slot is reserved, so a paused send uses no slot.
  // Throws OutreachPausedError (a SenderDailyLimitExceededError), which every caller already treats as "stop here, nothing was sent".
  await assertOutreachNotPaused([userId], sender.id);

  // ENG-265: daily-cap/warmup check. `limit === null` means the sender has no cap
  // configured — unchanged legacy behavior, no tracker call at all. reserveSend()
  // atomically checks the limit AND consumes the slot in one operation (not a
  // separate check-then-record pair, which would let concurrent sends all pass the
  // check before any of them records).
  //
  // ENG-3401: for a MAILBOX sender (Gmail/Outlook) the handed entry is not trusted on its own. It can be a snapshot from
  // before the customer paused the mailbox (a background group send keeps its sender for the whole run), one of two
  // entries for the same mailbox (the other one stricter), or a normalized copy that dropped a stored text "0". The limit is
  // read FRESH at every send from `userId`'s strict sender settings (every caller passes the user it resolved the sender
  // from: the list owner for an org-shared sender), by the same rule and on the same counter as a direct send
  // (directSendCap.reserveMailboxSends), and never weaker than the handed entry's own limit. Anything that cannot be
  // checked refuses (SenderLimitUnverifiedError, a SenderDailyLimitExceededError, so every caller that stops on the limit
  // stops on it too). A Resend (custom-domain) sender keeps the per-entry rule below.
  if (isMailboxSender(sender)) {
    const { reserveMailboxSends } = await import('./directSendCap');
    const r = await reserveMailboxSends(userId, sender.connectedAccountId, [params.to, params.cc, params.bcc], { floor: sender });
    if (!r.ok) {
      if (r.reason === 'unverified') throw new SenderLimitUnverifiedError(sender.id, r.detail);
      throw new SenderDailyLimitExceededError(r.counterId, r.limit, r.mailbox);
    }
  } else {
    const limit = effectiveDailyLimit(sender);
    if (limit !== null) {
      await senderUsageTracker.reserveSend(userId, sender.id, limit);
    }
  }

  // No release-on-failure past this point, by design: once a dispatch is attempted, an
  // error (thrown by the SDK, a timeout, a missing message id) does not prove the provider
  // never sent it — a response can fail to reach this process after the message already
  // went out. Releasing quota on that ambiguity would let a client-side retry exceed the
  // sender's real daily limit. Same conservative (under- not over-sending) bias documented
  // in senderUsageTrackerFactory.ts's release(): a reservation left consumed despite an
  // unclear outcome is the safe direction to be wrong in.
  if (sender.senderProvider === 'resend') {
    const from = formatFromLine(checkedFrom!.address, checkedFrom!.name);
    handover.handedOver = true;
    const result = await resendService.sendEmail({
      from,
      to: params.to,
      subject: params.subject,
      html: params.html,
      text: params.text,
      cc: params.cc,
      inReplyTo: params.replyToMessageId,
      headers: params.headers,
    });
    if (!result || !result.id) {
      throw new SenderSendError(sender, 'Resend did not return a message id — the send may have failed.');
    }
    recordSuccessfulSend({ channel: 'email', userId, recipients: [params.to, params.cc, params.bcc].flat().filter((v): v is string => !!v), providerId: result.id, adapter: 'sendAsSender:resend' });
    reportOutreachToHubSpot(userId, sender, params, result.id);
    return { provider: 'resend', messageId: result.id };
  }

  // ENG-3401: the caller's last-moment veto (drip worker: a proven reply in Gmail Spam), after every check above; a rejection never stops the send.
  if (params.vetoBeforeDispatch && (await Promise.resolve().then(params.vetoBeforeDispatch).catch(() => false)) === true) throw new SendVetoedError();

  await waitForMailboxSendWindow();

  // The signal aborts the provider's HTTP request; the race also bounds any non-HTTP await
  // inside the provider (token refresh, account lookup) that ignores the signal.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SenderSendTimeoutError(sender, MAILBOX_SEND_TIMEOUT_MS));
    }, MAILBOX_SEND_TIMEOUT_MS);
  });
  let result: SentEmailResult;
  handover.handedOver = true;
  try {
    result = await Promise.race([
      mailboxProvider!.sendEmail(userId, sender.connectedAccountId!, {
        to: params.to,
        subject: params.subject,
        body: params.html ?? params.text ?? '',
        isHtml: params.html != null,
        cc: params.cc,
        bcc: params.bcc,
        replyToMessageId: params.replyToMessageId,
        headers: params.headers,
        signal: controller.signal,
        dispatch: handover.dispatch,
        ...(params.correlationId ? { correlationId: params.correlationId } : {}),
        ...(params.outreach ? { outreach: params.outreach } : {}),
        ...(params.replyThread ? { replyThread: params.replyThread } : {}),
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }

  recordSuccessfulSend({ channel: 'email', userId, recipients: [params.to, params.cc, params.bcc].flat().filter((v): v is string => !!v), providerId: result.messageId, adapter: `sendAsSender:${sender.senderProvider}` });
  reportOutreachToHubSpot(userId, sender, params, result.messageId);
  return { provider: sender.senderProvider, messageId: result.messageId, threadId: result.threadId };
}

/**
 * HubSpot activity sync: an outreach send that went out is reported, after the fact. Synchronous and fire-and-forget: notifyHubSpotActivity returns at
 * once and never throws, so the send's result never waits on it. Only `outreach` sends, and only their lead recipients (never Cc or Bcc).
 */
function reportOutreachToHubSpot(userId: string, sender: CrmSender, params: SendAsSenderParams, messageId: string): void {
  if (!params.outreach) return;
  const outreach = params.outreach;
  const at = new Date().toISOString();
  // Loaded lazily: keeps the HubSpot client out of this module's import graph (and out of every suite that loads sendAsSender).
  void import('./hubspotActivitySync').then(({ notifyHubSpotActivity }) => notifyHubSpotActivity({
      kind: 'sent',
      userId,
      addresses: outreach === true ? params.to : outreach.leads,
      dedupeKey: params.activityKey || `msg:${sender.senderProvider}:${messageId}`,
      at,
      subject: params.subject,
      ...(params.html != null ? { html: params.html } : params.text != null ? { text: params.text } : {}),
      ...(sender.email ? { mailbox: sender.email } : {}),
    })).catch(() => undefined); // never reaches the send
}

function resolvePlatform(sender: CrmSender) {
  const platform = PROVIDER_TO_PLATFORM[sender.senderProvider];
  if (!platform) {
    throw new SenderSendError(sender, `Unsupported sender provider: ${sender.senderProvider}`);
  }
  if (!sender.connectedAccountId) {
    throw new SenderSendError(sender, `${sender.senderProvider} sender is missing its connected account id.`);
  }
  return platform;
}
