/**
 * ENG-3401: a direct send to exactly one lead carries an unsubscribe link (and, where the mailbox provider can set it, a one-click
 * List-Unsubscribe header), as sequence and group emails already do. Cold outreach from Emma (the `email` tool, POST /api/emma/email) had
 * neither, so a recipient's only way out was a reply nobody read.
 *
 * Scope, strict and small: only when the send has exactly ONE recipient (to only, no cc or bcc: one link must name one person) and that address
 * is a lead of ours (the caller's, the mailbox owner's or their org's). Any other send (a colleague, a group, a customer's own correspondence)
 * is unchanged. The link and header are the same signed ones sequences use (utils/unsubscribeUrl), so the existing public route marks THAT lead
 * unsubscribed (reason opted-out, by lead-self). Outlook (Microsoft Graph) cannot set List-Unsubscribe, so an Outlook send gets the link only.
 *
 * The company mailing address (CAN-SPAM, services/mailingAddress) goes in the same footer when the caller passes it. outreachFooterForLead does the same
 * for the other single sends to a lead (Emma's lead-draft send, send_email_to_lead, the CRM lead panel's send), on their HTML and text parts both.
 */
import { addressesOf, ourLeadRowsFor } from './contactGuard';
import { appendMailingAddressHtml, appendMailingAddressText, defaultUnsubscribeFooterHtml, injectUnsubscribeUrl } from '../utils/emailVariables';
import { listUnsubscribeHeaders, signOneClickUnsubscribeUrl, signUnsubscribeUrl } from '../utils/unsubscribeUrl';

export interface DirectSendUnsubscribe {
  body: string;
  headers?: Record<string, string>;
}

/** The written pieces of a to/cc/bcc value that hold an address (a comma or semicolon separated string, or an array of them). */
const writtenPieces = (value: unknown): string[] =>
  (Array.isArray(value) ? value.flat(Infinity) : [value]).filter((v): v is string => typeof v === 'string')
    .flatMap((v) => v.split(/[,;]/)).map((p) => p.trim()).filter((p) => p.includes('@'));

const PLACEHOLDER = /\{\{unsubscribe(?:Url|_url)\}\}/gi;

/** The body (with an unsubscribe link) and headers for a direct send, or the body unchanged when the send is not to exactly one lead of ours. */
export async function unsubscribeForDirectSend(
  input: { userIds: Array<string | undefined>; to: unknown; cc?: unknown; bcc?: unknown; body: string; isHtml?: unknown; /** The company address for the footer (mailingAddress.ts); none: as before. */ mailingAddress?: string | null },
  deps: { leadRows?: typeof ourLeadRowsFor; customerFrontendUrl?: string; backendUrl?: string } = {},
): Promise<DirectSendUnsubscribe> {
  // Exactly one person: one written address in `to` and none in cc or bcc. The guard's reader also returns the part after an apostrophe (o'brien@ is
  // looked up as brien@ too), so the people read must collapse to one address too; two written pieces (o'neil@ and neil@) are two people.
  if (writtenPieces(input.to).length !== 1 || writtenPieces(input.cc).length > 0 || writtenPieces(input.bcc).length > 0) return { body: input.body };
  const read = addressesOf(input.to);
  const recipients = read.filter((a) => !read.some((b) => b !== a && b.endsWith(`'${a}`)));
  if (recipients.length !== 1 || addressesOf(input.cc).length > 0 || addressesOf(input.bcc).length > 0) return { body: input.body };
  const rows = await (deps.leadRows ?? ourLeadRowsFor)(input.userIds, recipients[0]);
  // The newest row is named; the public route then marks EVERY row of ours with this address (one person opts out once, for every list).
  const lead = [...rows].filter((r) => r?.listId && r?.leadId).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  if (!lead) return { body: input.body };
  const ids = { listId: String(lead.listId), leadId: String(lead.leadId), email: String(lead.email ?? recipients[0]) };
  const unsubscribeUrl = signUnsubscribeUrl({ baseUrl: deps.customerFrontendUrl || process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro', ...ids });
  const oneClickUrl = signOneClickUnsubscribeUrl({ baseUrl: deps.backendUrl || process.env.BACKEND_URL || 'https://api.agentweb.pro', ...ids });
  // The agent's own links are never rewritten (a link whose text mentions "unsubscribe" may point somewhere else): only an explicit placeholder is
  // replaced; otherwise the standard footer (HTML) or a last line (text) is added.
  const html = !!input.isHtml; // the same truthiness the mailbox providers use
  return { body: withLinkAndAddress(input.body, html, unsubscribeUrl, input.mailingAddress ?? null), headers: listUnsubscribeHeaders(oneClickUrl) };
}

const HAS_PLACEHOLDER = /\{\{unsubscribe(?:Url|_url)\}\}/i;

/**
 * One body with its unsubscribe link and (when given) the company address. The agent's own links are never rewritten (a link whose text mentions
 * "unsubscribe" may point somewhere else): only an explicit placeholder is replaced, and the address line then follows the body; otherwise the standard
 * footer (HTML, the address its first line) or a last block (text) is added. Without an address the result is exactly what it was before the address.
 */
export function withLinkAndAddress(body: string, isHtml: boolean, unsubscribeUrl: string, mailingAddress: string | null): string {
  if (HAS_PLACEHOLDER.test(body)) {
    const linked = body.replace(PLACEHOLDER, () => unsubscribeUrl);
    return isHtml ? appendMailingAddressHtml(linked, mailingAddress) : appendMailingAddressText(linked, mailingAddress);
  }
  if (isHtml) {
    const footer = defaultUnsubscribeFooterHtml(unsubscribeUrl, mailingAddress);
    return /<\/body>/i.test(body) ? body.replace(/<\/body>/i, () => `${footer}</body>`) : `${body}${footer}`;
  }
  // trimEnd: /\s+$/ is quadratic on a long run of spaces
  return `${body.trimEnd()}\n\n--\n${mailingAddress ? `${mailingAddress}\n` : ''}Unsubscribe: ${unsubscribeUrl}\n`;
}

export interface LeadOutreachFooter {
  html?: string;
  text?: string;
  /** List-Unsubscribe headers, when a lead was found to sign the link for. */
  headers?: Record<string, string>;
}

/**
 * The HTML and text parts of a single send to a lead with the signed unsubscribe link (and List-Unsubscribe headers) and the company address. `lead`
 * names the row when the caller has it (the lead panel, a lead's draft); otherwise the newest of our rows for `to`, as unsubscribeForDirectSend does.
 * An empty part stays absent (a footer alone must never become the HTML part of a text email). No lead row found: with `requireLead`, nothing is returned (an email to someone who is not a lead is the user's own correspondence and is sent as
 * written); without it the address is still added, with no link (nothing to sign it for). A failure to look the lead up throws: the caller refuses the send.
 */
export async function outreachFooterForLead(
  input: { userIds: Array<string | undefined>; to: string; lead?: { listId: string; leadId: string; email?: string }; html?: string; text?: string; mailingAddress: string | null; requireLead?: boolean },
  deps: { leadRows?: typeof ourLeadRowsFor; customerFrontendUrl?: string; backendUrl?: string } = {},
): Promise<LeadOutreachFooter> {
  let ids: { listId: string; leadId: string; email: string } | null = null;
  if (input.lead?.listId && input.lead?.leadId) ids = { listId: String(input.lead.listId), leadId: String(input.lead.leadId), email: String(input.lead.email ?? input.to) };
  else {
    const rows = await (deps.leadRows ?? ourLeadRowsFor)(input.userIds, input.to);
    const lead = [...rows].filter((r) => r?.listId && r?.leadId).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
    if (lead) ids = { listId: String(lead.listId), leadId: String(lead.leadId), email: String(lead.email ?? input.to) };
  }
  if (!ids) {
    if (input.requireLead) return {};
    return {
      ...(input.html ? { html: appendMailingAddressHtml(input.html, input.mailingAddress) } : {}),
      ...(input.text ? { text: appendMailingAddressText(input.text, input.mailingAddress) } : {}),
    };
  }
  const unsubscribeUrl = signUnsubscribeUrl({ baseUrl: deps.customerFrontendUrl || process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro', ...ids });
  const oneClickUrl = signOneClickUnsubscribeUrl({ baseUrl: deps.backendUrl || process.env.BACKEND_URL || 'https://api.agentweb.pro', ...ids });
  // A message written for this lead in the CRM (the lead panel, a lead's draft: `lead` given) is treated like a group or sequence email: its own
  // unsubscribe link (the placeholder, or an <a> whose text says "unsubscribe") is pointed at this lead's link and no second footer is added
  // (injectUnsubscribeUrl). A send that only names an address (`lead` absent) keeps the strict rule above: only an explicit placeholder is filled.
  const fromLeadRecord = !!(input.lead?.listId && input.lead?.leadId);
  return {
    ...(input.html ? { html: fromLeadRecord ? injectUnsubscribeUrl(input.html, unsubscribeUrl, undefined, input.mailingAddress) : withLinkAndAddress(input.html, true, unsubscribeUrl, input.mailingAddress) } : {}),
    ...(input.text ? { text: withLinkAndAddress(input.text, false, unsubscribeUrl, input.mailingAddress) } : {}),
    headers: listUnsubscribeHeaders(oneClickUrl),
  };
}
