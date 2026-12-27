/**
 * Emma tool: find_or_lookup_email
 *
 * One tool, three input shapes (per user request):
 *   1. email               → reverse lookup (returns profile)
 *   2. firstName/lastName  → email finder (returns email)
 *   3. leadId (+ listId)   → resolves the lead, then picks one of (1)/(2)
 *
 * Plus `bulk: [...]` for batch processing (Promise.allSettled — one failure
 * doesn't kill the rest). Returns structured data only — does NOT auto-update
 * leads. Emma is expected to summarise / patch leads via other tools.
 *
 * Quota: counts against the same per-user lookup quota as the UI routes.
 */

import { emmaToolRegistry } from './registry';
import { getEnrichSoService } from '../services/enrichSoService';
import { LookupByEmailQuotaExceededError } from '../services/enrichSoQuota';
import { waterfallFindEmail } from '../services/enrichmentWaterfall';
import { crmDb } from '../services/db';

interface SingleInput {
  email?: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  domain?: string;
  /** LinkedIn URL — Apollo's strongest match key. Linkedin alone is enough
   *  to find an email through Tier 2 of the waterfall. */
  linkedin?: string;
  leadId?: string;
  listId?: string;
}

interface ResolvedProfile {
  found: boolean;
  /**
   * Why `found` is false, when we can say. Absent means a lookup genuinely ran and came
   * back empty; `insufficient_input` means no lookup was attempted at all. Emma reported
   * both as "no email exists for this person", which is a different and much stronger
   * claim than "I did not have enough to search on".
   */
  reason?: 'insufficient_input' | 'provider_unavailable';
  email?: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  company?: string;
  title?: string;
  linkedin?: string;
  location?: string;
  headline?: string;
  confidence?: 'high' | 'medium' | 'low';
  fromCache?: boolean;
  /**
   * How a FOUND email was found, and what that does and does not prove (ENG-3401). Emma reported 41 addresses as "verified direct business emails"
   * to a customer; most were pattern guesses nobody had checked, and 27 bounced. `verified` is true only when something confirmed the address can receive mail.
   */
  provider?: 'enrich.so' | 'apollo' | 'pattern';
  tier?: 1 | 2 | 3 | 4;
  emailStatus?: string;
  verified?: boolean;
  guessed?: boolean;
  basis?: string;
}

/** What a waterfall hit says about itself, in words the agent can repeat without overclaiming. */
export function describeFinding(r: { found?: boolean; provider?: string; confidence?: string; emailStatus?: string; pattern?: string }): Pick<ResolvedProfile, 'verified' | 'guessed' | 'basis'> {
  if (!r.found) return {};
  if (r.provider === 'pattern') {
    const checked = r.confidence === 'medium'; // findEmailViaPatterns: 'deliverable' maps to medium, anything else to low
    return {
      guessed: true,
      verified: checked,
      basis: checked
        ? `A guess from a common name pattern that email validation then found deliverable (it can receive mail; it may belong to someone else at this company).`
        : `A guess from a common name pattern that email validation did NOT confirm. It may not exist: do not call it verified, and do not email it without the user's yes.`,
    };
  }
  if (r.provider === 'apollo') {
    const status = String(r.emailStatus ?? '').toLowerCase();
    return status === 'verified'
      ? { guessed: false, verified: true, basis: 'Apollo lists this address as verified (Apollo\'s own check, not ours): it can receive mail, but it may belong to someone else with a similar name at that company.' }
      : { guessed: status === 'guessed' || status === 'extrapolated', verified: false, basis: (status ? `Apollo lists this address as "${status}": not verified. It may not exist.` : 'Apollo gave no status for this address: not verified. It may not exist.') };
  }
  return { guessed: false, verified: false, basis: `Found by ${r.provider ?? 'a provider'}'s finder; we have not checked that it can receive mail. The confidence is the provider's score, not a verification.` };
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function resolveSingle(input: SingleInput, userId: string): Promise<{ input: SingleInput } & ResolvedProfile> {

  // Materialise inputs from leadId if provided (lookup wins over name+company).
  if (input.leadId && input.listId) {
    // Only a lead of a list the caller may read. The lead is a plain get by key, so without this any caller holding both ids read
    // another tenant's lead (email, name, company, LinkedIn). A list the caller may not read is treated like a missing lead.
    const list: any = await crmDb.getLeadListById(input.listId).catch(() => null);
    const { canAccessCrmList } = await import('../services/crmAccessControl');
    const mayRead = list ? await canAccessCrmList(userId, list).catch(() => false) : false;
    const lead: any = mayRead ? await crmDb.getLeadById(input.listId, input.leadId).catch(() => null) : null;
    if (lead) {
      // Inline the lead's fields so the rest of the resolver can use the same
      // logic regardless of how the input arrived. Includes linkedin so a lead
      // with only a LinkedIn URL still routes through Tier 2 of the waterfall.
      input = {
        ...input,
        email: input.email || lead.email,
        firstName: input.firstName || lead.firstName,
        lastName: input.lastName || lead.lastName,
        company: input.company || lead.company,
        linkedin: input.linkedin || lead.linkedin,
      };
    }
  }

  const email = (input.email ?? '').trim().toLowerCase();

  // Path 1: email present → reverse lookup
  if (email) {
    if (!EMAIL_REGEX.test(email) || email.length > 254) {
      return { input, found: false };
    }
    // Only the profile lookup by address needs enrich.so's own service; finding an address goes through the waterfall, which falls through the tiers that cannot run.
    // (It used to be taken before any of that: on a server where enrich.so did not start every lookup failed, and Emma read the failure as "no email exists".)
    let svc: ReturnType<typeof getEnrichSoService>;
    try { svc = getEnrichSoService(); } catch {
      // The profile lookup by address needs enrich.so's own service: not having it is "could not look", not "found nothing".
      return { input, found: false, reason: 'provider_unavailable', error: 'enrich.so is not available on this server, so this lookup could not run: this is NOT evidence that no profile or email exists. Tell the user the lookup was incomplete.' } as any;
    }
    let r: Awaited<ReturnType<typeof svc.reverseLookup>>;
    try {
      r = await svc.reverseLookup(email, { userId });
    } catch (e: any) {
      // Out of credits or a rejected key (the service is up and every call fails) is "could not look", not "found nothing"; any other failure keeps its own error.
      const status = Number(e?.response?.status ?? e?.status);
      const { isVendorUnhealthy } = await import('../services/vendorCreditMonitor');
      if (status === 401 || status === 402 || isVendorUnhealthy('enrich.so')) {
        return { input, found: false, reason: 'provider_unavailable', error: 'enrich.so is out of credits or its key was rejected, so this lookup could not run: this is NOT evidence that no profile or email exists. Tell the user the lookup was incomplete.' } as any;
      }
      throw e;
    }
    return {
      input,
      found: r.found,
      email,
      ...(r.found ? { basis: 'This address was supplied or was already on the lead; only a profile lookup ran; THIS lookup did not check deliverability (the lead may carry a validation result of its own).' } : {}),
      firstName: r.firstName,
      lastName: r.lastName,
      displayName: r.displayName,
      company: r.companyName,
      title: r.jobTitle,
      linkedin: r.profileUrl,
      location: r.location,
      headline: r.headline,
      fromCache: r.fromCache,
    };
  }

  // Path 2: linkedin URL OR (name + (company || domain)) → email finder.
  // Routes through the cross-provider waterfall:
  //   Tier 1 enrich.so → Tier 2 Apollo (linkedin or name+org) →
  //   Tier 3 Apollo waterfall → Tier 4 patterns + enrich.so validation.
  // Linkedin alone is enough — Apollo's matchPerson resolves identity from it.
  const firstName = (input.firstName ?? '').trim();
  const lastName = (input.lastName ?? '').trim();
  const domain = (input.domain ?? '').trim().toLowerCase();
  const company = (input.company ?? '').trim();
  const linkedin = (input.linkedin ?? '').trim();
  const haveName = !!(firstName || lastName);
  const haveOrg = !!(domain || company);
  if (!linkedin && !(haveName && haveOrg)) {
    // No lookup was attempted — say so, rather than letting a bare `found: false` be read
    // as a finding. ENG-2082 made this common: a phone-only lead often has neither a name
    // nor an org, so Emma would confidently report that no email exists for someone she
    // never searched for.
    return { input, found: false, reason: 'insufficient_input' as const };
  }
  const r = await waterfallFindEmail(
    {
      firstName,
      lastName,
      domain: domain || undefined,
      company: domain ? undefined : company,
      linkedin: linkedin || undefined,
    },
    { userId },
  );
  if (!r.found) {
    // A miss only means "no email found" when the providers could actually search. On a server where enrich.so or Apollo did not start, the tiers that need them are
    // skipped and the answer is a bare not-found: say that, or Emma reports "no email exists" for someone nobody searched for.
    const down: string[] = [];
    const { isVendorUnhealthy } = await import('../services/vendorCreditMonitor'); // out of credits or key rejected: the service starts fine and every call fails
    try { getEnrichSoService(); if (isVendorUnhealthy('enrich.so')) down.push('enrich.so'); } catch { down.push('enrich.so'); }
    try { if (!(await import('../services/apolloService')).isApolloServiceReady() || isVendorUnhealthy('apollo')) down.push('Apollo'); } catch { down.push('Apollo'); }
    if (down.length > 0) {
      return {
        input, found: false, reason: 'provider_unavailable',
        error: `${down.join(' and ')} ${down.length > 1 ? 'are' : 'is'} not available on this server (not started, out of credits or its key was rejected), so this search could not run fully: this is NOT evidence that no email exists. Tell the user the lookup was incomplete.`,
      } as any;
    }
  }
  return {
    input,
    found: r.found,
    email: r.email,
    firstName,
    lastName,
    company: company || undefined,
    confidence: r.confidence,
    fromCache: r.fromCache,
    provider: r.provider,
    tier: r.tier,
    emailStatus: r.emailStatus,
    ...describeFinding(r),
  };
}

emmaToolRegistry.register({
  name: 'find_or_lookup_email',
  definition: {
    name: 'find_or_lookup_email',
    description:
      'Find a professional email or look up a profile by email. ' +
      'Pass any one of: (a) `email` to reverse-lookup, (b) `linkedin` URL to find an email via Apollo (linkedin alone is enough), ' +
      '(c) `firstName`+`lastName`+(`company` or `domain`) to find an email through the full waterfall, ' +
      'or (d) `leadId`+`listId` to resolve from a CRM lead automatically (pulls linkedin/name/company off the lead). ' +
      'Use `bulk` for batch operations. Returns structured data — does NOT modify the CRM lead. ' +
      'Every email it finds says how: `provider`, `guessed` (a pattern guess), `verified` (true ONLY when something confirmed the address can receive mail) and `basis` (what to say about it). ' +
      'Never call an address "direct" or "domain matched", and never call it "verified" unless `verified` is true; `confidence` is the provider\'s score, not a verification, and `verified` means the address can receive mail, not that it belongs to that person. Repeat `basis` when you report an address, and tell the user how many of a batch are not verified.',
    inputSchema: {
      type: 'object',
      properties: {
        // Single-input fields
        email: { type: 'string', description: 'Email to reverse-lookup' },
        firstName: { type: 'string' },
        lastName: { type: 'string' },
        company: { type: 'string', description: 'Company name (used when domain is unknown)' },
        domain: { type: 'string', description: 'Company domain like acme.com (preferred over company name)' },
        linkedin: { type: 'string', description: 'LinkedIn profile URL — alone is enough to find an email via Apollo' },
        leadId: { type: 'string', description: 'CRM lead ID — resolves email/name/company/linkedin from the lead automatically' },
        listId: { type: 'string', description: 'CRM list ID (required when leadId is provided)' },

        // Bulk
        bulk: {
          type: 'array',
          description: 'Array of input objects (each with the same fields as above) for batch processing',
          items: {
            type: 'object',
            properties: {
              email: { type: 'string' },
              firstName: { type: 'string' },
              lastName: { type: 'string' },
              company: { type: 'string' },
              domain: { type: 'string' },
              linkedin: { type: 'string' },
              leadId: { type: 'string' },
              listId: { type: 'string' },
            },
          },
        },
      },
    },
  },
  execute: async (args: any, context: any) => {
    const userId = context?.userId || context?.agentUserId;
    if (!userId) {
      throw new Error('Authentication required: no user context');
    }

    const inputs: SingleInput[] = Array.isArray(args?.bulk) && args.bulk.length > 0
      ? args.bulk
      : [args ?? {}];

    if (inputs.length === 0) {
      return { results: [], message: 'No inputs provided.' };
    }

    // Cap bulk size so a stray Emma call can't burn the user's whole daily
    // quota in one tool invocation. 25 is small enough to stay well under the
    // 50/day route cap and large enough to be useful.
    const MAX_BULK = 25;
    const trimmed = inputs.slice(0, MAX_BULK);
    const truncated = inputs.length > MAX_BULK;

    const settled = await Promise.allSettled(
      trimmed.map((input) => resolveSingle(input, userId)),
    );

    let quotaHit = false;
    const results = settled.map((s, i) => {
      if (s.status === 'fulfilled') return s.value;
      const err = s.reason as any;
      if (err instanceof LookupByEmailQuotaExceededError) quotaHit = true;
      return {
        input: trimmed[i],
        found: false,
        error: err?.message ?? String(err),
      };
    });

    return {
      results,
      total: inputs.length,
      processed: trimmed.length,
      truncated: truncated ? `Bulk capped at ${MAX_BULK} — ${inputs.length - MAX_BULK} skipped` : undefined,
      quotaExceeded: quotaHit ? 'Daily lookup quota reached — some lookups were not performed' : undefined,
    };
  },
});
