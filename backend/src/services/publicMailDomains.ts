import { EMMA_EMAIL_ADDRESS, RESEND_SYSTEM_EMAIL, TEMP_EMAIL_DOMAIN } from '../config';
import { isCompanyEmail } from '../utils/validation';

/** ENG-3401: a domain everybody has addresses on (gmail.com) is nobody's sending domain; a person sends from such an address through their connected mailbox. */
export const isPublicMailDomain = (domain: string): boolean => !isCompanyEmail(`x@${domain}`);

export const publicMailDomainAdvice = (domain: string): string =>
  `${domain} is a public email service, so it cannot be used as a sending domain. Connect your Gmail or Outlook mailbox in Settings → Connected Accounts and pick it as the sender, or use an address on your own domain.`;

/** The domains AgentWeb itself sends and receives mail on, and everything under them. */
const OWN_ROOTS = new Set([RESEND_SYSTEM_EMAIL, EMMA_EMAIL_ADDRESS, TEMP_EMAIL_DOMAIN].map((a) => a.split('@').pop()!.toLowerCase().split('.').slice(-2).join('.')));
export const isAgentWebDomain = (domain: string): boolean => OWN_ROOTS.has(domain.toLowerCase().split('.').slice(-2).join('.'));

/** Why a domain can never be a customer's sending domain, or null. */
export function reservedDomainProblem(domain: string): { code: 'public_mail_domain' | 'agentweb_domain'; message: string } | null {
  if (isAgentWebDomain(domain)) return { code: 'agentweb_domain', message: `${domain} belongs to AgentWeb, so it cannot be used as a sending domain. Use an address on your own domain.` };
  if (isPublicMailDomain(domain)) return { code: 'public_mail_domain', message: publicMailDomainAdvice(domain) };
  return null;
}
