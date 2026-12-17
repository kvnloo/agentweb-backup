import { isCompanyEmail } from '../utils/validation';

/** ENG-3401: a domain everybody has addresses on (gmail.com) is nobody's sending domain; a person sends from such an address through their connected mailbox. */
export const isPublicMailDomain = (domain: string): boolean => !isCompanyEmail(`x@${domain}`);

export const publicMailDomainAdvice = (domain: string): string =>
  `${domain} is a public email service, so it cannot be used as a sending domain. Connect your Gmail or Outlook mailbox in Settings → Connected Accounts and pick it as the sender, or use an address on your own domain.`;
