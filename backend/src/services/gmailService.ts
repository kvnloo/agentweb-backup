import { plainMailboxList } from './strictAddress';
import { recordOutreachSent } from './outreachStopStore';
import { getAccountById, updateAccountTokens, GmailConfig } from './connectedAccountsDb';
import { getGmailConfig } from '../config/integrations';
import { EmailProviderError } from './emailProviderService';
import type {
  IEmailService,
  SendEmailParams,
  SentEmailResult,
  EmailSummary,
  EmailDetail,
  EmailBatchResult,
  SentMessageRef,
  ThreadMessage,
  ReplyThread,
} from './emailProviderService';
import type { gmail_v1 } from 'googleapis';
import { htmlToPlainText } from './dripPlainTextAlternative';

// ── Custom Errors ──────────────────────────────────────────────────────────

export class GmailNotConnectedError extends EmailProviderError {
  constructor() {
    super('Gmail account not connected. Please connect your Gmail account in Settings → Connected Accounts.');
    this.name = 'GmailNotConnectedError';
  }
}

export class GmailTokenRevokedError extends EmailProviderError {
  constructor(msg = 'Gmail access was revoked. Please reconnect your Gmail account in Settings → Connected Accounts.') {
    super(msg);
    this.name = 'GmailTokenRevokedError';
  }
}

export class GmailQuotaError extends EmailProviderError {
  constructor() {
    super('Gmail quota exceeded. Please try again in a moment.');
    this.name = 'GmailQuotaError';
  }
}

export class GmailBodyTooLargeError extends EmailProviderError {
  constructor() {
    super(
      'Email body is too large (HTML content exceeds 50KB). ' +
      'Ask the user to open the email directly in Gmail, or specify which part they want — ' +
      'e.g. "just the subject and sender" or "first paragraph only".'
    );
    this.name = 'GmailBodyTooLargeError';
  }
}

export class GmailSendNotAuthorizedError extends EmailProviderError {
  constructor() {
    super(
      'Gmail send permission was not granted. Please go to Settings → Connected Accounts, ' +
      'disconnect Gmail, and reconnect to allow sending emails.'
    );
    this.name = 'GmailSendNotAuthorizedError';
  }
}

// ── Constants ─────────────────────────────────────────────────────────────

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000; // refresh 5 min before expiry
const MAX_BODY_CHARS = 8000;
const MAX_HTML_BYTES = 50 * 1024; // 50KB threshold for HTML error
const QUOTA_RETRY_DELAY_MS = 1000;
const GMAIL_BATCH_URL = 'https://www.googleapis.com/batch/gmail/v1';
const BATCH_CHUNK_SIZE = 100; // Gmail batch API limit per request

// ── Per-user refresh lock (prevents concurrent refresh races) ──────────────

const refreshLocks = new Map<string, Promise<string>>();

// ── Email result types ─────────────────────────────────────────────────────
// These now live in emailProviderService (they are provider-neutral). Re-exported
// here so existing importers of gmailService keep working.

export type { EmailSummary, EmailDetail, EmailBatchResult } from './emailProviderService';

// ── GmailService ───────────────────────────────────────────────────────────

/** Longest HTML body read from a reply. A reply is text from outside, and the tag-stripping patterns it goes through are not linear. */
const MAX_REPLY_HTML_CHARS = 8_000;

/** `html` without its `<tag>...</tag>` blocks (found with indexOf, no backtracking). An unclosed block is left alone; `<header>` is not a `<head>`. */
function dropTagBlocks(html: string, tag: string): string {
  const lower = html.toLowerCase();
  const isTag = (at: number) => /[\s>/]/.test(lower[at + 1 + tag.length] ?? '>');
  let out = '';
  let i = 0;
  for (;;) {
    let open = lower.indexOf(`<${tag}`, i);
    while (open !== -1 && !isTag(open)) open = lower.indexOf(`<${tag}`, open + 1);
    if (open === -1) return out + html.slice(i);
    let close = lower.indexOf(`</${tag}`, open);
    while (close !== -1 && !/[\s>]/.test(lower[close + 2 + tag.length] ?? '>')) close = lower.indexOf(`</${tag}`, close + 1);
    if (close === -1) return out + html.slice(i);
    out += html.slice(i, open);
    const gt = html.indexOf('>', close);
    if (gt === -1) return out;
    i = gt + 1;
  }
}

/** The reply's text without its quoted history: from the first <blockquote to the last </blockquote>, found without a backtracking pattern. */
export function htmlReplyToText(original: string): string {
  // Word and Outlook put thousands of characters of CSS ahead of the text: it goes first, or the cut below would keep the CSS and lose the words.
  const html = dropTagBlocks(dropTagBlocks(original, 'head'), 'style');
  const lower = html.toLowerCase();
  const start = lower.indexOf('<blockquote');
  const end = lower.lastIndexOf('</blockquote');
  let kept = html;
  if (start !== -1 && end > start) {
    const close = html.indexOf('>', end);
    kept = `${html.slice(0, start)} ${close === -1 ? '' : html.slice(close + 1)}`;
  }
  return htmlToPlainText(kept.slice(0, MAX_REPLY_HTML_CHARS));
}

/** What an inbound mail is judged by before its body is fetched: who wrote it, what it answers, and whether it is list mail or an automatic reply. */
const INBOUND_HEADERS = ['From', 'In-Reply-To', 'References', 'Authentication-Results', 'List-Id', 'List-Unsubscribe', 'List-Post', 'Auto-Submitted', 'Precedence', 'X-Autoreply', 'X-Autorespond', 'X-Auto-Response-Suppress', 'Content-Type', 'Subject'];

export class GmailService implements IEmailService {

  // ── Token management ─────────────────────────────────────────────────────

  private async getValidAccessToken(userId: string, accountId: string): Promise<string> {
    const account = await getAccountById(accountId, userId, 'gmail');
    if (!account) throw new GmailNotConnectedError();

    const config = account.config as GmailConfig;
    const isExpiringSoon = config.token_expires_at - Date.now() < TOKEN_REFRESH_BUFFER_MS;

    if (!isExpiringSoon) {
      return config.access_token;
    }

    // Token needs refresh — use per-account lock to avoid races
    const lockKey = `${userId}:${accountId}`;
    if (refreshLocks.has(lockKey)) {
      return refreshLocks.get(lockKey)!;
    }

    const refreshPromise = this.refreshToken(userId, accountId, config).finally(() => {
      refreshLocks.delete(lockKey);
    });
    refreshLocks.set(lockKey, refreshPromise);
    return refreshPromise;
  }

  private async refreshToken(userId: string, accountId: string, config: GmailConfig): Promise<string> {
    if (!config.refresh_token) {
      throw new GmailTokenRevokedError('No refresh token available. Please reconnect your Gmail account.');
    }

    // ENG-1277: lazy load — `googleapis` pulls ~990 modules (~613ms cold) on require.
    const { google } = await import('googleapis');
    const gmailConfig = await getGmailConfig();
    const oauth2Client = new google.auth.OAuth2(
      gmailConfig.clientId,
      gmailConfig.clientSecret,
      gmailConfig.redirectUri
    );
    oauth2Client.setCredentials({
      refresh_token: config.refresh_token,
      access_token: config.access_token,
    });

    try {
      const { credentials } = await oauth2Client.refreshAccessToken();
      const newToken = credentials.access_token!;
      const expiresAt = credentials.expiry_date || Date.now() + 3600 * 1000;

      await updateAccountTokens(userId, 'gmail', {
        access_token: newToken,
        token_expires_at: expiresAt,
        // Google does not rotate refresh tokens; preserve the existing one
      }, accountId);

      return newToken;
    } catch (err: any) {
      if (
        err.message?.includes('invalid_grant') ||
        err.message?.includes('unauthorized_client') ||
        err.message?.includes('invalid_client') ||
        err.message?.includes('Token has been expired or revoked')
      ) {
        throw new GmailTokenRevokedError();
      }
      throw err; // network error — let caller handle
    }
  }

  // ── Gmail client builder ──────────────────────────────────────────────────

  private async getGmailClient(userId: string, accountId: string) {
    // ENG-1277: lazy load — `googleapis` pulls ~990 modules (~613ms cold) on require.
    const { google } = await import('googleapis');
    const token = await this.getValidAccessToken(userId, accountId);
    const gmailConfig = await getGmailConfig();
    const oauth2Client = new google.auth.OAuth2(
      gmailConfig.clientId,
      gmailConfig.clientSecret
    );
    oauth2Client.setCredentials({ access_token: token });
    return google.gmail({ version: 'v1', auth: oauth2Client });
  }

  // ── Quota-aware API call wrapper (one auto-retry on 429) ──────────────────

  private async withQuotaRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err: any) {
      if (err?.response?.status === 429) {
        await new Promise(resolve => setTimeout(resolve, QUOTA_RETRY_DELAY_MS));
        try {
          return await fn();
        } catch (retryErr: any) {
          if (retryErr?.response?.status === 429) throw Object.assign(new GmailQuotaError(), { retryAfter: retryErr.response.headers?.['retry-after'] });
          throw retryErr;
        }
      }
      throw err;
    }
  }

  // ── Message parsing helpers ───────────────────────────────────────────────

  // Encode a header value per RFC 2047 so non-ASCII characters survive transit.
  // Uses UTF-8 base64 encoded-word format: =?UTF-8?B?...?=
  private encodeMimeHeader(value: string): string {
    if (/^[\x00-\x7F]*$/.test(value)) return value; // pure ASCII — no encoding needed
    return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
  }

  /**
   * Gmail's internalDate — when GOOGLE received the message, in ms since epoch.
   * Unlike the Date header it is server-stamped, so a sender's wrong or skewed
   * clock cannot move it. Freshness decisions must use this.
   */
  private receivedAtIso(internalDate: unknown): string | undefined {
    const ms = Number(internalDate);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  }

  private getHeader(headers: Array<{ name?: string | null; value?: string | null }>, name: string): string {
    return headers.find(h => (h.name || '').toLowerCase() === name.toLowerCase())?.value || '';
  }

  private decodeBase64Url(data: string): string {
    // Gmail uses base64url (RFC 4648): replace - with + and _ with /
    const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(base64, 'base64').toString('utf-8');
  }

  private extractBody(payload: any): { text: string; mimeType: string; sizeBytes: number } {
    const mimeType: string = payload.mimeType || '';

    // Simple single-part message
    if (payload.body?.data) {
      const text = this.decodeBase64Url(payload.body.data);
      return { text, mimeType, sizeBytes: payload.body.size || Buffer.byteLength(text) };
    }

    // Multipart: prefer text/plain, fall back to text/html
    if (payload.parts && Array.isArray(payload.parts)) {
      const plainPart = payload.parts.find((p: any) => p.mimeType === 'text/plain');
      if (plainPart?.body?.data) {
        const text = this.decodeBase64Url(plainPart.body.data);
        return { text, mimeType: 'text/plain', sizeBytes: plainPart.body.size || Buffer.byteLength(text) };
      }
      const htmlPart = payload.parts.find((p: any) => p.mimeType === 'text/html');
      if (htmlPart?.body?.data) {
        const text = this.decodeBase64Url(htmlPart.body.data);
        return { text, mimeType: 'text/html', sizeBytes: htmlPart.body.size || Buffer.byteLength(text) };
      }
    }

    return { text: '[No body content]', mimeType: 'text/plain', sizeBytes: 0 };
  }

  private processBody(rawText: string, mimeType: string, sizeBytes: number): string {
    // Reject large HTML bodies — caller must ask user what they want
    if (mimeType === 'text/html' && sizeBytes > MAX_HTML_BYTES) {
      throw new GmailBodyTooLargeError();
    }

    // Truncate long plain text
    if (rawText.length > MAX_BODY_CHARS) {
      return rawText.slice(0, MAX_BODY_CHARS) + '\n...[truncated]';
    }

    return rawText;
  }

  private hasAttachmentParts(payload: any): boolean {
    if (!payload.parts) return false;
    return payload.parts.some((p: any) =>
      p.filename && p.filename.length > 0 && p.mimeType !== 'text/plain' && p.mimeType !== 'text/html'
    );
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Search emails using Gmail search syntax (e.g. "from:alice@example.com subject:invoice")
   */
  async searchEmails(userId: string, accountId: string, query: string, maxResults = 10): Promise<EmailSummary[]> {
    const gmail = await this.getGmailClient(userId, accountId);

    const listData = await this.withQuotaRetry(() =>
      gmail.users.messages.list({ userId: 'me', q: query, maxResults })
    );

    const messages = listData.data.messages || [];
    if (messages.length === 0) return [];

    // Single batch request for all metadata instead of N individual calls
    const token = await this.getValidAccessToken(userId, accountId);
    return this.batchFetchSummaries(token, messages as Array<{ id: string; threadId: string }>);
  }

  /**
   * Get the full content of a specific email by ID
   */
  async getEmail(userId: string, accountId: string, messageId: string): Promise<EmailDetail> {
    const gmail = await this.getGmailClient(userId, accountId);

    const detail = await this.withQuotaRetry(() =>
      gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' })
    );

    const payload = detail.data.payload || {};
    const headers = (payload.headers || []) as Array<{ name?: string | null; value?: string | null }>;
    const { text, mimeType, sizeBytes } = this.extractBody(payload);
    const body = this.processBody(text, mimeType, sizeBytes); // may throw GmailBodyTooLargeError

    return {
      id: messageId,
      threadId: detail.data.threadId || '',
      subject: this.getHeader(headers, 'Subject') || '(no subject)',
      from: this.getHeader(headers, 'From'),
      to: this.getHeader(headers, 'To'),
      cc: this.getHeader(headers, 'Cc'),
      date: this.getHeader(headers, 'Date'),
      receivedAt: this.receivedAtIso(detail.data.internalDate),
      snippet: detail.data.snippet || '',
      body,
      hasAttachments: this.hasAttachmentParts(payload),
    };
  }

  // ── Batch helpers ─────────────────────────────────────────────────────────

  /**
   * Build a multipart/mixed body for Gmail batch API.
   * Each part is a GET request for one message.
   * format='full' fetches full message; format='metadata' fetches headers only.
   */
  private buildBatchRequestBody(
    messageIds: string[],
    boundary: string,
    format: 'full' | 'metadata' = 'full',
    metadataHeaders: string[] = []
  ): string {
    const parts = messageIds.map((id, i) => {
      let url = `/gmail/v1/users/me/messages/${id}?format=${format}`;
      if (format === 'metadata' && metadataHeaders.length > 0) {
        url += '&' + metadataHeaders.map(h => `metadataHeaders=${encodeURIComponent(h)}`).join('&');
      }
      return [
        `--${boundary}`,
        'Content-Type: application/http',
        `Content-ID: <item${i + 1}>`,
        '',
        `GET ${url}`,
        '',
      ].join('\r\n');
    });
    return parts.join('\r\n') + `\r\n--${boundary}--`;
  }

  /**
   * Parse a multipart/mixed batch response from Gmail.
   * Returns raw parsed JSON body for each part, preserving original order.
   */
  private parseBatchResponse(responseText: string, boundary: string): Array<{ status: number; body: any }> {
    const delimiter = `--${boundary}`;
    const parts = responseText.split(delimiter).slice(1); // skip preamble
    const results: Array<{ status: number; body: any }> = [];

    for (const part of parts) {
      if (part.trim() === '--' || part.trim() === '') continue;

      // Each part: MIME headers \r\n\r\n HTTP-response-line \r\n HTTP-headers \r\n\r\n JSON-body
      const innerHttpStart = part.indexOf('\r\n\r\n');
      if (innerHttpStart === -1) continue;
      const innerHttp = part.slice(innerHttpStart + 4);

      const statusLineEnd = innerHttp.indexOf('\r\n');
      const statusLine = innerHttp.slice(0, statusLineEnd); // e.g. "HTTP/1.1 200 OK"
      const statusCode = parseInt(statusLine.split(' ')[1], 10) || 500;

      const bodyStart = innerHttp.indexOf('\r\n\r\n');
      const rawBody = bodyStart !== -1 ? innerHttp.slice(bodyStart + 4).trim() : '';

      let body: any = null;
      try { body = JSON.parse(rawBody); } catch { /* malformed — leave null */ }

      results.push({ status: statusCode, body });
    }

    return results;
  }

  /**
   * Execute a single Gmail batch HTTP request, with one quota-retry on 429.
   * Returns the parsed multipart parts.
   */
  private async doBatchRequest(
    token: string,
    requestBody: string,
    boundary: string
  ): Promise<Array<{ status: number; body: any }>> {
    const headers = {
      'Authorization': `Bearer ${token}`,
      'Content-Type': `multipart/mixed; boundary="${boundary}"`,
    };

    const doFetch = () => fetch(GMAIL_BATCH_URL, { method: 'POST', headers, body: requestBody });

    let response = await doFetch();
    if (response.status === 429) {
      await new Promise(resolve => setTimeout(resolve, QUOTA_RETRY_DELAY_MS));
      response = await doFetch();
      if (response.status === 429) throw new GmailQuotaError();
    }

    const responseText = await response.text();
    const responseBoundary = response.headers.get('content-type')?.match(/boundary=([^\s;,"]+)/)?.[1] ?? '';
    return this.parseBatchResponse(responseText, responseBoundary);
  }

  /**
   * Batch-fetch metadata (Subject, From, Date) for a list of messages.
   * Uses a single HTTP request instead of N individual calls.
   * Messages that fail are silently skipped (partial results are fine for summaries).
   */
  private async batchFetchSummaries(
    token: string,
    messages: Array<{ id: string; threadId: string }>
  ): Promise<EmailSummary[]> {
    if (messages.length === 0) return [];

    const ids = messages.map(m => m.id);
    const boundary = `batch_gmail_meta_${Date.now()}`;
    const requestBody = this.buildBatchRequestBody(ids, boundary, 'metadata', ['Subject', 'From', 'Date', 'To', 'Cc']);
    const parts = await this.doBatchRequest(token, requestBody, boundary);

    const results: EmailSummary[] = [];
    for (let i = 0; i < messages.length; i++) {
      const part = parts[i];
      if (!part || part.status !== 200 || !part.body) continue; // skip failed
      const headers = (part.body.payload?.headers || []) as Array<{ name?: string | null; value?: string | null }>;
      results.push({
        id: messages[i].id,
        threadId: messages[i].threadId,
        subject: this.getHeader(headers, 'Subject') || '(no subject)',
        from: this.getHeader(headers, 'From'),
        date: this.getHeader(headers, 'Date'),
        receivedAt: this.receivedAtIso(part.body.internalDate),
        snippet: part.body.snippet || '',
        to: this.getHeader(headers, 'To'),
        cc: this.getHeader(headers, 'Cc'),
      });
    }
    return results;
  }

  /**
   * Fetch multiple messages in a single Gmail batch HTTP request.
   * Automatically chunks into groups of 100 (Gmail's batch limit).
   * Returns results in the same order as the input messageIds.
   */
  async getEmails(userId: string, accountId: string, messageIds: string[]): Promise<EmailBatchResult[]> {
    if (messageIds.length === 0) return [];

    const token = await this.getValidAccessToken(userId, accountId);
    const results: EmailBatchResult[] = [];

    // Process in chunks of BATCH_CHUNK_SIZE
    for (let i = 0; i < messageIds.length; i += BATCH_CHUNK_SIZE) {
      const chunk = messageIds.slice(i, i + BATCH_CHUNK_SIZE);
      const boundary = `batch_gmail_${Date.now()}_${i}`;
      const requestBody = this.buildBatchRequestBody(chunk, boundary);

      const parts = await this.doBatchRequest(token, requestBody, boundary);

      for (let j = 0; j < chunk.length; j++) {
        const id = chunk[j];
        const part = parts[j];

        if (!part || part.status !== 200 || !part.body) {
          const errMsg = part?.body?.error?.message || `Failed to fetch message (HTTP ${part?.status ?? 'unknown'})`;
          results.push({ id, error: errMsg });
          continue;
        }

        try {
          const data = part.body;
          const payload = data.payload || {};
          const headers = (payload.headers || []) as Array<{ name?: string | null; value?: string | null }>;
          const { text, mimeType, sizeBytes } = this.extractBody(payload);
          const emailBody = this.processBody(text, mimeType, sizeBytes);

          results.push({
            id,
            threadId: data.threadId || '',
            subject: this.getHeader(headers, 'Subject') || '(no subject)',
            from: this.getHeader(headers, 'From'),
            to: this.getHeader(headers, 'To'),
            cc: this.getHeader(headers, 'Cc'),
            date: this.getHeader(headers, 'Date'),
            receivedAt: this.receivedAtIso(data.internalDate),
            snippet: data.snippet || '',
            body: emailBody,
            hasAttachments: this.hasAttachmentParts(payload),
          });
        } catch (parseErr: any) {
          // e.g. GmailBodyTooLargeError for one message — don't fail the whole batch
          results.push({ id, error: parseErr.message });
        }
      }
    }

    return results;
  }

  /**
   * List recent emails from a Gmail label/folder (default: INBOX)
   */
  async listEmails(userId: string, accountId: string, folder = 'INBOX', maxResults = 20): Promise<EmailSummary[]> {
    const gmail = await this.getGmailClient(userId, accountId);

    const listData = await this.withQuotaRetry(() =>
      gmail.users.messages.list({ userId: 'me', labelIds: [folder], maxResults })
    );

    const messages = listData.data.messages || [];
    if (messages.length === 0) return [];

    // Single batch request for all metadata instead of N individual calls
    const token = await this.getValidAccessToken(userId, accountId);
    return this.batchFetchSummaries(token, messages as Array<{ id: string; threadId: string }>);
  }

  // ── Sent-message correlation (ENG-3401) ───────────────────────────────────

  /** Text of a message's own parts. An attached or returned original (message/rfc822) is not its text. */
  private collectThreadText(part: gmail_v1.Schema$MessagePart | undefined, out: { plain: string[]; html: string[]; status: string[] }): void {
    const type = String(part?.mimeType || '').toLowerCase();
    if (type === 'message/rfc822' || type === 'text/rfc822-headers') return;
    if (type === 'message/delivery-status') {
      const collect = (p: gmail_v1.Schema$MessagePart): void => {
        out.status.push(''); // every sub-part (a per-message group, one per recipient) is its own block: blocks are separated by a blank line
        for (const h of p.headers || []) out.status.push(`${h.name}: ${h.value}`);
        if (p.body?.data) out.status.push(this.decodeBase64Url(p.body.data));
        (p.parts || []).forEach(collect);
      };
      if (part) collect(part);
      return;
    }
    if (part?.body?.data && !part.filename) {
      if (type === 'text/plain') out.plain.push(this.decodeBase64Url(part.body.data));
      if (type === 'text/html') out.html.push(this.decodeBase64Url(part.body.data));
    }
    for (const child of part?.parts || []) this.collectThreadText(child, out);
  }

  /** One Gmail message as the reply check reads it. `sentId` is the message the enrollment sent, when this is its thread. */
  private toThreadMessage(m: gmail_v1.Schema$Message, sentId?: string): ThreadMessage {
    const headers: Record<string, string | string[]> = {};
    for (const h of m.payload?.headers || []) {
      if (h.name) headers[h.name.toLowerCase()] = h.value || '';
    }
    const text = { plain: [] as string[], html: [] as string[], status: [] as string[] };
    this.collectThreadText(m.payload, text);
    const labels = m.labelIds || [];
    return {
      id: m.id || '',
      isCorrelatedSend: !!sentId && m.id === sentId,
      fromMailbox: labels.includes('SENT') || labels.includes('DRAFT'),
      from: String(headers.from || ''),
      subject: String(headers.subject || ''),
      headers,
      // Quoted history sits in <blockquote>; drop it so the quoted mail is not read as the reply.
      bodyText: text.plain.join('\n').trim() || htmlReplyToText(text.html.join('\n')),
      deliveryStatusText: text.status.join('\n') || undefined,
      receivedAt: this.receivedAtIso(m.internalDate),
      labelIds: labels,
      authenticationResults: (m.payload?.headers || []).find((h) => h.name?.toLowerCase() === 'authentication-results')?.value || undefined,
      toHeaders: (m.payload?.headers || []).filter((h) => h.name?.toLowerCase() === 'to').map((h) => h.value || ''),
      fromHeaders: (m.payload?.headers || []).filter((h) => h.name?.toLowerCase() === 'from').map((h) => h.value || ''),
    };
  }

  async getSentThread(userId: string, accountId: string, ref: SentMessageRef): Promise<ThreadMessage[]> {
    if (!ref.threadId) throw new Error('Gmail sent message has no thread id');
    const gmail = await this.getGmailClient(userId, accountId);
    const { data } = await this.withQuotaRetry(() =>
      gmail.users.threads.get({ userId: 'me', id: ref.threadId!, format: 'full' })
    );
    if (!data.messages?.length) throw new Error('Gmail returned an empty thread');
    return data.messages.map((m) => this.toThreadMessage(m, ref.messageId));
  }

  /**
   * Mail this mailbox received from one address since a time, in any conversation. A reply that changes the subject ("Re: [EXTERNAL] ...")
   * starts a new Gmail conversation, which the sent message's own thread never shows. At most the ten newest.
   */
  async findInboundFrom(userId: string, accountId: string, query: { from: string; after: Date }): Promise<ThreadMessage[]> {
    // The address goes into a Gmail search: only a plain address is searched for, never one that could carry search operators.
    if (!/^[^\s()"<>{}:,;\\]+@[^\s()"<>{}:,;\\]+$/.test(query.from)) return []; // an apostrophe is part of a real address (o'brien@...) and is not a search operator
    const gmail = await this.getGmailClient(userId, accountId);
    const after = Math.floor(query.after.getTime() / 1000);
    const { data } = await this.withQuotaRetry(() =>
      gmail.users.messages.list({ userId: 'me', q: `from:${query.from} after:${after} -in:sent -in:drafts -in:spam`, maxResults: 10, includeSpamTrash: true })
    );
    const out: ThreadMessage[] = [];
    for (const ref of data.messages || []) {
      if (!ref.id) continue;
      const { data: m } = await this.withQuotaRetry(() => gmail.users.messages.get({ userId: 'me', id: ref.id!, format: 'full' }));
      out.push(this.toThreadMessage(m));
    }
    return out;
  }

  /**
   * ENG-3401 (dripSpamReplyCheck only): mail from one address that Gmail filed in Spam since a time, newest first, at most `max`, HEADERS ONLY
   * (format metadata: no body is fetched). One list call, then one metadata read per message. No retry and no other effect: any failure throws to
   * the caller, which treats it as "nothing found". Read-only. Kept apart from findInboundFrom, whose search and results stay exactly as they are.
   */
  async listSpamFrom(userId: string, accountId: string, query: { from: string; after: Date; max: number }, signal?: AbortSignal): Promise<ThreadMessage[]> {
    if (!/^[^\s()"<>{}:,;\\]+@[^\s()"<>{}:,;\\]+$/.test(query.from)) return []; // as findInboundFrom: only a plain address is searched for
    const gmail = await this.getGmailClient(userId, accountId);
    const after = Math.floor(query.after.getTime() / 1000);
    const max = Math.max(1, Math.min(Math.floor(query.max) || 1, 10));
    if (signal?.aborted) throw new Error('aborted');
    const { data } = await gmail.users.messages.list({ userId: 'me', q: `in:spam from:${query.from} after:${after}`, maxResults: max, includeSpamTrash: true });
    const out: ThreadMessage[] = [];
    for (const ref of (data.messages || []).slice(0, max)) {
      if (!ref.id) continue;
      if (signal?.aborted) throw new Error('aborted');
      const { data: m } = await gmail.users.messages.get({ userId: 'me', id: ref.id, format: 'metadata' });
      out.push(this.toThreadMessage(m));
    }
    return out;
  }

  /** ENG-3401 (dripSpamReplyCheck only): one message of this mailbox, HEADERS ONLY (format metadata). No retry; a failure throws. Read-only. */
  async getMessageHeaders(userId: string, accountId: string, messageId: string, signal?: AbortSignal): Promise<ThreadMessage> {
    const gmail = await this.getGmailClient(userId, accountId);
    if (signal?.aborted) throw new Error('aborted');
    const { data } = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'metadata' });
    return this.toThreadMessage(data, messageId);
  }

  /** Delivery-failure notices this mailbox received since a time (mailer-daemon / postmaster), newest first. Read-only. */
  async findDeliveryFailures(userId: string, accountId: string, query: { after: Date; max?: number; skip?: (messageId: string) => boolean }): Promise<ThreadMessage[]> {
    const gmail = await this.getGmailClient(userId, accountId);
    const after = Math.floor(query.after.getTime() / 1000);
    const max = Math.max(1, Math.min(query.max ?? 50, 100));
    const out: ThreadMessage[] = [];
    // Newest first, a page at a time: ids already handled are skipped, so a mailbox with more notices than one page still gets all of them read over the runs.
    let pageToken: string | undefined;
    for (let page = 0; page < 5 && out.length < max; page++) {
      const { data } = await this.withQuotaRetry(() =>
        gmail.users.messages.list({ userId: 'me', q: `(from:mailer-daemon OR from:postmaster) after:${after} -in:sent -in:drafts`, maxResults: 50, includeSpamTrash: true, pageToken })
      );
      for (const ref of data.messages || []) {
        if (out.length >= max) break;
        if (!ref.id || query.skip?.(ref.id)) continue;
        const { data: m } = await this.withQuotaRetry(() => gmail.users.messages.get({ userId: 'me', id: ref.id!, format: 'full' }));
        out.push(this.toThreadMessage(m));
      }
      pageToken = data.nextPageToken || undefined;
      if (!pageToken) break;
    }
    return out;
  }

  /** The headers of mail this mailbox received since a time, newest first, without the bodies (which are read only for a reply to an email we sent). Read-only. */
  async listInboundHeaders(userId: string, accountId: string, query: { after: Date; max?: number; skip?: (messageId: string) => boolean; cut?: { value: boolean } }): Promise<ThreadMessage[]> {
    const gmail = await this.getGmailClient(userId, accountId);
    const after = Math.floor(query.after.getTime() / 1000);
    const max = Math.max(1, Math.min(query.max ?? 100, 200));
    const out: ThreadMessage[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5 && out.length < max; page++) {
      const { data } = await this.withQuotaRetry(() =>
        gmail.users.messages.list({ userId: 'me', q: `after:${after} -in:sent -in:drafts -in:chats -in:spam -in:trash`, maxResults: 500, pageToken })
      );
      for (const ref of data.messages || []) {
        if (out.length >= max) break;
        if (!ref.id || query.skip?.(ref.id)) continue;
        const { data: m } = await this.withQuotaRetry(() =>
          gmail.users.messages.get({ userId: 'me', id: ref.id!, format: 'metadata', metadataHeaders: INBOUND_HEADERS })
        );
        out.push(this.toThreadMessage(m));
      }
      pageToken = data.nextPageToken || undefined;
      if (!pageToken) break;
    }
    // ENG-3401: the window was not read to its end (the message cap, or the page cap with more pages left). A message at the cap counts as a cut: it cannot be told apart.
    if (query.cut && (out.length >= max || pageToken)) query.cut.value = true;
    return out;
  }

  /** One message in full, by its Gmail id. Read-only. */
  async getInboundMessage(userId: string, accountId: string, messageId: string): Promise<ThreadMessage> {
    const gmail = await this.getGmailClient(userId, accountId);
    const { data } = await this.withQuotaRetry(() => gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' }));
    return this.toThreadMessage(data);
  }

  /** The subject and recipients of an email this mailbox sent, by its Message-ID header; null when the Sent folder has no such message. Read-only. */
  async getSentRecipients(userId: string, accountId: string, rfc822MessageId: string): Promise<{ recipients: string[]; subject: string; from: string; id: string } | null> {
    const id = String(rfc822MessageId ?? '').trim().replace(/^<|>$/g, '');
    // The id goes into a Gmail search: only a plain Message-ID is searched for, never one that could carry search operators.
    if (!id || id.length > 300 || !/^[^\s<>()"{}\\:]+$/.test(id)) return null;
    const gmail = await this.getGmailClient(userId, accountId);
    const { data } = await this.withQuotaRetry(() =>
      gmail.users.messages.list({ userId: 'me', q: `rfc822msgid:${id} in:sent`, maxResults: 1, includeSpamTrash: true })
    );
    const ref = data.messages?.[0];
    if (!ref?.id) return null;
    const { data: m } = await this.withQuotaRetry(() =>
      gmail.users.messages.get({ userId: 'me', id: ref.id!, format: 'metadata', metadataHeaders: ['To', 'Cc', 'Bcc', 'Subject', 'From', 'Message-ID'] })
    );
    // The Message-ID was written by whoever sent the notice, and Gmail's search is a query language, not an equality test: what it returns is a CANDIDATE. It counts as "this mailbox sent the
    // cited email" only when it carries exactly one Message-ID header that is the cited id, character for character. (Otherwise a search operator that slips through the character filter could
    // bring back an unrelated sent email, whose recipients would then be taken as proof.)
    const ids = (m.payload?.headers || []).filter((h) => h.name?.toLowerCase() === 'message-id').map((h) => String(h.value ?? '').trim().replace(/^<|>$/g, ''));
    if (ids.length !== 1 || ids[0] !== id) return null;
    // And it must really be in Sent by its label, not only because the search said `in:sent` (the search text holds the stranger's id).
    if (!(m.labelIds || []).includes('SENT')) return null;
    const header = (name: string) => (m.payload?.headers || []).filter((h) => h.name?.toLowerCase() === name).map((h) => h.value || '').join(', ');
    // One plainly written mailbox per entry; a quoted local part, a comment or an address inside a display name is not a recipient (see strictAddress).
    const recipients = [header('to'), header('cc'), header('bcc')].flatMap((h) => plainMailboxList(h));
    return { recipients: [...new Set(recipients)], subject: header('subject'), from: header('from'), id: ref.id };
  }

  /**
   * What a reply to one message this mailbox sent needs: its thread, its Message-ID (In-Reply-To), the References chain and its subject. Null when Gmail no
   * longer has it (404) or it carries no Message-ID (nothing to cite). Other errors are thrown.
   */
  async getReplyThread(userId: string, accountId: string, ref: SentMessageRef, signal?: AbortSignal): Promise<ReplyThread | null> {
    if (!ref.messageId) return null;
    const gmail = await this.getGmailClient(userId, accountId);
    let data: gmail_v1.Schema$Message;
    try {
      ({ data } = await this.withQuotaRetry(() =>
        gmail.users.messages.get({ userId: 'me', id: ref.messageId, format: 'metadata', metadataHeaders: ['Message-ID', 'References', 'Subject'] }, { signal })
      ));
    } catch (err: any) {
      if (err?.code === 404 || err?.response?.status === 404) return null;
      throw err;
    }
    const headers = (data.payload?.headers || []) as Array<{ name?: string | null; value?: string | null }>;
    const messageId = this.getHeader(headers, 'Message-ID').replace(/[\r\n]+/g, ' ').trim();
    if (!messageId || !data.threadId) return null;
    const references = this.getHeader(headers, 'References').replace(/[\r\n]+/g, ' ').trim();
    return {
      subject: this.getHeader(headers, 'Subject'),
      threadId: data.threadId,
      inReplyTo: messageId,
      references: references ? `${references} ${messageId}` : messageId,
    };
  }

  /**
   * Send a new email or reply to an existing thread.
   * Requires gmail.send scope — throws GmailSendNotAuthorizedError if not granted.
   */
  async sendEmail(userId: string, accountId: string, params: SendEmailParams): Promise<SentEmailResult> {
    if (params.dispatch) params.dispatch.started = false;
    // Verify send scope was granted before touching the API
    const account = await getAccountById(accountId, userId, 'gmail');
    if (!account) throw new GmailNotConnectedError();
    const config = account.config as GmailConfig;
    const hasSendScope = (config.granted_scopes || []).some(s => s.includes('gmail.send'));
    if (!hasSendScope) throw new GmailSendNotAuthorizedError();

    const gmail = await this.getGmailClient(userId, accountId);

    // Normalise recipient lists
    const toStr = Array.isArray(params.to) ? params.to.join(', ') : params.to;
    const ccStr = params.cc ? (Array.isArray(params.cc) ? params.cc.join(', ') : params.cc) : undefined;
    const bccStr = params.bcc ? (Array.isArray(params.bcc) ? params.bcc.join(', ') : params.bcc) : undefined;

    // Thread continuation: fetch original message for threadId + reply headers
    let threadId: string | undefined;
    let inReplyTo: string | undefined;
    let references: string | undefined;

    if (params.replyThread) {
      // Already read by getReplyThread (a sequence follow-up): no second read of the original.
      threadId = params.replyThread.threadId || undefined;
      inReplyTo = params.replyThread.inReplyTo || undefined;
      references = params.replyThread.references || inReplyTo;
    } else if (params.replyToMessageId) {
      const original = await this.withQuotaRetry(() =>
        gmail.users.messages.get({
          userId: 'me',
          id: params.replyToMessageId!,
          format: 'metadata',
          metadataHeaders: ['Message-ID', 'References'],
        }, { signal: params.signal })
      );
      threadId = original.data.threadId || undefined;
      const origHeaders = (original.data.payload?.headers || []) as Array<{ name?: string | null; value?: string | null }>;
      const origMessageId = this.getHeader(origHeaders, 'Message-ID');
      const origReferences = this.getHeader(origHeaders, 'References');
      if (origMessageId) {
        inReplyTo = origMessageId;
        references = origReferences ? `${origReferences} ${origMessageId}` : origMessageId;
      }
    }

    // Build RFC 2822 raw message
    const contentType = params.isHtml ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    if (/[\r\n]/.test(`${toStr}${ccStr ?? ''}${bccStr ?? ''}`)) throw new Error('A recipient address contains a line break');
    const headerLines: string[] = [
      `To: ${toStr}`,
      `Subject: ${this.encodeMimeHeader(String(params.subject).replace(/[\r\n]+/g, ' '))}`, // a line break in a subject would add headers (a Bcc the recipient checks never see)
      'MIME-Version: 1.0',
      `Content-Type: ${contentType}`,
    ];
    if (ccStr) headerLines.push(`Cc: ${ccStr}`);
    if (bccStr) headerLines.push(`Bcc: ${bccStr}`);
    if (inReplyTo) headerLines.push(`In-Reply-To: ${String(inReplyTo).replace(/[\r\n]+/g, ' ')}`);
    if (references) headerLines.push(`References: ${String(references).replace(/[\r\n]+/g, ' ')}`);
    // ENG-2367: caller-supplied headers; CR/LF stripped so a value can't inject extra headers.
    for (const [name, value] of Object.entries(params.headers || {})) {
      const safeName = name.replace(/[^A-Za-z0-9-]/g, '');
      if (safeName) headerLines.push(`${safeName}: ${String(value).replace(/[\r\n]+/g, ' ')}`);
    }
    headerLines.push('', params.body);

    const rawMessage = headerLines.join('\r\n');
    const encoded = Buffer.from(rawMessage)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    if (params.dispatch) params.dispatch.started = true;
    const result = await this.withQuotaRetry(() =>
      gmail.users.messages.send({
        userId: 'me',
        requestBody: {
          raw: encoded,
          ...(threadId ? { threadId } : {}),
        },
      }, { signal: params.signal })
    );

    // ENG-3401: an outreach send is recorded by the id Gmail gave it, with the lead addresses it went to, so a reply to it can be told from a reply to any other
    // email, and only a lead's reply counts (not a colleague on Cc who replies to all). Nothing is added to the message. Detached and bounded: the send never waits
    // for it, and a failed record is logged and counted, never thrown (the email went out; a reply to it then stops nobody; see the dev note).
    if (params.outreach && result.data.id) {
      const leads = params.outreach === true ? [params.to].flat().flatMap((t) => plainMailboxList(String(t ?? ''))) : params.outreach.leads;
      recordOutreachSent(accountId, result.data.id, userId, leads);
    }

    return {
      messageId: result.data.id || '',
      threadId: result.data.threadId || '',
    };
  }
}

export const gmailService = new GmailService();
