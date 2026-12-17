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
import { defaultUnsubscribeFooterHtml } from '../utils/emailVariables';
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
  input: { userIds: Array<string | undefined>; to: unknown; cc?: unknown; bcc?: unknown; body: string; isHtml?: unknown },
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
  let body: string;
  if (PLACEHOLDER.test(input.body)) body = input.body.replace(PLACEHOLDER, () => unsubscribeUrl);
  else if (html) {
    const footer = defaultUnsubscribeFooterHtml(unsubscribeUrl);
    body = /<\/body>/i.test(input.body) ? input.body.replace(/<\/body>/i, () => `${footer}</body>`) : `${input.body}${footer}`;
  } else body = `${input.body.trimEnd()}\n\n--\nUnsubscribe: ${unsubscribeUrl}\n`; // trimEnd: /\s+$/ is quadratic on a long run of spaces
  return { body, headers: listUnsubscribeHeaders(oneClickUrl) };
}
