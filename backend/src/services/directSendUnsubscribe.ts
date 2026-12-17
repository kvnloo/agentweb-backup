/**
 * ENG-3401: a direct send to exactly one lead carries an unsubscribe link (and, where the mailbox provider can set it, a one-click
 * List-Unsubscribe header), as sequence and group emails already do. Cold outreach from Emma (the `email` tool, POST /api/emma/email) had
 * neither, so a recipient's only way out was a reply nobody read.
 *
 * Scope, strict and small: only when the send has exactly ONE recipient (to only, no cc or bcc: one link must name one person) and that address
 * is a lead of ours (the caller's, the mailbox owner's or their org's). Any other send (a colleague, a group, a customer's own correspondence)
 * is unchanged. The link and header are the same signed ones sequences use (utils/unsubscribeUrl), so the existing public route marks THAT lead
 * unsubscribed (reason opted-out, by lead-self). Outlook (Microsoft Graph) cannot set List-Unsubscribe, so an Outlook send gets the link only.
 */
import { addressesOf, ourLeadRowsFor } from './contactGuard';
import { injectUnsubscribeUrl } from '../utils/emailVariables';
import { listUnsubscribeHeaders, signOneClickUnsubscribeUrl, signUnsubscribeUrl } from '../utils/unsubscribeUrl';

export interface DirectSendUnsubscribe {
  body: string;
  headers?: Record<string, string>;
}

const hasRecipients = (value: unknown): boolean => addressesOf(value).length > 0;

/** The body (with an unsubscribe link) and headers for a direct send, or the body unchanged when the send is not to exactly one lead of ours. */
export async function unsubscribeForDirectSend(
  input: { userIds: Array<string | undefined>; to: unknown; cc?: unknown; bcc?: unknown; body: string; isHtml?: boolean },
  deps: { leadRows?: typeof ourLeadRowsFor; customerFrontendUrl?: string; backendUrl?: string } = {},
): Promise<DirectSendUnsubscribe> {
  // The guard's reader also returns the part after an apostrophe (o'brien@ is looked up as brien@ too): that reading is not a second person.
  const read = addressesOf(input.to);
  const recipients = read.filter((a) => !read.some((b) => b !== a && b.endsWith(`'${a}`)));
  if (recipients.length !== 1 || hasRecipients(input.cc) || hasRecipients(input.bcc)) return { body: input.body };
  const rows = await (deps.leadRows ?? ourLeadRowsFor)(input.userIds, recipients[0]);
  // The newest row when the address is in several of our lists (the public route marks the row it names; the do-not-contact guard reads every row).
  const lead = [...rows].filter((r) => r?.listId && r?.leadId).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  if (!lead) return { body: input.body };
  const ids = { listId: String(lead.listId), leadId: String(lead.leadId), email: String(lead.email ?? recipients[0]) };
  const unsubscribeUrl = signUnsubscribeUrl({ baseUrl: deps.customerFrontendUrl ?? process.env.CUSTOMER_FRONTEND_URL ?? 'https://app.agentweb.pro', ...ids });
  const oneClickUrl = signOneClickUnsubscribeUrl({ baseUrl: deps.backendUrl ?? process.env.BACKEND_URL ?? 'https://api.agentweb.pro', ...ids });
  const body = input.isHtml
    ? injectUnsubscribeUrl(input.body, unsubscribeUrl)
    : `${input.body.replace(/\s+$/, '')}\n\n--\nUnsubscribe: ${unsubscribeUrl}\n`;
  return { body, headers: listUnsubscribeHeaders(oneClickUrl) };
}
