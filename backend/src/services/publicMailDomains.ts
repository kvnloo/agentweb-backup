import { EMMA_EMAIL_ADDRESS, RESEND_SYSTEM_EMAIL, TEMP_EMAIL_DOMAIN } from '../config';
import { isCompanyEmail } from '../utils/validation';

/** ENG-3401: a domain everybody has addresses on (gmail.com) is nobody's sending domain; a person sends from such an address through their connected mailbox. */
export const isPublicMailDomain = (domain: string): boolean => !isCompanyEmail(`x@${domain}`);

export const publicMailDomainAdvice = (domain: string): string =>
  `${domain} is a public email service, so it cannot be used as a sending domain. Connect your Gmail or Outlook mailbox in Settings → Connected Accounts and pick it as the sender, or use an address on your own domain.`;

const rootOf = (domain: string) => domain.toLowerCase().split('.').slice(-2).join('.');
/** The domains AgentWeb itself sends and receives mail on, and everything under them: agentweb.pro always, and those of the configured system addresses. */
export const isAgentWebDomain = (domain: string): boolean => {
  const configured = [RESEND_SYSTEM_EMAIL, EMMA_EMAIL_ADDRESS, TEMP_EMAIL_DOMAIN].filter((a): a is string => typeof a === 'string' && a.length > 0);
  return new Set(['agentweb.pro', ...configured.map((a) => rootOf(a.split('@').pop()!))]).has(rootOf(domain));
};

/** Why a domain can never be a customer's sending domain, or null. */
export function reservedDomainProblem(domain: string): { code: 'public_mail_domain' | 'agentweb_domain'; message: string } | null {
  if (isAgentWebDomain(domain)) return { code: 'agentweb_domain', message: `${domain} belongs to AgentWeb, so it cannot be used as a sending domain. Use an address on your own domain.` };
  if (isPublicMailDomain(domain)) return { code: 'public_mail_domain', message: publicMailDomainAdvice(domain) };
  return null;
}
