/**
 * Gmail Bounce Monitor (ENG-2981) — parity with the Resend webhook
 * (routes/webhooks.ts email.bounced) and the Outlook NDR monitor
 * (cron/outlookBounceMonitorCron.ts).
 *
 * Gmail-connected senders previously got no bounce suppression: permanent
 * delivery failures sat in the mailbox and the same dead addresses were re-sent
 * across campaigns (Nu|Erraa incident, 181 DSNs / 90 addresses). This polls
 * each connected Gmail mailbox (gmail.readonly) for DSNs from
 * mailer-daemon/postmaster, treats only permanent 5.x failures as hard bounces,
 * auto-DNCs matching leads across all of the owner's lists, and records an
 * `email.bounced` event so Gmail-sender bounce metrics populate.
 *
 * Registered in server.ts to run every 5 minutes.
 */

import { userDb, crmDb } from '../services/db';
import { ConnectedAccount, GmailConfig, updateAccountConfig } from '../services/connectedAccountsDb';
import { gmailService } from '../services/gmailService';
import { emailEventsDb } from '../services/emailEventsDb';
import { isDoNotContact } from '../utils/leadContactStatus';

const TAG = '[gmailBounceMonitorCron]';
// Backlog window scanned the first time an account is seen (ENG-2981 Opslane P1).
export const FIRST_RUN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const DSN_QUERY = 'from:(mailer-daemon OR postmaster)';
const MAX_MESSAGES_PER_RUN = 100;

export interface GmailBounceMonitorSummary {
  scannedUsers: number;
  gmailAccounts: number;
  messagesScanned: number;
  hardBouncesFound: number;
  leadsFlagged: number;
  eventsRecorded: number;
  failed: number;
}

export interface HardBounce {
  recipient: string;
  status: string;
}

const EMAIL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

function headerValue(raw: string, name: string): string {
  // Top-level headers end at the first blank line; unfold continuation lines.
  const head = raw.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, ' ');
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im');
  const m = head.match(re);
  return m ? m[1].trim() : '';
}

/**
 * Pure — returns the message text with any base64 / quoted-printable MIME part
 * bodies decoded in place. DSN generators may transfer-encode the
 * message/delivery-status part, which hides Final-Recipient/Action/Status from
 * the field parser (ENG-2981 Opslane run 2877: scanned=3 hardBounces=0).
 */
export function decodeTransferEncodedParts(raw: string): string {
  if (!/^Content-Transfer-Encoding:[ \t]*(base64|quoted-printable)/im.test(raw)) return raw;
  const boundaries = [...raw.matchAll(/boundary="?([^";\r\n]+)"?/gi)].map((m) => m[1]);
  if (boundaries.length === 0) {
    // Single-part message: the top-level body itself is transfer-encoded.
    const sep = raw.search(/\r?\n\r?\n/);
    if (sep < 0) return raw;
    const head = raw.slice(0, sep).replace(/\r?\n[ \t]+/g, ' ');
    const enc = head.match(/^Content-Transfer-Encoding:[ \t]*(\S+)/im)?.[1]?.toLowerCase();
    const body = raw.slice(sep).replace(/^\r?\n\r?\n/, '');
    if (enc === 'base64') return `${head}\n\n${Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')}`;
    if (enc === 'quoted-printable') {
      return `${head}\n\n${body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))}`;
    }
    return raw;
  }
  const esc = (b: string) => b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const splitter = new RegExp(`^--(?:${boundaries.map(esc).join('|')})(?:--)?[ \\t]*\\r?$`, 'm');
  return raw
    .split(splitter)
    .map((part) => {
      const sep = part.search(/\r?\n\r?\n/);
      if (sep < 0) return part;
      const headers = part.slice(0, sep).replace(/\r?\n[ \t]+/g, ' ');
      const enc = headers.match(/^Content-Transfer-Encoding:[ \t]*(\S+)/im)?.[1]?.toLowerCase();
      const body = part.slice(sep).replace(/^\r?\n\r?\n/, '');
      if (enc === 'base64') {
        return `${headers}\n\n${Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')}\n`;
      }
      if (enc === 'quoted-printable') {
        const decoded = body
          .replace(/=\r?\n/g, '')
          .replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
        return `${headers}\n\n${decoded}\n`;
      }
      return part;
    })
    .join('\n');
}

/**
 * Pure — parses a raw DSN and returns the permanently failed recipients.
 * Per-recipient blocks (Final-Recipient + Action + Status) are authoritative:
 * only `Action: failed` with a 5.x.x status counts. Delay DSNs
 * (`Action: delayed` / 4.x.x) never count. X-Failed-Recipients is used only
 * when no per-recipient block exists and nothing in the message signals a
 * transient failure. The sender's own address is always excluded.
 */
export function parseHardBounces(encodedRaw: string, senderEmail: string): HardBounce[] {
  if (!encodedRaw) return [];
  const raw = decodeTransferEncodedParts(encodedRaw);
  const from = headerValue(raw, 'From');
  if (!/mailer-daemon|postmaster/i.test(from)) return [];

  const sender = (senderEmail || '').toLowerCase();
  const found = new Map<string, HardBounce>();
  const add = (addr: string, status: string) => {
    const a = addr.toLowerCase();
    if (a && a !== sender && !found.has(a)) found.set(a, { recipient: a, status });
  };

  // A per-recipient block may start with Original-Recipient (RFC 3464 §2.3),
  // which precedes Final-Recipient; prefer it for lead matching because
  // Final-Recipient can be a post-forwarding address.
  const blocks = raw
    .split(/^(?=Original-Recipient:|Final-Recipient:)/im)
    .slice(1)
    .reduce<string[]>((acc, b) => {
      if (/^Final-Recipient:/i.test(b) && acc.length && /^Original-Recipient:/i.test(acc[acc.length - 1]) && !/^Final-Recipient:/im.test(acc[acc.length - 1])) {
        acc[acc.length - 1] += b;
      } else acc.push(b);
      return acc;
    }, []);
  for (const rawBlock of blocks) {
    // RFC 3464 §2.1.1: fields may fold onto continuation lines.
    const block = rawBlock.replace(/\r?\n[ \t]+/g, ' ');
    const recipientLine =
      block.match(/^Original-Recipient:[ \t]*rfc822;[ \t]*<?([^\s>]+)>?/im) ||
      block.match(/^Final-Recipient:[ \t]*(?:rfc822;)?[ \t]*<?([^\s>]+)>?/im);
    const action = (block.match(/^Action:[ \t]*(\S+)/im)?.[1] || '').toLowerCase();
    const status = block.match(/^Status:[ \t]*(\d\.\d{1,3}\.\d{1,3})/im)?.[1] || '';
    if (!recipientLine || !EMAIL.test(recipientLine[1])) continue;
    if (action === 'failed' && status.startsWith('5.')) add(recipientLine[1].match(EMAIL)![0], status);
  }
  if (blocks.length > 0) return [...found.values()];

  // Only the DSN's own explanation counts: cut the body before any quoted
  // original-message headers so e.g. `Subject: Order 550` cannot qualify.
  const body = raw.split(/\r?\n\r?\n/).slice(1).join('\n');
  const quoted = body.search(/^(?:Received|Subject|Message-ID|From|To|Date|Return-Path):/im);
  const explanation = quoted >= 0 ? body.slice(0, quoted) : body;
  const transient =
    /^Action:[ \t]*delayed/im.test(raw) ||
    /^Status:[ \t]*4\./im.test(raw) ||
    /\b4\.\d{1,3}\.\d{1,3}\b/.test(explanation) ||
    /^[ \t]*4\d\d[ \t-]/m.test(explanation) ||
    /^Diagnostic-Code:[^\n]*\b4\d\d\b/im.test(explanation);
  if (transient) return [];
  // X-Failed-Recipients alone does not prove permanence (delay notices carry it
  // too). Require a delivery-status value, not an arbitrary body number: a
  // `Status: 5.x.x` field, a Diagnostic-Code with a 5yz reply, or an SMTP reply
  // line that starts with 5yz, in the DSN explanation (not the quoted original).
  const permanent =
    /^Status:[ \t]*5\.\d{1,3}\.\d{1,3}/im.test(explanation) ||
    /^Diagnostic-Code:[^\n]*\b5\d\d\b/im.test(explanation) ||
    /^[ \t]*5\d\d[ \t-]/m.test(explanation);
  if (!permanent) return [];
  const failedHeader = headerValue(raw, 'X-Failed-Recipients');
  for (const part of failedHeader.split(',')) {
    const m = part.match(EMAIL);
    if (m) add(m[0], '5.0.0');
  }
  if (found.size === 0 && !failedHeader) {
    // Plain-text DSN with neither per-recipient fields nor X-Failed-Recipients
    // (e.g. "wasn't delivered to x@y ... 550 5.1.1"): accept the address only
    // when the DSN's own explanation names exactly one non-sender address.
    const addrs = new Set(
      [...explanation.matchAll(new RegExp(EMAIL.source, 'g'))]
        .map((m) => m[0].toLowerCase())
        .filter((a) => a !== sender && !/mailer-daemon|postmaster/i.test(a)),
    );
    if (addrs.size === 1) add([...addrs][0], '5.0.0');
  }
  return [...found.values()];
}

/**
 * Pure — Message-ID of the original outbound message embedded in a DSN
 * (text/rfc822-headers or message/rfc822 part), i.e. a Message-ID header that
 * is not the DSN's own top-level one.
 */
export function originalMessageId(raw: string): string | null {
  if (!raw) return null;
  // Embedded rfc822 parts are often base64/QP-encoded; decode before searching headers.
  const parts = decodeTransferEncodedParts(raw).split(/\r?\n\r?\n/);
  const body = parts.slice(1).join('\n\n').replace(/\r?\n[ \t]+/g, ' ');
  const m = body.match(/^Message-ID:[ \t]*(<[^>\s]+>)/im);
  return m ? m[1] : null;
}

/**
 * Pure — Subject of the original outbound message embedded in a DSN (the quoted
 * headers after the DSN's own header block), so the bounce is booked against the
 * campaign subject the send was recorded under instead of 'Unknown'.
 */
export function originalSubject(raw: string): string {
  if (!raw) return '';
  const body = decodeTransferEncodedParts(raw).split(/\r?\n\r?\n/).slice(1).join('\n\n').replace(/\r?\n[ \t]+/g, ' ');
  return body.match(/^Subject:[ \t]*([^\r\n]*)/im)?.[1]?.trim() || '';
}

/**
 * Forged-DSN guard (RFC 3464 §6.2): a mailer-daemon/postmaster From header is
 * not proof of a failed delivery. Only suppress when the DSN correlates to an
 * outbound message actually in this mailbox's Sent folder: by the embedded
 * original Message-ID when present, otherwise by a sent message to the
 * recipient.
 */
async function hasOutboundCorrelation(
  userId: string,
  accountId: string,
  raw: string,
  recipient: string,
): Promise<boolean> {
  const msgId = originalMessageId(raw);
  // Gmail's rfc822msgid: operator takes the bare id, without angle brackets.
  const bareId = msgId ? msgId.replace(/^<|>$/g, '') : null;
  // The Message-ID is unique on its own; combining it with to: misses sends whose To header
  // differs from the DSN's recipient (alias, Bcc, display form). If the embedded id does not
  // resolve (rewritten by the relay), fall back to any sent message to the recipient.
  if (bareId && (await gmailService.hasMessages(userId, accountId, `in:sent rfc822msgid:${bareId}`))) return true;
  return gmailService.hasMessages(userId, accountId, `in:sent to:${recipient}`);
}

/**
 * Mark the bounced address do-not-contact in every list the tenant owns — the mailbox
 * owner's lists plus every teammate on the same tenant email domain (mirrors the Resend
 * bounce path in routes/webhooks.ts). Without a tenant domain only the owner's lists apply.
 */
/**
 * getLeadByEmail queries the email-index GSI with a lowercased key, so a lead stored with a
 * mixed-case address (imports, API writes, seeded rows) never matches a DSN recipient. On a
 * GSI miss, fall back to a case-insensitive pass over the list. Hard bounces are rare, so the
 * list read runs only for the few addresses the GSI could not resolve.
 */
async function findLeadByEmail(listId: string, candidateEmail: string): Promise<any | null> {
  const direct = await crmDb.getLeadByEmail(listId, candidateEmail);
  if (direct) return direct;
  const target = candidateEmail.toLowerCase().trim();
  try {
    const leads = (await crmDb.getAllLeadsByListId(listId)) || [];
    return leads.find((l: any) => typeof l?.email === 'string' && l.email.toLowerCase().trim() === target) || null;
  } catch (error) {
    console.error(`${TAG} Case-insensitive lead lookup failed for list ${listId}:`, error);
    return null;
  }
}

async function flagLeadIfMatched(
  userId: string,
  emailDomain: string,
  candidateEmail: string,
  status: string,
): Promise<number> {
  const userIds = new Set<string>([userId]);
  if (emailDomain) {
    try {
      for (const teammate of (await userDb.getUsersByEmailDomain(emailDomain)) || []) {
        if (teammate?.userId) userIds.add(teammate.userId);
      }
    } catch (error) {
      console.error(`${TAG} Failed to resolve tenant users for ${emailDomain}; flagging owner lists only:`, error);
    }
  }
  const lists: any[] = [];
  // Org-aware: a lead can live in an org member's list that the owner works from
  // (getLeadListsForUser = own lists + org members' lists, same set the CRM UI shows).
  for (const id of userIds) lists.push(...((await crmDb.getLeadListsForUser(id)) || []));
  const seen = new Set<string>();
  let flagged = 0;
  for (const list of lists) {
    if (!list?.listId || seen.has(list.listId)) continue;
    seen.add(list.listId);
    const lead = await findLeadByEmail(list.listId, candidateEmail);
    // Skip only an explicit DNC/unsubscribed status. A legacy row carrying just
    // unsubscribedFromGroupEmail (isDoNotContact=true, contactStatus unset) still gets the
    // bounce recorded, otherwise the CRM shows no status/reason for a dead address.
    if (lead && !(lead.contactStatus && isDoNotContact(lead))) {
      const now = new Date().toISOString();
      await crmDb.updateLead(list.listId, lead.leadId, {
        contactStatus: 'do-not-contact',
        contactStatusReason: 'bounced',
        contactStatusNote: `Gmail permanent delivery failure (${status})`,
        contactStatusUpdatedAt: now,
        contactStatusUpdatedBy: 'system',
        unsubscribedFromGroupEmail: true,
        unsubscribedFromGroupEmailAt: now,
      });
      console.log(`${TAG} Flagged lead ${lead.leadId} in list ${list.listId} as do-not-contact (Gmail bounce)`);
      flagged++;
    }
  }
  if (flagged === 0) {
    console.log(`${TAG} No active lead matched ${candidateEmail} across ${seen.size} list(s) for ${userIds.size} user(s)`);
  }
  return flagged;
}

async function recordBounceEvent(
  emailDomain: string,
  senderEmail: string,
  messageId: string,
  receivedAt: string,
  bounce: HardBounce,
  rawDsn = '',
): Promise<boolean> {
  // Key on the original sent message when the DSN embeds it: a re-sent notice for the
  // same failed send then dedupes instead of counting a second bounce.
  const origId = originalMessageId(rawDsn)?.replace(/^<|>$/g, '') || '';
  const eventId = origId ? `gmail-bounce:${origId}:${bounce.recipient}` : `gmail-bounce:${messageId}:${bounce.recipient}`;
  try {
    await emailEventsDb.addEmailEvent(
      {
        type: 'email.bounced',
        created_at: receivedAt,
        data: {
          created_at: receivedAt,
          email_id: origId ? `<${origId}>` : `gmail-dsn:${messageId}`,
          from: senderEmail,
          to: [bounce.recipient],
          subject: originalSubject(rawDsn),
          bounce: { type: 'Permanent', reason: `DSN status ${bounce.status}`, timestamp: receivedAt },
          tags: { source: 'gmail' },
        },
      },
      emailDomain,
      eventId,
      bounce.recipient,
    );
    return true;
  } catch (error: any) {
    if (error?.isDuplicateEventId) return false;
    throw error;
  }
}

export async function runGmailBounceMonitor(): Promise<GmailBounceMonitorSummary> {
  const summary: GmailBounceMonitorSummary = {
    scannedUsers: 0,
    gmailAccounts: 0,
    messagesScanned: 0,
    hardBouncesFound: 0,
    leadsFlagged: 0,
    eventsRecorded: 0,
    failed: 0,
  };

  let users: any[];
  try {
    users = await userDb.getAllUsers();
  } catch (error) {
    console.error(`${TAG} Failed to enumerate users:`, error);
    return summary;
  }

  for (const user of users) {
    summary.scannedUsers++;
    const raw = (user as any).connected_accounts;
    const accounts: ConnectedAccount[] = Array.isArray(raw)
      ? raw.filter((acc: any) => acc && acc.platform === 'gmail' && acc.account_id && acc.config)
      : [];

    for (const account of accounts) {
      summary.gmailAccounts++;
      const config = account.config as GmailConfig;
      const senderEmail = (config?.email || account.account_id || '').toLowerCase();
      // First run: start from a bounded lookback instead of "now", so a bounce that landed
      // before the monitor first saw this account (e.g. right after connect) is still handled.
      // The outbound-correlation guard below keeps the backlog scan from flagging strangers.
      const storedCursor =
        config?.lastBounceCheckAt || new Date(Date.now() - FIRST_RUN_LOOKBACK_MS).toISOString();

      // Only the tenant's own domain partitions email.bounced events. Never fall back to the
      // sender mail domain: a public domain (gmail.com) would be shared across tenants.
      // Without a tenant domain the DNC flag still applies; the event is skipped.
      const emailDomain = (user as any).emailDomain || '';
      try {
        const afterSec = Math.floor(new Date(storedCursor).getTime() / 1000);
        const messages = await gmailService.listRawMessages(
          user.userId,
          account.account_id,
          `${DSN_QUERY} after:${afterSec}`,
          MAX_MESSAGES_PER_RUN,
        );
        let newCursor = storedCursor;
        const firstRun = !config?.lastBounceCheckAt;
        // Process oldest first so the watermark only ever covers handled mail.
        const ordered = [...messages].sort((a, b) => (a.receivedAt || '').localeCompare(b.receivedAt || ''));
        for (const message of ordered) {
          const receivedAt = message.receivedAt || new Date().toISOString();
          if (receivedAt <= storedCursor) continue; // after: is second-granular
          summary.messagesScanned++;
          if (receivedAt > newCursor) newCursor = receivedAt;

          const bounces = parseHardBounces(message.raw, senderEmail);
          if (bounces.length === 0) {
            const ctype = (message.raw.match(/^Content-Type:[ \t]*([^;\r\n]+)/im)?.[1] || '').trim();
            console.log(`${TAG} DSN ${message.id} yielded no hard bounce (content-type=${ctype || 'none'})`);
          }
          for (const bounce of bounces) {
            if (!(await hasOutboundCorrelation(user.userId, account.account_id, message.raw, bounce.recipient))) {
              console.warn(`${TAG} Ignoring uncorrelated DSN ${message.id} (no matching sent message)`);
              continue;
            }
            summary.hardBouncesFound++;
            summary.leadsFlagged += await flagLeadIfMatched(user.userId, emailDomain, bounce.recipient, bounce.status);
            if (emailDomain && (await recordBounceEvent(emailDomain, senderEmail, message.id, receivedAt, bounce, message.raw))) {
              summary.eventsRecorded++;
            }
          }
        }
        if (newCursor !== storedCursor || firstRun) {
          await updateAccountConfig(user.userId, 'gmail', account.account_id, { lastBounceCheckAt: newCursor });
        }
      } catch (error) {
        summary.failed++;
        console.error(`${TAG} Failed to process gmail account for user ${user.userId}:`, error);
      }
    }
  }

  console.log(
    `${TAG} Run complete — users=${summary.scannedUsers} accounts=${summary.gmailAccounts} ` +
      `scanned=${summary.messagesScanned} hardBounces=${summary.hardBouncesFound} ` +
      `flagged=${summary.leadsFlagged} events=${summary.eventsRecorded} failed=${summary.failed}`,
  );
  return summary;
}
