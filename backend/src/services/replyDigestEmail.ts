/**
 * The AgentWeb daily reply digest email. Pure: everything shown comes in as an argument (one recipient's own copy: the items they may see, reply text only
 * where they may read it, their own "stop sending me this digest" link).
 *
 * Customer-facing, AgentWeb's voice to the customer, in the tone of the Smartlead reply alert (smartleadReplyAlertEmail.ts): plain words, times with their
 * zone, no internal names or ids. Three parts: needs your attention, activity, status. Anything a contact controls (their name, company, their words) and
 * anything a user typed (sequence names) is escaped and reduced to one line or cleaned and cut by the reply alert's own rules; links in a contact's name,
 * company or words are defanged, since mail programs turn bare addresses into links. The subject holds only counts; the inbox preview line is fixed
 * wording; the only working links are AgentWeb's own, built from ids.
 */
import { escapeHtml, oneLine, REPLY_CAPTION } from './smartleadReplyAlertEmail';
import { defangLinks, NEEDS_ATTENTION, type DigestCategory, type DigestItem } from './replyDigestCollect';
import { formatLocal } from './replyDigestSchedule';

export const ATTENTION_SHOWN_MAX = 25;
export const ACTIVITY_SHOWN_MAX = 10;

export interface DigestEmailInput {
  /** This recipient's items (already filtered to what they may see). */
  items: DigestItem[];
  periodStart: number;
  periodEnd: number;
  timeZone: string;
  /** Set when the digest goes out late (after downtime): the slot it was due at. */
  lateFor?: number;
  truncated?: boolean;
  /** The period will be read again by the next digest (the reading ran out of time). */
  readAgain?: boolean;
  /** A test copy sent to AgentWeb staff viewing the account: no reply text, and a line saying so. */
  staffCopy?: boolean;
  /** The customer portal's base URL. */
  portalUrl: string;
  /** This recipient's signed "stop sending me this digest" link (absent on a test digest). */
  stopUrl?: string;
  test?: boolean;
}

export interface DigestEmail { subject: string; text: string; html: string }

export const PRODUCT_NAME = 'AgentWeb daily reply digest';
const TAG: Record<DigestCategory, string> = {
  replied: 'Replied', not_interested: 'Not interested', replied_or_engaged: 'Replied or engaged', asked_to_stop: 'Asked to stop', unsubscribed: 'Unsubscribed', bounced: 'Bounced',
  engaged: 'Opened or clicked',
};
const ACTIVITY_GROUPS: Array<{ category: DigestCategory; title: string }> = [
  { category: 'asked_to_stop', title: 'Asked to stop' },
  { category: 'unsubscribed', title: 'Unsubscribed' },
  { category: 'bounced', title: 'Bounced' },
  { category: 'engaged', title: 'Sequence stopped after an open or click' },
];
export const COPY = {
  intro: 'Here is what happened to your sequence emails since your last digest.',
  nothingNeedsAttention: 'No new replies need an answer.',
  noActivity: 'No one asked to stop, unsubscribed or bounced.',
  repliedOrEngaged: 'This person replied, or opened or clicked one of your emails, and the sequence stopped for them. Open the contact to see which.',
  snippetHidden: 'Their reply came into a teammate\'s mailbox. Only the mailbox owner and account owners and admins see reply text here.',
  coverage: 'This digest covers your sequences only. Replies to one-off emails, and to Smartlead and Lemlist campaigns, are not included.',
  incomplete: 'Some activity could not be read this time, so this digest may be incomplete. The CRM in AgentWeb has everything.',
  staffCopy: 'This test copy was sent to AgentWeb staff viewing the account, so reply text is left out.',
  readAgain: 'The next digest will cover this period again, so anything missing here will be in it.',
  test: 'This is a test digest. Only you received it.',
  footer: 'You get this because the daily reply digest is on for your account. An owner or admin can change the schedule or who gets it in Settings > Preferences in AgentWeb.',
  stop: 'Stop sending me this digest',
} as const;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A link into the portal: the contact when it is known, else the CRM. Ids are encoded; nothing from a contact goes in. */
export function contactUrl(portalUrl: string, item: Pick<DigestItem, 'listId' | 'leadId'>): string {
  const base = `${portalUrl.replace(/\/+$/, '')}/crm`;
  return item.listId && item.leadId ? `${base}?listId=${encodeURIComponent(item.listId)}&leadId=${encodeURIComponent(item.leadId)}&openEngagement=1` : base;
}

/** What the digest calls the person: name (else address, else a fixed phrase), one safe line; a name that looks like a link is defanged. */
export function personLabel(item: Pick<DigestItem, 'leadName' | 'leadEmail'>): string {
  return defangLinks(oneLine(item.leadName, 80)) || defangLinks(oneLine(item.leadEmail, 120)) || 'A person you emailed';
}
const companyOf = (item: DigestItem): string => defangLinks(oneLine(item.company, 80));

function whereLine(item: DigestItem): string {
  const parts: string[] = [];
  const sequences = item.sequences.map((s) => defangLinks(oneLine(s, 80))).filter(Boolean); // typed by members and agents: never a working link
  if (item.channel === 'linkedin') parts.push(sequences.length ? `LinkedIn, sequence: ${sequences.join(', ')}` : 'LinkedIn');
  else parts.push(sequences.length ? `Sequence: ${sequences.join(', ')}` : 'Sequence email');
  const mailbox = oneLine(item.mailbox, 120);
  if (mailbox && item.channel === 'email') parts.push(`Mailbox: ${mailbox}`);
  return parts.join(' · ');
}

export function buildDigestEmail(input: DigestEmailInput): DigestEmail {
  const attention = input.items.filter((i) => NEEDS_ATTENTION.has(i.category));
  const activity = ACTIVITY_GROUPS.map((g) => ({ ...g, items: input.items.filter((i) => i.category === g.category) })).filter((g) => g.items.length > 0);
  const zone = input.timeZone;
  const crm = contactUrl(input.portalUrl, {});
  const settings = `${input.portalUrl.replace(/\/+$/, '')}/settings/preferences`;

  const heading = attention.length ? `${plural(attention.length, 'reply needs', 'replies need')} your attention` : 'Nothing needs your attention';
  const subject = `${input.test ? '[Test] ' : ''}${PRODUCT_NAME}: ${attention.length ? heading : 'nothing needs your attention'}`;
  const status: string[] = [];
  if (input.test) status.push(COPY.test);
  if (input.staffCopy) status.push(COPY.staffCopy);
  status.push(`Period: ${formatLocal(input.periodStart, zone)} to ${formatLocal(input.periodEnd, zone)} (${zone}).`);
  if (input.lateFor !== undefined) status.push(`This digest was due at ${formatLocal(input.lateFor, zone)} (${zone}). AgentWeb could not send it on time.`);
  if (input.truncated) status.push(COPY.incomplete);
  if (input.readAgain) status.push(COPY.readAgain);
  status.push(COPY.coverage);

  // ── Text ──
  const text: string[] = [PRODUCT_NAME, '', heading, '', COPY.intro, '', 'NEEDS YOUR ATTENTION'];
  if (!attention.length) text.push(COPY.nothingNeedsAttention);
  for (const item of attention.slice(0, ATTENTION_SHOWN_MAX)) {
    const company = companyOf(item);
    text.push('', `${personLabel(item)}${company ? ` (${company})` : ''}: ${TAG[item.category]}`, whereLine(item));
    if (item.snippet) text.push(...item.snippet.split('\n').map((l) => `> ${l}`), `(${REPLY_CAPTION})`);
    else if (item.snippetHidden) text.push(COPY.snippetHidden);
    if (item.category === 'replied_or_engaged' && !item.snippet) text.push(COPY.repliedOrEngaged);
    text.push(`Open contact: ${contactUrl(input.portalUrl, item)}`);
  }
  if (attention.length > ATTENTION_SHOWN_MAX) text.push('', `And ${attention.length - ATTENTION_SHOWN_MAX} more. See them in AgentWeb: ${crm}`);
  text.push('', 'ACTIVITY');
  if (!activity.length) text.push(COPY.noActivity);
  for (const g of activity) {
    text.push('', `${g.title} (${g.items.length})`);
    for (const item of g.items.slice(0, ACTIVITY_SHOWN_MAX)) {
      const company = companyOf(item);
      text.push(`- ${personLabel(item)}${company ? ` (${company})` : ''}, ${whereLine(item)}: ${contactUrl(input.portalUrl, item)}`);
    }
    if (g.items.length > ACTIVITY_SHOWN_MAX) text.push(`- And ${g.items.length - ACTIVITY_SHOWN_MAX} more: ${crm}`);
  }
  text.push('', 'STATUS', ...status.map((s) => `- ${s}`));
  text.push('', COPY.footer, `Settings: ${settings}`);
  if (input.stopUrl) text.push(`${COPY.stop}: ${input.stopUrl}`);

  // ── HTML ──
  const p = (s: string, style = 'margin:0 0 14px;font-size:15px;line-height:1.55;') => `<p style="${style}">${escapeHtml(s)}</p>`;
  const link = (href: string, label: string) => `<a href="${escapeHtml(href)}" style="color:#1976d2;">${escapeHtml(label)}</a>`;
  const h2 = (s: string) => `<h2 style="margin:24px 0 6px;font-size:17px;color:#1f2933;">${escapeHtml(s)}</h2>`;
  const muted = 'margin:0 0 8px;font-size:13px;line-height:1.5;color:#52606d;';
  const card = (item: DigestItem) => {
    const company = companyOf(item);
    return `<tr><td style="padding:12px 0;border-top:1px solid #e4e7eb;">` +
      `<p style="margin:0 0 4px;font-size:15px;line-height:1.4;"><strong>${escapeHtml(personLabel(item))}</strong>${company ? ` <span style="color:#52606d;">(${escapeHtml(company)})</span>` : ''} ` +
      `<span style="display:inline-block;margin-left:6px;padding:1px 8px;border-radius:10px;background-color:#e3f2fd;color:#0d47a1;font-size:12px;">${escapeHtml(TAG[item.category])}</span></p>` +
      `<p style="${muted}">${escapeHtml(whereLine(item))}</p>` +
      (item.snippet
        ? `<div style="margin:0 0 4px;padding:8px 12px;border-left:4px solid #9aa5b1;background-color:#f1f5f9;font-size:14px;line-height:1.5;color:#1f2933;word-break:break-word;">${escapeHtml(item.snippet).replace(/\n/g, '<br>')}</div>` +
          `<p style="margin:0 0 8px;font-size:12px;color:#616e7c;">${escapeHtml(REPLY_CAPTION)}</p>`
        : item.snippetHidden ? p(COPY.snippetHidden, muted) : '') +
      (item.category === 'replied_or_engaged' && !item.snippet ? p(COPY.repliedOrEngaged, muted) : '') +
      `<p style="margin:0;font-size:14px;">${link(contactUrl(input.portalUrl, item), 'Open contact in AgentWeb')}</p></td></tr>`;
  };
  const attentionHtml = h2('Needs your attention') + (attention.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${attention.slice(0, ATTENTION_SHOWN_MAX).map(card).join('')}</table>` +
      (attention.length > ATTENTION_SHOWN_MAX ? `<p style="margin:10px 0 0;font-size:14px;">${escapeHtml(`And ${attention.length - ATTENTION_SHOWN_MAX} more.`)} ${link(crm, 'See them in AgentWeb')}</p>` : '')
    : p(COPY.nothingNeedsAttention, 'margin:0 0 8px;font-size:14px;line-height:1.5;'));
  const activityHtml = h2('Activity') + (activity.length
    ? activity.map((g) => `<p style="margin:12px 0 4px;font-size:14px;font-weight:bold;color:#3e4c59;">${escapeHtml(`${g.title} (${g.items.length})`)}</p><ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;">` +
        g.items.slice(0, ACTIVITY_SHOWN_MAX).map((item) => {
          const company = companyOf(item);
          return `<li>${link(contactUrl(input.portalUrl, item), personLabel(item))}${company ? ` (${escapeHtml(company)})` : ''}<span style="color:#52606d;">, ${escapeHtml(whereLine(item))}</span></li>`;
        }).join('') +
        (g.items.length > ACTIVITY_SHOWN_MAX ? `<li>${link(crm, `And ${g.items.length - ACTIVITY_SHOWN_MAX} more`)}</li>` : '') + '</ul>').join('')
    : p(COPY.noActivity, 'margin:0 0 8px;font-size:14px;line-height:1.5;'));
  const statusHtml = h2('Status') + `<ul style="margin:0;padding-left:20px;font-size:13px;line-height:1.6;color:#3e4c59;">${status.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>`;
  const preheader = escapeHtml(attention.length ? `${heading}.` : 'Nothing needs your attention today.');
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>` +
    `<body style="margin:0;padding:0;background-color:#eef1f4;">` +
    `<span style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</span>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eef1f4;"><tr><td align="center" style="padding:24px 12px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;background-color:#ffffff;border:1px solid #d9e2ec;border-radius:8px;font-family:Arial,Helvetica,sans-serif;color:#1f2933;">` +
    `<tr><td style="padding:20px 28px 0;font-size:13px;color:#52606d;letter-spacing:0.3px;">${escapeHtml(PRODUCT_NAME)}</td></tr>` +
    `<tr><td style="padding:8px 28px 24px;">` +
    `<h1 style="margin:12px 0 8px;font-size:22px;line-height:1.3;color:#1f2933;">${escapeHtml(heading)}</h1>` +
    p(COPY.intro) + attentionHtml + activityHtml + statusHtml +
    `<p style="margin:24px 0 0;"><a href="${escapeHtml(crm)}" style="display:inline-block;background-color:#1976d2;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:4px;font-size:15px;font-weight:bold;">Open the CRM in AgentWeb</a></p>` +
    `</td></tr>` +
    `<tr><td style="border-top:1px solid #e4e7eb;padding:16px 28px 22px;font-size:12px;line-height:1.5;color:#616e7c;">${escapeHtml(COPY.footer)} ${link(settings, 'Digest settings')}` +
    (input.stopUrl ? `<br>${link(input.stopUrl, COPY.stop)}` : '') +
    `</td></tr></table></td></tr></table></body></html>`;
  return { subject, text: text.join('\n'), html };
}
