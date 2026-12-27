/**
 * ENG-3401: what the product actually knows about whether an address can receive mail. Only a structured validation result counts:
 * a lead's own notes ("verified", "domain matched") or a label an agent wrote are not evidence.
 */

export type EmailTrust = 'deliverable' | 'risky' | 'undeliverable' | 'unvalidated';

export interface TrustReading { trust: EmailTrust; /** When validation checked it (ms), if the record says. */ checkedAt?: number }

/**
 * Of one lead: `customFields.email_validation` is written by the validator (services/enrichSoLeadValidation.ts, routes/crmEnrichSo.ts) and by nothing else
 * (agent and API writes of that key are ignored). A result is for the address it checked: when it names one that is not the lead's address now (the lead was
 * edited afterwards) it says nothing about this one. A "deliverable" on a catch-all domain is only "risky": such a server accepts any address.
 */
export function emailTrustReading(lead: unknown): TrustReading {
  const l = lead as { email?: unknown; customFields?: { email_validation?: { status?: unknown; email?: unknown; isCatchAll?: unknown; checkedAt?: unknown } } } | null | undefined;
  const v = l?.customFields?.email_validation;
  if (!v || typeof v !== 'object') return { trust: 'unvalidated' };
  if (typeof v.email === 'string' && v.email.trim().toLowerCase() !== String(l?.email ?? '').trim().toLowerCase()) return { trust: 'unvalidated' };
  const at = typeof v.checkedAt === 'string' ? Date.parse(v.checkedAt) : typeof v.checkedAt === 'number' ? v.checkedAt : NaN;
  const checkedAt = Number.isFinite(at) && at <= Date.now() + 24 * 3600 * 1000 ? at : undefined; // a date in the future is not a date
  if (v.status === 'deliverable') return { trust: v.isCatchAll === true ? 'risky' : 'deliverable', checkedAt };
  if (v.status === 'undeliverable') return { trust: 'undeliverable', checkedAt };
  if (v.status === 'risky') return { trust: 'risky', checkedAt };
  return { trust: 'unvalidated' }; // absent, 'unknown', or anything else
}

export const emailTrust = (lead: unknown): EmailTrust => emailTrustReading(lead).trust;

/**
 * Of one ADDRESS that several leads (other lists, other copies) may carry: the newest result wins (an address revalidated after a fix must not stay blocked by
 * its old copy, and a recent "undeliverable" must not be outvoted by an old "deliverable"). Results with no date lose to dated ones; among equals the stricter
 * one holds (undeliverable, then risky, then deliverable). With no result at all nothing is known.
 */
export function addressTrust(readings: Array<EmailTrust | TrustReading>): EmailTrust {
  const rs: TrustReading[] = readings.map((r) => (typeof r === 'string' ? { trust: r } : r)).filter((r) => r.trust !== 'unvalidated');
  if (rs.length === 0) return 'unvalidated';
  const rank = (t: EmailTrust) => (t === 'undeliverable' ? 0 : t === 'risky' ? 1 : 2);
  rs.sort((a, b) => (b.checkedAt ?? -Infinity) - (a.checkedAt ?? -Infinity) || rank(a.trust) - rank(b.trust));
  return rs[0].trust;
}

/**
 * Custom fields an agent or API caller sent, with the validation result put back to what is stored (dropped when nothing is stored). A caller can never write
 * or erase the result; the UI round-trips the whole map, so the stored value is kept rather than the key being refused.
 */
export function withStoredEmailValidation(incoming: unknown, stored: unknown): unknown {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming) || !('email_validation' in (incoming as object))) return incoming;
  const { email_validation: _ignored, ...rest } = incoming as Record<string, unknown>;
  const kept = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>).email_validation : undefined;
  return kept === undefined ? rest : { ...rest, email_validation: kept };
}

/**
 * The validation result to write when a lead's address is being CHANGED: a stored result that names no address (every result written before results named
 * one) is for the OLD address, so it is stamped with it and says nothing about the new one. A result that already names an address is left alone, which also
 * keeps the old address's verdict for when the address is changed back. Undefined when there is nothing to write.
 */
export function validationBoundToOldAddress(existing: { email?: unknown; customFields?: unknown } | null | undefined, newEmail: unknown): Record<string, unknown> | undefined {
  const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
  const cf = existing?.customFields;
  const stored = cf && typeof cf === 'object' ? (cf as Record<string, unknown>).email_validation : undefined;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return undefined;
  const old = norm(existing?.email);
  if (!old || norm(newEmail) === old) return undefined;
  if (norm((stored as Record<string, unknown>).email)) return undefined;
  return { ...(stored as Record<string, unknown>), email: old };
}
