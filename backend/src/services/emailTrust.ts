/**
 * ENG-3401: what the product actually knows about whether an address can receive mail. Only a structured validation result counts:
 * a lead's own notes ("verified", "domain matched") or a label an agent wrote are not evidence.
 */

export type EmailTrust = 'deliverable' | 'risky' | 'undeliverable' | 'unvalidated';

/** Of one lead: `customFields.email_validation.status` is written by the validator (services/enrichSoLeadValidation.ts) and by nothing else. */
export function emailTrust(lead: unknown): EmailTrust {
  const status = (lead as { customFields?: { email_validation?: { status?: unknown } } } | null | undefined)?.customFields?.email_validation?.status;
  if (status === 'deliverable') return 'deliverable';
  if (status === 'undeliverable') return 'undeliverable';
  if (status === 'risky') return 'risky';
  return 'unvalidated'; // absent, 'unknown', or anything else
}

/**
 * Of one ADDRESS that several leads (other lists, other copies) may carry: a hard "undeliverable" on any copy holds for the address; otherwise a
 * "deliverable" on any copy holds; otherwise risky; otherwise nothing is known.
 */
export function addressTrust(trusts: EmailTrust[]): EmailTrust {
  if (trusts.includes('undeliverable')) return 'undeliverable';
  if (trusts.includes('deliverable')) return 'deliverable';
  if (trusts.includes('risky')) return 'risky';
  return 'unvalidated';
}
