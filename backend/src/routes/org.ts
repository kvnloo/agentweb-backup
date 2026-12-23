import { Router, Request, Response } from "express";
import { describeMetaAdsConnectionStatus } from "../utils/metaAdsConnectionStatus";
import { describeDeadLogin } from "../utils/deadLoginStatus";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth";
import { userDb, orgDb, Organization } from "../services/db";
import { defaultShareSettings } from "../services/orgShareService";
import { callerCan, can, roleOf, isBillingRoot } from "../services/orgAuthz";
import { invalidateCachedPixels } from "../services/metaPixelsCache";
import { v4 as uuidv4 } from "uuid";
import crypto from "crypto";
import { isCompanyEmail } from "../utils/validation";
import { getUserSubscriptionResolution, getUserSubscriptionType, getTierConfig } from "../services/subscriptionService";
import { redactAccountSecrets } from "../utils/accountSecretRedaction";
import { omit } from "../utils/omit";
import { purchaseExtraSeat, removeExtraSeat } from "../services/orgSeatBillingService";
import {
  assertSeatAvailable,
  baseSeatsForTier,
  effectiveSeatCap,
  SeatLimitReachedError,
  SEAT_LIMIT_REACHED,
} from "../services/orgSeatService";

const router = Router();

const ORGANIZATION_CREATION_TIERS = new Set([
  "starter",
  // Basic is the persisted label for the Starter checkout plan.
  "basic",
  "pro",
  // Complete is the legacy paid label for the Pro checkout plan.
  "complete",
  "partner",
  "super premium",
  "managed",
]);

type MarketStrategy = NonNullable<Organization["marketStrategy"]>;
type MarketIcp = MarketStrategy["icp"][number];
type MarketCompetitor = MarketStrategy["competitors"][number];

function hasItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function mapOnboardingIcps(user: any): MarketIcp[] {
  if (!Array.isArray(user.icpResult)) return [];
  return user.icpResult
    .map((icp: any) => ({
      title: typeof icp?.name === "string" ? icp.name : "",
      description: typeof icp?.pain === "string" ? icp.pain : "",
      valueProposition: typeof icp?.desire === "string" ? icp.desire : "",
      buyerPersonas:
        typeof icp?.meta_targeting_brief === "string" && icp.meta_targeting_brief
          ? [icp.meta_targeting_brief]
          : [],
    }))
    .filter((icp: MarketIcp) => icp.title || icp.description || icp.valueProposition || icp.buyerPersonas.length > 0);
}

function mapOnboardingCompetitors(user: any): MarketCompetitor[] {
  const perIcp = user.competitorResult?.per_icp;
  if (!Array.isArray(perIcp)) return [];

  const grouped = new Map<string, string[]>();
  for (const entry of perIcp) {
    const names = Array.isArray(entry?.competitor_names) ? entry.competitor_names : [];
    const angles = Array.isArray(entry?.offer_angles) ? entry.offer_angles : [];
    for (const rawName of names) {
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!name) continue;
      if (!grouped.has(name)) grouped.set(name, []);
      const bucket = grouped.get(name)!;
      for (const rawAngle of angles) {
        const angle = typeof rawAngle === "string" ? rawAngle.trim() : "";
        if (angle && !bucket.includes(angle)) bucket.push(angle);
      }
    }
  }

  return Array.from(grouped.entries()).map(([name, angles]) => ({
    name,
    description: angles.slice(0, 2).join("; ") || "Identified during onboarding",
  }));
}

function buildOrgMarketStrategyForCopy(user: any): MarketStrategy | undefined {
  const existing = user.marketStrategy as MarketStrategy | undefined;
  const fallbackIcps = mapOnboardingIcps(user);
  const fallbackCompetitors = mapOnboardingCompetitors(user);
  const shouldFillIcps = !hasItems(existing?.icp) && fallbackIcps.length > 0;
  const shouldFillCompetitors = !hasItems(existing?.competitors) && fallbackCompetitors.length > 0;

  if (!existing && !shouldFillIcps && !shouldFillCompetitors) return undefined;
  if (existing && !shouldFillIcps && !shouldFillCompetitors) return existing;

  const now = new Date().toISOString();
  return {
    businessOverview: existing?.businessOverview ?? "",
    competitors: shouldFillCompetitors ? fallbackCompetitors : (existing?.competitors ?? []),
    icp: shouldFillIcps ? fallbackIcps : (existing?.icp ?? []),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    // Tracked separately from updatedAt (ENG-1955 follow-up). When this copy
    // fills in icp from the owner's onboarding icpResult, it's a system copy
    // of that generation, not a fresh manual edit — backdate to the owner's
    // own icpCompletedAt (mirrors mirrorIcpsToMarketStrategy's reasoning) so
    // routes/crm.ts's staleness check doesn't mistake "profile copied to org"
    // for "ICP corrected", which would permanently switch every org member
    // off their cached, richer icpResult-derived filters for no reason. When
    // icp isn't being (re)filled here, carry the existing value forward
    // unchanged — this copy didn't touch icp content.
    icpUpdatedAt: shouldFillIcps
      ? (user.icpCompletedAt ?? now)
      : existing?.icpUpdatedAt,
  };
}

/**
 * The org record as returned by update endpoints must not carry the hot-lead call internals: the team members'
 * phones and verification times, the caller-number sid, the pending verification (code hash) or the purchase history.
 * Emma's settings tool is the only place they are read, masked.
 */
function withoutHotLeadCallInternals<T extends object | null | undefined>(org: T): Omit<NonNullable<T>, 'hotLeadCall' | 'hotLeadCallVerification' | 'hotLeadCallProvisioning'> | T {
  if (!org) return org;
  return omit(org as Record<string, unknown>, ['hotLeadCall', 'hotLeadCallVerification', 'hotLeadCallProvisioning']) as Omit<NonNullable<T>, 'hotLeadCall' | 'hotLeadCallVerification' | 'hotLeadCallProvisioning'>;
}

// All org routes require authentication
router.use(authenticateToken);

// Read and write authority over org connected accounts are separate questions, so
// they get separate predicates rather than one shared `isOrgOwner`. They resolve
// the same way today (both owner+admin) but splitting them is what makes a
// read-only oversight role expressible later without decomposing either route.
function canSeeAllOrgAccounts(user: any, org: Organization): boolean {
  return can({ userId: user.userId, orgId: user.orgId, orgRole: user.orgRole }, org, "org:accounts:read");
}

function canManageOrgAccounts(user: any, org: Organization): boolean {
  return can({ userId: user.userId, orgId: user.orgId, orgRole: user.orgRole }, org, "org:accounts:manage");
}

/**
 * The last-one-out invariant: an org must always retain at least one owner.
 *
 * Enforced on every verb that can take an owner away — remove, leave, and
 * demote. Better Auth shipped the first two and not the third, and a demote
 * orphaned an org (better-auth#3651); the demote path is the one that gets
 * missed, so it is guarded here explicitly.
 *
 * Counted from the live GSI-backed member list rather than a denormalized
 * counter. Org membership is capped by nothing now, but orgs are small and this
 * runs only on the three membership-mutating verbs, so a Query is the right
 * trade against maintaining another counter — that is exactly the apparatus the
 * seat cap left behind.
 *
 * `losingUserId` is the member about to stop being an owner. Returns true when
 * at least one OTHER owner would remain.
 */
/**
 * Validate the last-owner invariant AND claim the right to act on it.
 *
 * `anotherOwnerRemains` is a read. Between it and the write, another departure
 * can pass the same read and both proceed, leaving the org with no owner —
 * the invariant is over the member items, so no single conditional write can
 * express it (Greptile, #2297).
 *
 * So the org item is the serialization point: read its epoch with the roster,
 * then claim that epoch conditionally. The loser of a race gets `false` and
 * refuses, rather than acting on a roster the winner has already invalidated.
 *
 * Callers that are NOT removing an owner skip this entirely — it only guards
 * owner loss.
 */
async function claimOwnerLoss(org: Organization, losingUserId: string): Promise<boolean> {
  if (!(await anotherOwnerRemains(org, losingUserId))) return false;
  // Claim on the epoch from the org snapshot this decision was made against —
  // not a fresher read. That is the point of optimistic concurrency: if
  // anything moved since we loaded it, the condition fails and we refuse
  // rather than acting on a roster that may already be stale.
  return orgDb.claimOwnerChange(org.orgId, org.ownerEpoch ?? 0);
}

async function anotherOwnerRemains(org: Organization, losingUserId: string): Promise<boolean> {
  const members = await orgDb.getOrgMembers(org.orgId);
  return members.some(
    (m) => m.userId !== losingUserId && roleOf({ userId: m.userId, orgId: m.orgId, orgRole: m.orgRole }, org) === "owner"
  );
}

/**
 * Move the billing root off a departing member.
 *
 * `Organization.ownerUserId` is written in exactly one place — org creation —
 * and nothing has ever moved it. That was survivable only because the primary
 * owner could not leave: the old leave route blocked on
 * `ownerUserId === userId` and pointed at a transfer route nobody built.
 *
 * ENG-954 removed that block, which is correct — an owner must be able to
 * leave — but the block was standing in for this. Without it, promote-then-
 * leave (the succession path this design commits to, and the one the demote
 * error tells people to use) leaves `ownerUserId` pointing at an ex-member.
 * The org stays administrable, because the remaining owners hold authority by
 * role; but billing does not. `resolveBillingUserId` follows the pointer, so
 * the org's tier and pooled quota resolve to someone who has left, and follow
 * THEIR subscription from then on.
 *
 * So departure carries the pointer with it. That IS the transfer, performed at
 * the only moment it is unambiguous. Callers must have already established
 * that another owner remains — every caller here is behind that guard, and
 * this returns false rather than guessing if that is somehow untrue.
 */
/** Stripe's own convention for "this subscription is entitling", used throughout stripeService. */
function hasLiveSubscription(u: { subscription_status?: string } | null | undefined): boolean {
  return u?.subscription_status === "active" || u?.subscription_status === "trialing";
}

/**
 * Whether the billing root can be released from this org without silently
 * ending its plan.
 *
 * Moving `ownerUserId` moves who the org bills THROUGH. It cannot move the
 * money: the subscription and the card belong to that person's Stripe
 * customer, and Stripe has no way to reassign a subscription to a different
 * customer. So if they are paying, handing the pointer to someone with no
 * subscription drops the whole org to Free — no error, no webhook, exactly the
 * silent-downgrade trap this PR set out to close.
 *
 * Free orgs hop freely. Paying orgs stop and say so.
 */
/** ENG-3401: said when an org's outreach pause could not be carried onto a departing person, so the membership was not changed. */
export const ORG_PAUSE_CARRY_FAILED_MESSAGE =
  "Could not check whether outreach is paused for this organization, so nothing was changed. Try again shortly.";

/**
 * ENG-3401: before people stop being members (leave, removal, org deletion), an active org outreach pause is copied onto each one's own row, so a
 * membership change never resumes anybody. Answers 503 and returns false when that could not be done: the caller must then change nothing.
 */
export async function carryOrgPauseOrRefuse(req: Request, res: Response, orgId: string, userIds: string[], why: "left" | "removed" | "org_deleted"): Promise<boolean> {
  try {
    const { carryOrgPauseToMembers, actorFromRequest } = await import("../services/outreachPause");
    await carryOrgPauseToMembers(orgId, userIds, actorFromRequest(req as any), why);
    return true;
  } catch (err) {
    console.error(`[org] could not carry the outreach pause of organization ${orgId}; membership not changed:`, (err as Error)?.message);
    res.status(503).json({ error: ORG_PAUSE_CARRY_FAILED_MESSAGE, code: "outreach_pause_unverified" });
    return false;
  }
}

export async function billingRootMayDepart(
  org: Organization,
  departingUserId: string,
): Promise<{ ok: true } | { ok: false; error: string; code: "BILLING_OWNER_HAS_SUBSCRIPTION" }> {
  if (org.ownerUserId !== departingUserId) return { ok: true };
  const departing = await userDb.getUserById(departingUserId);
  if (!hasLiveSubscription(departing)) return { ok: true };
  return {
    ok: false,
    code: "BILLING_OWNER_HAS_SUBSCRIPTION",
    error:
      "This member's card pays for the organization, and a card cannot be handed to someone else. Have another owner start their own subscription first — then this member can be removed and billing moves to them. If you're stuck, contact support and we can switch it for you.",
  };
}

export async function reassignBillingRootOnDeparture(
  org: Organization,
  departingUserId: string,
  /**
   * The owner performing the removal. They take billing, which is the rule
   * Harsha asked for and the least surprising one: the person who decided the
   * billing owner should go is the person who inherits it, and they find out
   * by seeing the badge land on their own row. Absent on `leave`, where nobody
   * is acting on anyone — that falls back to a deterministic pick.
   */
  actingUserId?: string,
): Promise<boolean> {
  if (org.ownerUserId !== departingUserId) return true; // not the billing root
  const members = await orgDb.getOrgMembers(org.orgId);
  // `roleOf`, not the raw column — deliberately the SAME predicate the
  // last-owner guards use to admit the departure.
  //
  // They used to disagree: the guards ask roleOf (which unions ownerUserId),
  // this asked `m.orgRole === "owner"`. A member who is an owner by union but
  // not by column satisfied the guard and then could not be selected here, so
  // this returned false and the caller got a 409 — AFTER the asset transfers
  // had already run on the removal route. Two predicates for one question is
  // what made that reachable (Greptile, #2297).
  const owners = members.filter(
    (m) => m.userId !== departingUserId &&
      roleOf({ userId: m.userId, orgId: m.orgId, orgRole: m.orgRole }, org) === "owner");
  const successor =
    owners.find((m) => m.userId === actingUserId) ??
    // Deterministic, so a retry picks the same successor as the first attempt.
    owners.sort((a, b) => a.userId.localeCompare(b.userId))[0];
  if (!successor) return false;
  await orgDb.updateOrg(org.orgId, { ownerUserId: successor.userId });
  console.log(
    `[org] billing root moved ${departingUserId} -> ${successor.userId} on departure from ${org.orgId}`,
  );
  return true;
}

// Domain always derived server-side from the acting user's own email — never
// client-supplied — so nobody can claim a domain they don't belong to.
function deriveDomainFromEmail(email: string): string | undefined {
  return email.split("@")[1]?.toLowerCase() || undefined;
}

/**
 * Seat-based billing (ENG-2250): shared `SeatLimitReachedError` → 409 mapping
 * for every membership-creation path (invite-send, accept-invite, and
 * domain-join approval). Returns the 409 response when `error` is the seat
 * limit, or `null` for any other error so the caller's existing catch block
 * handles it exactly as before (unrelated failures must not change shape).
 */
function respondIfSeatLimitReached(error: unknown, res: Response): Response | null {
  if (error instanceof SeatLimitReachedError) {
    return res.status(409).json({ error: error.message, code: SEAT_LIMIT_REACHED });
  }
  return null;
}

/**
 * ENG-3245: the same Meta capability annotation, status and message the
 * personal connected-accounts list returns, so an org owner never sees a
 * teammate's refused ad account as "Active · Connected". ENG-3506: the same goes
 * for a login the platform revoked. Empty for every row neither one decides.
 */
function orgConnectedAccountStatus(account: any): Record<string, unknown> {
  const deadLogin = describeDeadLogin(account);
  const meta = describeMetaAdsConnectionStatus(account);
  if (deadLogin) return { ...meta.capability, ...deadLogin };
  if (!meta.override) return { ...meta.capability };
  return {
    ...meta.capability,
    status: meta.override.status,
    expiry_message: meta.override.expiry_message,
    ...(meta.override.ad_account_access_needed ? { ad_account_access_needed: true } : {}),
  };
}

function sanitizeConnectedAccountForOrgResponse(account: any): any {
  // Credential stripping (access/refresh tokens, API keys, webhook signing
  // keys) delegates to the shared helper (ENG-2258) — this function's own
  // pattern-based denylist missed `webhook_signing_key` (doesn't end in
  // "token" or contain "secret"), which the shared, explicit field list does
  // not.
  const { config: safeConfig, ...safeAccount } = redactAccountSecrets(account);

  // Daily outreach limits are account-activity data, not org-shared connection
  // metadata. The owner-facing account endpoint has its own explicit contract;
  // this member-visible projection must not expose the cap, count, or window.
  const privateOperationalKeys = new Set(['daily_invite_cap', 'daily_volume']);
  const projectedConfig: Record<string, any> = {};
  for (const [key, value] of Object.entries(safeConfig || {})) {
    if (!privateOperationalKeys.has(key)) {
      projectedConfig[key] = value;
    }
  }

  return {
    ...safeAccount,
    config: projectedConfig,
  };
}

/**
 * ENG-953. Projection for `GET /me`, which is membership-gated only — every
 * member of an org reads it, not just the owner.
 *
 * This is an ALLOWLIST, deliberately. The previous code spread the whole
 * `Organization` record (`{ ...org }`), so it returned `secrets` — the
 * encrypted per-org credential map written by the ClickUp and Foreplay OAuth
 * callbacks — and unsanitized `connected_accounts`, to every member. A denylist
 * would re-open the moment someone adds a field, and the failure is silent: a
 * new credential-bearing field leaks with no test turning red and no reviewer
 * prompt. An allowlist fails the other way — a genuinely new *safe* field is
 * merely missing until someone adds it here, which surfaces as a visible bug
 * rather than a quiet disclosure.
 *
 * Tokens are stripped from the two invite collections as well. `pendingInvites`
 * carries `inviteToken` and `pendingDomainJoinRequests` carries `requestToken`;
 * both are bearer values that grant org access, and the portal renders neither
 * (it shows `email` + `invitedAt` only — `OrganizationTab.tsx:599-615`). They
 * were not named in the ENG-953 report; they are the same disclosure class and
 * are covered here rather than left for a second incident.
 */
function projectOrgForMemberResponse(
  org: any,
  includeDomainJoinRequestToken: boolean,
): Record<string, any> {
  return {
    orgId: org.orgId,
    name: org.name,
    ownerUserId: org.ownerUserId,
    // Still projected even though ENG-954 deletes the seat cap that wrote
    // them, because ENG-953's AC4 pins their presence. They resolve to
    // undefined and JSON drops them, so no client sees a stale cap; removing
    // the keys is a follow-up for whoever owns that contract, not something to
    // take unilaterally out of another PR's acceptance criteria.
    maxMembers: org.maxMembers,
    memberCount: org.memberCount,
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,

    brandGuidelines: org.brandGuidelines,
    marketStrategy: org.marketStrategy,
    startupProfiles: org.startupProfiles,

    seoDomains: org.seoDomains,
    cmsType: org.cmsType,
    emailDomain: org.emailDomain,
    fromName: org.fromName,
    slackChannel: org.slackChannel,
    googleAnalyticsProperties: org.googleAnalyticsProperties,
    primaryAnalyticsPropertyId: org.primaryAnalyticsPropertyId,
    gaFilteredDomains: org.gaFilteredDomains,
    clarityProjects: org.clarityProjects,
    productDomain: org.productDomain,
    analyticsConfigSource: org.analyticsConfigSource,
    googleDriveFolders: org.googleDriveFolders,

    autoJoinEnabled: org.autoJoinEnabled,
    autoJoinDomain: org.autoJoinDomain,
    shareSettings: org.shareSettings,
    shareAnalyticsWithOrg: org.shareAnalyticsWithOrg,
    orgMemoryEnabled: org.orgMemoryEnabled,

    // Each collection FAILS CLOSED on a non-array. Passing the raw value
    // through on `else` would have re-opened the exact hole this function
    // closes: a malformed or legacy record whose `connected_accounts` is an
    // object rather than an array would bypass the sanitizer and ship its
    // tokens verbatim. `undefined` serializes away, so a legacy record with the
    // field absent and a malformed record with a junk value both render as
    // "no accounts" rather than as a disclosure. (Greptile flagged these
    // branches as untested; they were also wrong.)
    // Non-object entries are dropped before the sanitizer, which reads
    // `account.config` and would throw on a null — 500-ing `/me` for every
    // member of that org. Dropping rather than passing through keeps the
    // fail-closed direction: an entry we cannot sanitize is never emitted.
    connected_accounts: Array.isArray(org.connected_accounts)
      ? org.connected_accounts
          .filter((account: any) => account !== null && typeof account === "object")
          .map(sanitizeConnectedAccountForOrgResponse)
      : undefined,

    pendingInvites: Array.isArray(org.pendingInvites)
      ? org.pendingInvites.map((invite: any) => ({
          email: invite?.email,
          invitedAt: invite?.invitedAt,
          invitedBy: invite?.invitedBy,
        }))
      : undefined,

    pendingDomainJoinRequests: Array.isArray(org.pendingDomainJoinRequests)
      ? org.pendingDomainJoinRequests.map((r: any) => ({
          userId: r?.userId,
          email: r?.email,
          requestedAt: r?.requestedAt,
          // The settings UI needs this value to call the already-authorized
          // approve/reject endpoints. It remains absent for ordinary members:
          // only callers with `org:members:manage` can receive or use it.
          ...(includeDomainJoinRequestToken ? { requestToken: r?.requestToken } : {}),
        }))
      : undefined,

    // `secrets` is deliberately absent and must stay absent.
  };
}

// Create organization
router.post("/", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const user = await userDb.getUserById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    // User must not already be in an org
    if (user.orgId) {
      return res.status(400).json({ error: "You are already in an organization. Leave your current org first." });
    }

    const { name } = req.body;
    if (!name || typeof name !== "string" || name.trim().length === 0) {
      return res.status(400).json({ error: "Organization name is required" });
    }

    const { subscriptionType, resolved } = await getUserSubscriptionResolution(userId);
    if (!resolved) {
      return res.status(503).json({
        error: "Subscription status is temporarily unavailable. Please try again.",
      });
    }
    if (!ORGANIZATION_CREATION_TIERS.has(subscriptionType.trim().toLowerCase())) {
      return res.status(403).json({
        error: "A Starter plan or higher is required to create an organization.",
      });
    }

    const now = new Date().toISOString();
    const org: Organization = {
      orgId: uuidv4(),
      name: name.trim(),
      ownerUserId: userId,
      // The owner is the org's first member. Seeded directly (no transaction
      // needed — this org doesn't exist in the table until this exact call,
      // so there's no concurrent joiner to race against).
      pendingInvites: [],
      // Seed sharing defaults at creation so the toggle UI and member-fanout
      // gating agree from day one (skills + work plans shared org-wide by
      // default). Without this, new orgs had no shareSettings and default-on
      // features silently fell through to "off" for plain members.
      shareSettings: defaultShareSettings(),
      createdAt: now,
      updatedAt: now,
    };

    await orgDb.createOrg(org);

    // Update user with orgId and owner role
    await userDb.updateUser(userId, { orgId: org.orgId, orgRole: "owner" });

    return res.status(201).json({ success: true, data: org });
  } catch (error) {
    console.error("Error creating organization:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Get current user's organization
router.get("/me", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const user = await userDb.getUserById(userId);
    if (!user || !user.orgId) {
      return res.json({ success: true, data: null });
    }

    const org = await orgDb.getOrgById(user.orgId);
    if (!org) {
      return res.json({ success: true, data: null });
    }

    // Seat-based billing (ENG-2250): surface seat usage so the frontend's
    // already-built paywall/usage UI (`org.seatInfo`) has something to read.
    // `baseSeatsForTier` returns null for a tier with no seat cap concept
    // (Managed, etc.) — that is "unlimited," not "zero," so `seatInfo` must be
    // omitted entirely rather than sent as a capped-at-zero object. The
    // frontend already treats an absent `seatInfo` as "nothing to show," so
    // uncapped orgs need no frontend change. The extra `getOrgMemberCount`
    // read only happens for a capped tier — every other org on every `/me`
    // call pays nothing for this.
    const ownerTier = await getUserSubscriptionType(org.ownerUserId);
    const baseSeats = baseSeatsForTier(ownerTier);
    let seatInfo:
      | {
          baseSeats: number;
          purchasedExtraSeats: number;
          effectiveCap: number | null;
          currentMemberCount: number;
          // Forwarded as-is to the already-built (but, until this field existed,
          // permanently inert — confirmed live, 2026-10-01: the real paywall
          // modal rendered its hardcoded "$50/mo" fallback and no usage-boost
          // line) frontend paywall/usage-boost copy — see SeatPaywallModal's
          // `seatPricing` prop and getSeatUsageBoostCopy. Omitted (not sent
          // with zeros) when the tier has no seatPricing configured yet, same
          // "absent means nothing to show" contract as `seatInfo` itself.
          seatPricing?: {
            priceCents: number;
            usageCreditMicroUsd: number;
            hardCostThresholdMicroUsd?: number;
          };
        }
      | undefined;
    if (baseSeats != null) {
      const currentMemberCount = await orgDb.getOrgMemberCount(org.orgId);
      const ownerTierConfig = await getTierConfig(ownerTier);
      seatInfo = {
        baseSeats,
        purchasedExtraSeats: org.purchasedExtraSeats || 0,
        effectiveCap: effectiveSeatCap(baseSeats, org.purchasedExtraSeats),
        currentMemberCount,
        ...(ownerTierConfig?.seatPricing
          ? {
              seatPricing: {
                priceCents: ownerTierConfig.seatPricing.priceCents,
                usageCreditMicroUsd: ownerTierConfig.seatPricing.usageCreditMicroUsd,
                hardCostThresholdMicroUsd: ownerTierConfig.llmUsagePolicy?.hardCostThresholdMicroUsd,
              },
            }
          : {}),
      };
    }

    // Get members (without sensitive data)
    const members = await orgDb.getOrgMembers(user.orgId);
    // EFFECTIVE role, not the stored column. `roleOf` unions `ownerUserId`, so
    // the billing root holds owner authority whatever their stored `orgRole`
    // says — and that divergence is reachable: another owner can demote them,
    // which changes the column and nothing else.
    //
    // Reporting the raw column then makes the roster contradict the authority
    // on the same screen: the row renders "Member" while `capabilities` for
    // that same user returns `canDeleteOrg`. Worse, a client gating a control
    // on `orgRole !== "owner"` offers an admin a remove button the server then
    // 403s, because `roleOf` disagrees with what the client was told.
    //
    // Found by a live run against real DynamoDB (ENG-954); every mocked test
    // seeded the two fields in agreement, so none of them could see it.
    const safeMembers = members.map((m) => ({
      userId: m.userId,
      email: m.email,
      displayName: m.displayName,
      orgRole: roleOf({ userId: m.userId, orgId: m.orgId, orgRole: m.orgRole }, org),
    }));

    // ENG-953: this used to spread the whole Organization record, which carries
    // org-level `connected_accounts` (with unredacted config) and the encrypted
    // per-org `secrets` map — handed to every member, not just owners. The
    // sanitizer two hundred lines below was already applied to the sibling
    // connected-accounts routes and simply never to this one.
    //
    // An explicit allowlist rather than a denylist, so a future Organization
    // field is absent here until someone deliberately adds it.
    const caller = { userId, orgId: user.orgId, orgRole: user.orgRole };
    const callerRole = roleOf(caller, org);
    const canManageMembers = can(caller, org, "org:members:manage");
    return res.json({
      success: true,
      data: {
        ...projectOrgForMemberResponse(org, canManageMembers),
        // Absent (not null) for an uncapped tier — see the comment above
        // where `seatInfo` is computed.
        seatInfo,
        members: safeMembers,
        // Server-computed capabilities. Clients must gate on these rather than
        // comparing orgRole themselves — that comparison is exactly what has to
        // be updated in every UI each time a role is added, and it is why the
        // portal would silently render an admin as a plain member.
        callerRole,
        capabilities: {
          canManageOrg: can(caller, org, "org:configure"),
          canManageMembers,
          canManageContent: can(caller, org, "org:content:manage"),
          canSeeAllAccounts: can(caller, org, "org:accounts:read"),
          canDeleteOrg: can(caller, org, "org:delete"),
        },
      },
    });
  } catch (error) {
    console.error("Error getting organization:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Update organization (owner only)
router.put("/:orgId", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;
    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:configure"))) {
      return res.status(403).json({ error: "Only org owners and admins can update the organization" });
    }

    // Allow updating org-level profile fields
    const allowedFields = [
      "name", "brandGuidelines", "marketStrategy", "startupProfiles",
      "connected_accounts", "seoDomains", "cmsType", "emailDomain",
      "fromName", "slackChannel", "googleAnalyticsProperties", "googleDriveFolders",
      "autoJoinEnabled",
    ];

    const updates: Partial<Organization> = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        (updates as any)[field] = req.body[field];
      }
    }

    // autoJoinDomain is always derived server-side from the owner's own email
    // — never client-supplied — so an owner can't claim a domain they don't
    // belong to. Disabling clears it so a later re-enable always re-derives.
    if (updates.autoJoinEnabled !== undefined) {
      if (updates.autoJoinEnabled) {
        const ownerEmail = (req as AuthenticatedRequest).user?.email || "";
        if (!isCompanyEmail(ownerEmail)) {
          return res.status(400).json({
            error: "Auto-join can't be enabled for a personal email domain.",
          });
        }
        const domain = deriveDomainFromEmail(ownerEmail);
        if (!domain) {
          return res.status(400).json({ error: "Could not determine your email domain" });
        }
        updates.autoJoinDomain = domain;
      } else {
        (updates as any).autoJoinDomain = null;
      }
    }

    const updated = await orgDb.updateOrg(orgId, updates);
    return res.json({ success: true, data: withoutHotLeadCallInternals(updated) });
  } catch (error) {
    console.error("Error updating organization:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Invite member (owner only)
router.post("/:orgId/invite", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;
    const { email } = req.body;

    if (!email || typeof email !== "string") {
      return res.status(400).json({ error: "Email is required" });
    }

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:members:manage"))) {
      return res.status(403).json({ error: "Only org owners and admins can invite members" });
    }

    // Check if user already in this org
    const targetUser = await userDb.getUserByEmail(email.toLowerCase());
    if (targetUser?.orgId === orgId) {
      return res.status(400).json({ error: "This user is already in your organization" });
    }
    if (targetUser?.orgId) {
      return res.status(400).json({ error: "This user is already in another organization" });
    }

    // Check for existing pending invite
    const pendingInvites = org.pendingInvites || [];
    if (pendingInvites.some((inv) => inv.email === email.toLowerCase())) {
      return res.status(400).json({ error: "An invite is already pending for this email" });
    }

    // Seat-based billing (ENG-2250): checked here at invite-send time, and
    // again in accept-invite at accept time. A pending invite doesn't occupy
    // a seat, so this isn't the only enforcement point — time can pass
    // between a send and an accept, during which the org can fill up some
    // other way (another invite accepted, a domain-join approved), so the
    // accept-time check is the one that actually prevents overfill. This one
    // exists so an owner gets the paywall immediately, at the point where
    // they're deciding whether to invite, rather than only discovering it
    // when the invitee tries to accept.
    await assertSeatAvailable(orgId);

    // Generate invite token
    const inviteToken = crypto.randomBytes(32).toString("hex");

    // Add to pending invites
    const newInvite = {
      email: email.toLowerCase(),
      inviteToken,
      invitedAt: new Date().toISOString(),
      invitedBy: userId,
    };

    await orgDb.updateOrg(orgId, {
      pendingInvites: [...pendingInvites, newInvite],
    });

    // If the invitee already has an account, stamp pendingOrgInvite so they're
    // redirected straight to accept-invite on next login instead of onboarding.
    if (targetUser) {
      await userDb.updateUser(targetUser.userId, {
        pendingOrgInvite: { orgId, inviteToken },
      });
    }

    // Send invite email
    try {
      const { emailService } = await import("../services/emailService");
      const inviteUrl = `${process.env.CUSTOMER_FRONTEND_URL || "http://localhost:5174"}/org/accept-invite?token=${inviteToken}&orgId=${orgId}`;
      const ownerUser = await userDb.getUserById(userId);
      const ownerName = ownerUser?.displayName || ownerUser?.email || "Someone";

      await emailService.sendEmail(
        email.toLowerCase(),
        `You're invited to join ${org.name} on AgentWeb`,
        `${ownerName} has invited you to join the organization "${org.name}" on AgentWeb. Visit ${inviteUrl} to accept the invitation.`,
        `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #1B2549;">You're invited to join ${org.name}</h2>
          <p>${ownerName} has invited you to join their organization on AgentWeb.</p>
          <p>As a member, you'll share the organization's brand guidelines, market strategy, and connected accounts.</p>
          <div style="text-align: center; margin: 30px 0;">
            <a href="${inviteUrl}" style="background-color: #1976d2; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px;">
              Accept Invitation
            </a>
          </div>
          <p style="color: #666; font-size: 14px;">If you don't have an AgentWeb account yet, you'll need to create one first.</p>
          <p>Best regards,<br>The AgentWeb Team</p>
        </div>
        `
      );
    } catch (emailError) {
      console.error("Error sending org invite email:", emailError);
      // Don't fail the invite if email fails — the invite is still created
    }

    return res.json({ success: true, message: "Invitation sent" });
  } catch (error) {
    const seatLimitResponse = respondIfSeatLimitReached(error, res);
    if (seatLimitResponse) return seatLimitResponse;
    console.error("Error inviting member:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Accept invite (invited user)
router.post("/accept-invite", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId, inviteToken } = req.body;

    if (!orgId || !inviteToken) {
      return res.status(400).json({ error: "orgId and inviteToken are required" });
    }

    const user = await userDb.getUserById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    if (user.orgId) {
      return res.status(400).json({ error: "You are already in an organization. Leave your current org first." });
    }

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    // Find and validate the invite
    const pendingInvites = org.pendingInvites || [];
    const inviteIndex = pendingInvites.findIndex(
      (inv) => inv.inviteToken === inviteToken && inv.email === user.email
    );

    if (inviteIndex === -1) {
      return res.status(400).json({ error: "Invalid or expired invitation" });
    }

    // Seat-based billing (ENG-2250): re-checked here at accept time, not just
    // at invite-send time. A pending invite doesn't occupy a seat, so time
    // between send and accept can let the org fill up some other way (e.g.
    // another invite accepted, or a domain-join auto-approved) — this is the
    // check that actually prevents the org from exceeding its cap.
    await assertSeatAvailable(orgId);

    // Add user to org first — the conditional write in joinOrg rejects a user
    // who already belongs to an org, so two concurrent accepts/approvals for the
    // same person resolve to exactly one membership. We
    // intentionally do NOT snapshot the owner's subscription tier onto the
    // member here — the org's effective tier is resolved dynamically from
    // the owner at read time (getUserSubscriptionType), which keeps members
    // in sync with owner up/downgrades and auto-revokes entitlements when
    // they leave. See ENG-288.
    const joinResult = await userDb.joinOrg(userId, orgId, "member");
    if (joinResult === "already_in_org") {
      return res.status(400).json({ error: "You are already in an organization. Leave your current org first." });
    }

    // Only remove the invite once the join actually succeeded — removing it
    // first would silently drop the invite if the atomic join lost the race.
    // (joinOrg's conditional write already cleared pendingOrgInvite on the user
    // as part of the same update.)
    const updatedInvites = [...pendingInvites];
    updatedInvites.splice(inviteIndex, 1);
    await orgDb.updateOrg(orgId, { pendingInvites: updatedInvites });

    return res.json({ success: true, message: "Successfully joined the organization" });
  } catch (error) {
    const seatLimitResponse = respondIfSeatLimitReached(error, res);
    if (seatLimitResponse) return seatLimitResponse;
    console.error("Error accepting invite:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Approve a pending domain-join request (owner only)
router.post("/:orgId/domain-requests/:requestToken/approve", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId, requestToken } = req.params;

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:members:manage"))) {
      return res.status(403).json({ error: "Only org owners and admins can approve domain-join requests" });
    }

    const pendingRequests = org.pendingDomainJoinRequests || [];
    const requestEntry = pendingRequests.find((r) => r.requestToken === requestToken);
    if (!requestEntry) {
      return res.status(400).json({ error: "Invalid or unknown domain-join request" });
    }

    // Cheap early exit — the authoritative check is the conditional write in
    // joinOrg below, which closes the real race: the same user joining twice if
    // the domain matched multiple orgs and another owner approved first. That
    // race is not closeable by a separate read-then-write, however early — see
    // the function's doc comment.
    const targetUser = await userDb.getUserById(requestEntry.userId);
    if (!targetUser) {
      return res.status(404).json({ error: "The requesting user no longer exists" });
    }
    if (targetUser.orgId) {
      return res.status(400).json({ error: "This user is already in an organization" });
    }

    // Seat-based billing (ENG-2250): a domain-join request can sit pending
    // for a while (it waits on owner approval), during which the org can
    // fill up — so this is checked here, right before the join, not when the
    // request was first created.
    await assertSeatAvailable(orgId);

    // Only remove the request from this org's pending list once the join
    // actually succeeds — removing it first would silently drop the request
    // if the atomic join loses the race, with no way to retry.
    const joinResult = await userDb.joinOrg(requestEntry.userId, orgId, "member");
    if (joinResult === "already_in_org") {
      return res.status(400).json({ error: "This user is already in an organization" });
    }

    // Same non-snapshotting join mechanics as accept-invite (see ENG-288) —
    // no tier fields copied. If this is already gone (e.g. a concurrent
    // reject beat us to it, extremely unlikely given the join already
    // succeeded above), that's fine — nothing left to clean up.
    await orgDb.removeDomainJoinRequest(orgId, requestToken);

    return res.json({ success: true, message: "Domain-join request approved" });
  } catch (error) {
    const seatLimitResponse = respondIfSeatLimitReached(error, res);
    if (seatLimitResponse) return seatLimitResponse;
    console.error("Error approving domain-join request:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Reject a pending domain-join request (owner only)
router.post("/:orgId/domain-requests/:requestToken/reject", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId, requestToken } = req.params;

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:members:manage"))) {
      return res.status(403).json({ error: "Only org owners and admins can reject domain-join requests" });
    }

    const removed = await orgDb.removeDomainJoinRequest(orgId, requestToken);
    if (!removed) {
      return res.status(404).json({ error: "No pending domain-join request found for this token" });
    }

    return res.json({ success: true, message: "Domain-join request rejected" });
  } catch (error) {
    console.error("Error rejecting domain-join request:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Cancel a pending invite (owner only)
router.delete("/:orgId/invite/:email", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId, email } = req.params;

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:members:manage"))) {
      return res.status(403).json({ error: "Only org owners and admins can cancel invites" });
    }

    const pendingInvites = org.pendingInvites || [];
    const filtered = pendingInvites.filter((inv) => inv.email !== decodeURIComponent(email).toLowerCase());

    if (filtered.length === pendingInvites.length) {
      return res.status(404).json({ error: "No pending invite found for this email" });
    }

    await orgDb.updateOrg(orgId, { pendingInvites: filtered });

    // Clear the pendingOrgInvite stamp on the user account if they have one
    const targetEmail = decodeURIComponent(email).toLowerCase();
    const targetUser = await userDb.getUserByEmail(targetEmail);
    if (targetUser?.pendingOrgInvite?.orgId === orgId) {
      await userDb.updateUser(targetUser.userId, { pendingOrgInvite: null });
    }

    return res.json({ success: true, message: "Invite cancelled" });
  } catch (error) {
    console.error("Error cancelling invite:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Change a member's role. This is the whole of succession: there is no
// transfer-ownership primitive, because no system surveyed has one — you promote
// someone, then leave. Guarded by the last-one-out invariant so a demote can
// never orphan the org.
router.patch("/:orgId/members/:memberId/role", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId, memberId } = req.params;
    const { role } = req.body ?? {};

    if (role !== "owner" && role !== "admin" && role !== "member") {
      return res.status(400).json({ error: "role must be one of: owner, admin, member" });
    }

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:members:manage"))) {
      return res.status(403).json({ error: "Only org owners and admins can change member roles" });
    }

    const member = await userDb.getUserById(memberId);
    if (!member || member.orgId !== orgId) {
      return res.status(404).json({ error: "Member not found in this organization" });
    }

    const caller = await userDb.getUserById(userId);
    const callerRole = roleOf({ userId, orgId, orgRole: caller?.orgRole }, org);
    const currentRole = roleOf({ userId: memberId, orgId, orgRole: member.orgRole }, org);

    // Only an owner may mint or remove another owner. An admin promoting someone
    // to owner would be a self-service privilege escalation: admins cannot delete
    // the org, owners can, so admin->owner->delete would route around the one
    // authority admins are deliberately denied.
    if ((role === "owner" || currentRole === "owner") && callerRole !== "owner") {
      return res.status(403).json({ error: "Only an owner can grant or revoke owner" });
    }

    if (currentRole === role) {
      return res.json({ success: true, message: `Member is already ${role}`, role });
    }

    // Demoting the billing root is a no-op that reports success. `roleOf`
    // unions `ownerUserId`, so this writes the column and moves no authority:
    // they remain an owner, the roster still says owner, and nothing the
    // caller wanted actually happened. Observed live on the test env — the
    // request returned 200 twice while the target kept `canDeleteOrg`.
    //
    // Refuse it and say why, rather than succeeding at nothing. Succession is
    // still available: promote someone else, then this user leaves, which
    // moves the billing root with them.
    if (memberId === org.ownerUserId && role !== "owner") {
      return res.status(409).json({
        error: "This member owns the organization's billing, so changing their role here would not actually change anything. To hand the organization over, make someone else an owner first — billing moves to them automatically when this member leaves or is removed.",
      });
    }

    // Demoting the last owner orphans the org. This is the path Better Auth
    // missed (better-auth#3651) — remove and leave were guarded, changeRole was
    // not.
    if (currentRole === "owner" && !(await claimOwnerLoss(org, memberId))) {
      return res.status(409).json({
        error: "Cannot demote the only owner. Promote another member to owner first.",
      });
    }

    await userDb.updateUser(memberId, { orgRole: role });
    console.log(`[org-role-change] org=${orgId} member=${memberId} ${member.orgRole ?? "none"} -> ${role} by=${userId}`);
    return res.json({ success: true, message: `Member role set to ${role}`, role });
  } catch (error) {
    console.error("Error changing member role:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Remove member (owner only)
router.delete("/:orgId/members/:memberId", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId, memberId } = req.params;

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:members:manage"))) {
      return res.status(403).json({ error: "Only org owners and admins can remove members" });
    }

    if (memberId === userId) {
      return res.status(400).json({ error: "Cannot remove yourself. Use the leave endpoint or delete the org." });
    }

    const member = await userDb.getUserById(memberId);
    if (!member || member.orgId !== orgId) {
      return res.status(404).json({ error: "Member not found in this organization" });
    }

    if (roleOf({ userId: memberId, orgId, orgRole: member.orgRole }, org) === "owner") {
      // Removing an owner revokes their ownership, so it answers to the same
      // authority as demoting one. Without this an admin — who is 403'd by the
      // role route above for exactly this reason — could reach the same end by
      // deleting the owner outright, which is the strictly larger action.
      const caller = await userDb.getUserById(userId);
      if (roleOf({ userId, orgId, orgRole: caller?.orgRole }, org) !== "owner") {
        return res.status(403).json({ error: "Only an owner can remove an owner" });
      }
      if (!(await claimOwnerLoss(org, memberId))) {
        return res.status(409).json({
          error: "Cannot remove the only owner. Promote another member to owner first.",
        });
      }
    }

    const mayGo = await billingRootMayDepart(org, memberId);
    if (!mayGo.ok) {
      return res.status(409).json({ error: mayGo.error, code: mayGo.code });
    }
    if (!(await reassignBillingRootOnDeparture(org, memberId, userId))) {
      return res.status(409).json({
        error: "Cannot remove the only owner. Promote another member to owner first.",
      });
    }
    // ENG-3401: removal never resumes outreach. After every refusal (so a refused removal pauses nobody's own row), right before the membership is
    // cleared; a 503 here leaves the person a member (a billing pointer already moved to another owner is consistent, as above).
    if (!(await carryOrgPauseOrRefuse(req, res, orgId, [memberId], "removed"))) return;
    await userDb.clearOrgMembership(memberId);
    return res.json({ success: true, message: "Member removed" });
  } catch (error) {
    console.error("Error removing member:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Leave organization (member only, not owner)
router.post("/:orgId/leave", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    const user = await userDb.getUserById(userId);
    if (!user || user.orgId !== orgId) {
      return res.status(400).json({ error: "You are not a member of this organization" });
    }

    // Owners may leave — as long as they are not the last one. This used to
    // block on `ownerUserId === userId` and point at a transfer-ownership route
    // that was never built, which made the primary owner permanently unable to
    // leave their own org.
    if (roleOf({ userId, orgId, orgRole: user.orgRole }, org) === "owner" && !(await claimOwnerLoss(org, userId))) {
      return res.status(409).json({
        error: "You are the only owner. Promote another member to owner before leaving.",
      });
    }

    const mayLeave = await billingRootMayDepart(org, userId);
    if (!mayLeave.ok) {
      return res.status(409).json({
        code: mayLeave.code,
        error:
          "Your card pays for this organization, and a card cannot be handed to someone else. Have another owner start their own subscription first — then you can leave and billing moves to them. If you're stuck, contact support and we can switch it for you.",
      });
    }
    if (!(await reassignBillingRootOnDeparture(org, userId))) {
      return res.status(409).json({
        error: "You are the only owner. Promote another member to owner before leaving.",
      });
    }
    // ENG-3401: leaving never resumes outreach. After every refusal, right before the membership is cleared; a 503 here leaves the person a member.
    if (!(await carryOrgPauseOrRefuse(req, res, orgId, [userId], "left"))) return;
    await userDb.clearOrgMembership(userId);
    return res.json({ success: true, message: "Left the organization" });
  } catch (error) {
    console.error("Error leaving organization:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Delete organization (owner only)
router.delete("/:orgId", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:delete"))) {
      return res.status(403).json({ error: "Only org owners can delete the organization" });
    }

    // Remove all members from the org
    const members = await orgDb.getOrgMembers(orgId);
    // ENG-3401: deleting the organization resumes nobody: its active outreach pause goes onto every member's own row first.
    if (!(await carryOrgPauseOrRefuse(req, res, orgId, members.map((m: any) => m.userId), "org_deleted"))) return;
    for (const member of members) {
      await userDb.updateUser(member.userId, { orgId: null as any, orgRole: null as any });
    }

    // Delete the org
    await orgDb.deleteOrg(orgId);
    // ENG-3401: the organisation's "replied to outreach" stop rows go with it. Best effort: logged when it fails.
    try {
      const { deleteScopeStops } = await import("../services/outreachStopStore");
      await deleteScopeStops(`org:${orgId}`);
    } catch (err) {
      console.error(`[org] could not delete the outreach stop rows of deleted organization ${orgId}:`, (err as Error)?.name);
    }
    // Loaded here, not at the top: the number provisioning chain reaches the Twilio and Secrets Manager clients, which the
    // org routes (and every test that mounts them) should not load unless an organization is actually deleted.
    const { releaseNumberOfDeletedOrg } = await import("../services/voice/numberProvisioning");
    await releaseNumberOfDeletedOrg(org);

    return res.json({ success: true, message: "Organization deleted" });
  } catch (error) {
    console.error("Error deleting organization:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Seat-based billing (ENG-2243..2246) error mapping shared by both routes
// below. orgSeatBillingService throws plain `Error`s with descriptive
// messages for expected, client-correctable conditions (org/owner not found,
// owner has no Stripe subscription yet, tier has no seatPricing configured,
// or — removeExtraSeat only — removal would drop below occupied seats). Those
// map to 404/400 with their own message, since it's safe and useful to show
// the caller (they're the org's billing owner). Anything else — a raw Stripe
// SDK error, a DB failure, or any other unexpected exception — must NOT reach
// the client as-is: Stripe error text/stack can carry internal identifiers or
// implementation detail that has no business being in a 500 body, so those
// collapse to a generic message. The full error is always logged server-side.
function mapSeatBillingError(error: any, res: Response): Response {
  const message = typeof error?.message === "string" ? error.message : "";

  if (message.startsWith("Cannot remove extra seat")) {
    return res.status(400).json({ error: message });
  }
  if (/\bnot found\b/i.test(message)) {
    return res.status(404).json({ error: "Organization not found" });
  }
  if (message.includes("has no Stripe subscription") || message.includes("no seatPricing configured")) {
    return res.status(400).json({ error: message });
  }

  console.error("Error managing extra seat:", error);
  return res.status(500).json({ error: "Internal server error" });
}

// Seat-based billing (ENG-2243..2246): purchase/remove an extra paid team
// seat for the org. Owner-only (isBillingRoot) — this charges the org's
// billing owner's Stripe subscription, not a generic "manager" action.
router.post("/:orgId/seats", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;
    const org = await orgDb.getOrgById(orgId, ["orgId", "ownerUserId"]);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!isBillingRoot({ userId }, org)) {
      return res.status(403).json({ error: "Only the organization's billing owner can purchase extra seats" });
    }

    const { newTotalSeats } = await purchaseExtraSeat(orgId);
    const ownerTier = await getUserSubscriptionType(org.ownerUserId);
    const effectiveCap = effectiveSeatCap(baseSeatsForTier(ownerTier), newTotalSeats);

    return res.json({ newTotalSeats, effectiveCap });
  } catch (error: any) {
    return mapSeatBillingError(error, res);
  }
});

router.delete("/:orgId/seats", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;
    const org = await orgDb.getOrgById(orgId, ["orgId", "ownerUserId"]);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!isBillingRoot({ userId }, org)) {
      return res.status(403).json({ error: "Only the organization's billing owner can remove extra seats" });
    }

    const { newTotalSeats } = await removeExtraSeat(orgId);
    const ownerTier = await getUserSubscriptionType(org.ownerUserId);
    const effectiveCap = effectiveSeatCap(baseSeatsForTier(ownerTier), newTotalSeats);

    return res.json({ newTotalSeats, effectiveCap });
  } catch (error: any) {
    // removeExtraSeat throws a plain, descriptive Error when removing a seat
    // would drop the org below its currently-occupied extra-seat count —
    // that's a client-correctable 400, not a server failure.
    return mapSeatBillingError(error, res);
  }
});

// Get members with connected accounts info (for the shared accounts view)
router.get("/:orgId/connected-accounts", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;

    const user = await userDb.getUserById(userId);
    if (!user || user.orgId !== orgId) {
      return res.status(403).json({ error: "Not a member of this organization" });
    }

    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    // Collect connected accounts from all members with "addedBy" labels
    const members = await orgDb.getOrgMembers(orgId);
    const allAccounts: Array<any> = [];

    // Org-level accounts first
    if (org.connected_accounts) {
      for (const account of org.connected_accounts) {
        allAccounts.push({
          ...sanitizeConnectedAccountForOrgResponse(account),
          ...orgConnectedAccountStatus(account),
          addedBy: "organization",
          addedByName: org.name,
          isOrgLevel: true,
        });
      }
    }

    const ownerCanManageOrgAccounts = canSeeAllOrgAccounts(user, org);

    // Member personal accounts. Members only see accounts explicitly shared with the org.
    // Org owners see all member-connected accounts so they can decide what becomes an
    // org resource without copying credentials between users.
    for (const member of members) {
      if (member.connected_accounts) {
        for (const account of member.connected_accounts) {
          if (!account.sharedWithOrg && !ownerCanManageOrgAccounts) continue;
          allAccounts.push({
            ...sanitizeConnectedAccountForOrgResponse(account),
            ...orgConnectedAccountStatus(account),
            addedBy: member.userId,
            addedByName: member.displayName || member.email,
            isOrgLevel: false,
            canManageSharing: ownerCanManageOrgAccounts,
            adminManaged: !!account.sharedWithOrg,
          });
        }
      }
    }

    return res.json({ success: true, data: allAccounts });
  } catch (error) {
    console.error("Error getting org connected accounts:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ENG-2595: compare-and-swap on a member's whole connected_accounts list.
// Both the share PATCH and the member DELETE read the list, change one entry,
// and write the list back; without a condition, two near-simultaneous writes on
// the same member silently drop one change. The write is conditioned on the
// stored list still equalling what we read, and re-read/retried on conflict.
// Operates on the RAW stored list (not a normalised copy) so legacy entries
// with no config can still be removed.
async function mutateMemberAccounts(
  memberUserId: string,
  mutate: (accounts: any[]) => any[] | null,
): Promise<"ok" | "not_found"> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const member = await userDb.getUserById(memberUserId);
    const current = Array.isArray(member?.connected_accounts) ? (member!.connected_accounts as any[]) : [];
    const next = mutate(current);
    if (!next) return "not_found";
    try {
      await userDb.updateUser(memberUserId, { connected_accounts: next } as any, {
        condition: current.length === 0
          ? { expression: "attribute_not_exists(#caCas) OR size(#caCas) = :caZero", names: { "#caCas": "connected_accounts" }, values: { ":caZero": 0 } }
          : { expression: "#caCas = :caPrev", names: { "#caCas": "connected_accounts" }, values: { ":caPrev": current } },
      });
      return "ok";
    } catch (err: any) {
      if (err?.code === "ConditionalCheckFailedException" || err?.name === "ConditionalCheckFailedException") continue;
      throw err;
    }
  }
  throw new Error("connected_accounts write kept conflicting");
}

// Toggle sharing a personal connected account with the org
router.patch("/connected-accounts/:platform/:accountId/share", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const user = await userDb.getUserById(userId);
    if (!user?.orgId) {
      return res.status(403).json({ error: "You are not a member of any organization" });
    }

    const { platform, accountId } = req.params;
    const { sharedWithOrg } = req.body;
    if (typeof sharedWithOrg !== "boolean") {
      return res.status(400).json({ error: "sharedWithOrg must be a boolean" });
    }

    const org = await orgDb.getOrgById(user.orgId);
    if (!org) {
      return res.status(404).json({ error: "Organization not found" });
    }

    const requesterIsOwner = canManageOrgAccounts(user, org);
    let accountOwner = user;
    let accounts = user.connected_accounts || [];
    let idx = accounts.findIndex(
      (a: any) => a.platform === platform && a.account_id === accountId
    );

    if (idx === -1 && requesterIsOwner) {
      const members = await orgDb.getOrgMembers(user.orgId);
      for (const member of members) {
        const memberAccounts = member.connected_accounts || [];
        const memberIdx = memberAccounts.findIndex(
          (a: any) => a.platform === platform && a.account_id === accountId
        );
        if (memberIdx !== -1) {
          accountOwner = member;
          accounts = memberAccounts;
          idx = memberIdx;
          break;
        }
      }
    }

    if (idx === -1) {
      return res.status(404).json({ error: "Connected account not found" });
    }

    if (accountOwner.userId !== userId && !requesterIsOwner) {
      return res.status(403).json({ error: "Only the org owner can manage another member's connected accounts" });
    }

    const existingAccount = accounts[idx];
    if (existingAccount.sharedWithOrg && sharedWithOrg === false && !requesterIsOwner) {
      return res.status(403).json({ error: "Only the org owner can unshare an org-shared connected account" });
    }

    const result = await mutateMemberAccounts(accountOwner.userId, (list) => {
      const i = list.findIndex((a: any) => a?.platform === platform && a?.account_id === accountId);
      if (i === -1) return null;
      const updated = [...list];
      updated[i] = { ...updated[i], sharedWithOrg };
      return updated;
    });
    if (result === "not_found") {
      return res.status(404).json({ error: "Connected account not found" });
    }

    return res.json({
      success: true,
      sharedWithOrg,
      ownerUserId: accountOwner.userId,
      adminManaged: requesterIsOwner,
    });
  } catch (error) {
    console.error("Error toggling connected account org sharing:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ENG-2595: org owners/admins disconnect a *member's* connected account.
// The personal DELETE /api/oauth/connected-accounts/:platform/:accountId only
// touches the caller's own record, so an owner looking at a teammate's broken
// account (e.g. Meta "Ads permission missing") had no way to remove it.
// Scope: org-managers only, target must belong to a member of the caller's own
// org, and the caller's own accounts keep using the personal route.
// Platforms with remote-side cleanup (Calendly webhooks, Unipile sessions) are
// refused here — that cleanup needs the owner's own credentials/context.
const MEMBER_DISCONNECT_UNSUPPORTED_PLATFORMS = new Set(["calendly", "unipile"]);

router.delete("/connected-accounts/:platform/:accountId", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const user = await userDb.getUserById(userId);
    if (!user?.orgId) {
      return res.status(403).json({ error: "You are not a member of any organization" });
    }
    const org = await orgDb.getOrgById(user.orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!canManageOrgAccounts(user, org)) {
      return res.status(403).json({ error: "Only the org owner can disconnect another member's connected account" });
    }

    const { platform, accountId } = req.params;
    if (MEMBER_DISCONNECT_UNSUPPORTED_PLATFORMS.has(platform)) {
      return res.status(409).json({ error: `Ask the member who connected this ${platform} account to disconnect it` });
    }

    const members = await orgDb.getOrgMembers(user.orgId);
    const owner = members.find(
      (m: any) => m.userId !== userId && m.orgId === user.orgId &&
        (m.connected_accounts || []).some((a: any) => a.platform === platform && a.account_id === accountId)
    );
    if (!owner) {
      return res.status(404).json({ error: "Connected account not found" });
    }

    const result = await mutateMemberAccounts(owner.userId, (list) => {
      const next = list.filter((a: any) => !(a?.platform === platform && a?.account_id === accountId));
      return next.length === list.length ? null : next;
    });
    if (result === "not_found") {
      return res.status(404).json({ error: "Connected account not found" });
    }
    invalidateCachedPixels(owner.userId);
    console.log(`[org] ENG-2595 member account disconnect: actor=${userId} org=${user.orgId} member=${owner.userId} platform=${platform} account=${accountId}`);
    return res.json({ success: true, ownerUserId: owner.userId });
  } catch (error) {
    console.error("Error disconnecting member connected account:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Copy owner's profile data to org (owner only)
router.post("/:orgId/copy-profile", async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { orgId } = req.params;
    const org = await orgDb.getOrgById(orgId);
    if (!org) return res.status(404).json({ error: "Organization not found" });

    if (!(await callerCan(userId, org, "org:configure"))) {
      return res.status(403).json({ error: "Only org owners and admins can copy profile data" });
    }

    const user = await userDb.getUserById(userId);
    if (!user) return res.status(404).json({ error: "User not found" });

    // Copy only shared profile fields from user to org
    // Currently only brand guidelines and market strategy are shared at org level
    const profileFields: Partial<Organization> = {};
    if (user.brandGuidelines) profileFields.brandGuidelines = user.brandGuidelines;
    const marketStrategy = buildOrgMarketStrategyForCopy(user);
    if (marketStrategy) profileFields.marketStrategy = marketStrategy;

    if (Object.keys(profileFields).length === 0) {
      return res.json({ success: true, message: "No profile data to copy", copiedFields: [] });
    }

    const updated = await orgDb.updateOrg(orgId, profileFields);
    return res.json({
      success: true,
      message: "Profile data copied to organization",
      copiedFields: Object.keys(profileFields),
      data: withoutHotLeadCallInternals(updated),
    });
  } catch (error) {
    console.error("Error copying profile to org:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
