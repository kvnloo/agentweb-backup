/**
 * ENG-2303 P2 — Zoma onboarding for external MCP agents (Claude Code, Codex, Hermes).
 *
 * `zoma_status` tells the agent what the user still has to do, one step at a time, with a
 * direct link: login is handled by MCP OAuth before any tool runs; then a payment method on
 * file (Stripe-hosted Checkout, mode=setup — saves a card, charges nothing); then a usable
 * Meta ad-account connection (the existing Meta OAuth connect URL).
 *
 * Readiness is DERIVED: the user row, connected accounts, and the Stripe
 * customer's payment methods. ENG-2880 optionally records first-observed activation
 * milestones separately on AW-Users (dark; requires data-plane approval). A
 * Stripe customer created for a user without `stripe_customer_id` carries
 * `metadata.userId` and is found again by search instead of being written to the user row.
 *
 * Reads never depend on this module. Writes (ENG-2303 P3) call `assertZomaWriteReady`.
 *
 * ENG-3134 (Zoma redesign): nothing here sends the user to the AgentWeb (Emma) app. The Meta
 * link finishes on Zoma's own pages (state `zoma: ZOMA_MCP_SETUP`), the card link returns to
 * Zoma's own page, and the first answer is "Hey, welcome to Zoma." plus one question.
 */
import { ActivationStage, emitActivation } from '../services/zomaActivationEvents';
import crypto from 'crypto';
import { userDb } from '../services/db';
import { stripeService, type UserPaymentMethod } from '../services/stripeService';
import { buildMetaConnectUrl } from '../services/metaConnectUrl';
import { getBackendUrl } from './oauth/authChallenge';
import { zomaMcpStateClaims } from './zomaSetupLinks';
import { getAccountsByUserIdIncludingOrgShared, type ConnectedAccount } from '../services/connectedAccountsDb';
import { getMcpUserUsage, type McpUserUsage } from '../services/mcpUsageEventsService';
import { getAccessiblePageIds, getMetaAdsNoPagesMessage, getMetaPagesAccessState, META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';
import { META_BUSINESS_PAGES_SETTINGS_URL } from './metaPageAccessRefusal';
import {
  GOOGLE_ADS_PROVIDER, googleToolkitEnabled, LINKEDIN_ADS_PROVIDER, LINKEDIN_READ_SCOPES_NEEDED, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled,
  connectionGoneMessage, isOwnAccount, linkedInConnectionHolds, LINKEDIN_WRITE_SCOPE_NEEDED, META_PROVIDER, metaConnectionIsUsable, metaUnusableMessage, ownAccountsToReconnect, X_ADS_PROVIDER, xAdsToolkitEnabled, ZOMA_PROVIDERS, type ZomaPlatform, type ZomaProvider,
} from './zomaProviders';

import { linkedInAdsHiddenFrom, youtubeAdsToolkitEnabled, type ZomaToolName } from './zomaToolDefinitions';
import {
  adsExperienceQuestionText, defaultAdsExperienceStore, newToAdsGuideText, parseZomaAdsExperience,
  ZOMA_ADS_EXPERIENCE_VALUES, ZOMA_META_LOGIN_NOTE, ZOMA_NOT_INTERESTED_MESSAGE, type ZomaAdsExperience,
} from './zomaAdsExperience';
import {
  formatZomaBillingUsage, formatZomaPlanLine, getZomaBillingConfig, getZomaBillingUsage, getZomaPlanSummary, ZOMA_PRICING_URL, restrictsInChatSelling, zomaBillingUsageFor,
  type ZomaBillingAudience, type ZomaBillingUsage, type ZomaPlanSummary,
} from './zomaBilling';

import { ZomaNotReadyError } from './zomaErrors';
import { parseZomaConnectFailure, zomaConnectFailureText, type ZomaConnectFailure } from './zomaConnectFailure';

export { ZomaNotReadyError };

export interface ZomaMetaAccountSummary {
  account_id: string;
  name?: string;
  currency?: string;
  /** D4: only `granted_scopes` (from Meta's debug_token) is authoritative. */
  ads_management: 'granted' | 'missing' | 'unknown';
  /** Both catalog permissions (business_management, catalog_management) are in granted_scopes. */
  catalog_access?: 'granted';
  /**
   * ENG-3078: present only when the stored Page probe (`has_meta_pages`) says no Facebook
   * Page is accessible. Absent for granted and for never-probed, which must change nothing.
   */
  page_access?: 'missing';
}

/**
 * ENG-3125: why a connected Meta ad account still cannot create ads — no Facebook Page the
 * connection can use. Derived from the stored Page probe (ENG-2232), never from a live call.
 */
export type ZomaMetaPageBlockerReason = 'no_page_exists' | 'page_not_granted' | 'no_advertiser_role';

export const META_CREATE_PAGE_URL = 'https://www.facebook.com/pages/create';
export { META_BUSINESS_PAGES_SETTINGS_URL };

export interface ZomaMetaPageBlocker {
  type: 'meta_page_access';
  reason: ZomaMetaPageBlockerReason;
  /** Ad accounts (without act_) whose Page access is confirmed missing. */
  account_ids: string[];
  /** The Page this account's existing ads run under, when known. */
  page_id?: string;
  /** The canonical refusal text the ad write gate returns (ENG-3078). */
  message: string;
  /** Step-by-step instructions an agent can relay verbatim. */
  steps: string[];
  /** Fresh Meta connect link (auth_type=rerequest, so Meta re-offers Page selection). */
  link?: string;
  create_page_url?: string;
}

export interface ZomaGoogleAdsAccountSummary {
  customer_id: string;
  name?: string;
  currency?: string;
  login_customer_id?: string;
}

/**
 * ENG-3519: set only while the platform is ready: the caller's own accounts there whose login is gone while
 * another one still works. `link` is then a connect link for them.
 */
interface ZomaGoneLogins {
  needs_reconnect_account_ids?: string[];
}

export interface ZomaReadiness {
  email?: string;
  /**
   * ENG-3195: `required: false` is present only while no card is asked for at setup
   * (ZOMA_REQUIRE_PAYMENT_METHOD unset). `ready` is then true without any card on file, so the
   * checklist leaves the "Payment method on file" line out instead of ticking it.
   */
  payment: { ready: boolean; required?: false; link?: string; error?: string };
  /**
   * `reason: 'meta_reconnect_for_changes'`: a connected Meta ad account lacks a recorded
   * ads_management grant, so reads work but the write gate refuses every change on it. `link` is
   * then a reconnect link (auth_type=rerequest) and setup is not "All set".
   * `reason: 'meta_ad_account_not_shared'` (ENG-3516): none of the person's own connected ad accounts
   * (`not_shared_account_ids`) was shared with them in Meta, and every login is still valid.
   * An admin fixes that in Meta Business Settings, so there is no `link`.
   */
  meta: {
    ready: boolean; accounts: ZomaMetaAccountSummary[]; link?: string;
    reason?: 'meta_reconnect_for_changes' | 'meta_ad_account_not_shared';
    reconnect_account_ids?: string[]; not_shared_account_ids?: string[];
  } & ZomaGoneLogins;
  /**
   * ENG-2823/ENG-2973: always present. While the Google Ads provider is disabled
   * (ZOMA_GOOGLE_ENABLED off) it is `{ available: false, ready: false, accounts: [],
   * writes_enabled: false, reason: 'google_ads_provider_disabled' }` so callers can tell
   * "not offered on this deployment" apart from a missing field.
   */
  google_ads: {
    available: boolean;
    ready: boolean;
    accounts: ZomaGoogleAdsAccountSummary[];
    link?: string;
    writes_enabled: boolean;
    reason?: 'google_ads_provider_disabled';
  } & ZomaGoneLogins;
  /**
   * ENG-3142: present only while ZOMA_X_ADS_ENABLED is on (absent otherwise, so X is never
   * advertised before the flip).
   */
  x_ads?: {
    available: true;
    ready: boolean;
    accounts: Array<{ account_id: string; name?: string; currency?: string }>;
    link?: string;
    writes_enabled: boolean;
  } & ZomaGoneLogins;
  /**
   * Present only while ZOMA_LINKEDIN_ADS_ENABLED is "read" or "true" (absent otherwise, so LinkedIn is
   * never advertised before the flip). Read mode: reading and reporting work, `writes_enabled` is false
   * with reason `linkedin_standard_tier_pending` (creating or editing needs LinkedIn Standard-tier
   * approval, and then only works on ad accounts LinkedIn has enabled for the app). Full mode:
   * `writes_enabled` follows the other providers (payment on file and a connected account), plus the
   * write consent (rw_ads); a connection made in read mode needs a reconnect (`linkedin_reconnect_for_changes`).
   */
  linkedin_ads?: {
    available: true;
    ready: boolean;
    accounts: Array<{ account_id: string; name?: string; currency?: string }>;
    link?: string;
    writes_enabled: boolean;
    reason?: 'linkedin_standard_tier_pending' | 'linkedin_reconnect_for_changes';
  } & ZomaGoneLogins;
  /** Meta writes (unchanged meaning). Google writes are google_ads.writes_enabled. */
  writes_enabled: boolean;
  /**
   * ENG-3128: answer to "How familiar are you with ads?" (null until answered). It is asked
   * before any other step; `not_interested` ends setup with a thank-you and no further steps.
   */
  ads_experience: ZomaAdsExperience | null;
  /**
   * ENG-3125: Meta is connected but ads will fail for lack of a usable Facebook Page. While
   * set, setup is not complete: zoma_status never says "All set" and the device flow never
   * issues its token or shows "You're set".
   */
  blocker: ZomaMetaPageBlocker | null;
  /**
   * ENG-3131: present only while ZOMA_BILLING_ENABLED=true. Reads and drafts never need it;
   * a write that makes ads live needs `publish_enabled`. `link` is the $1 trial Checkout.
   */
  plan?: ZomaPlanSummary;
  next_step: string | null;
  /** ENG-3134: Zoma's guide. */
  docs_url?: string;
  /**
   * A Databricks-origin connection (zomaDatabricksOrigin.ts). Since Databricks stage 2 it has the same setup,
   * plan and tools as every client; changes that can raise spend also need the user's approval in the browser
   * (zomaDatabricksApproval.ts), which ZOMA_DATABRICKS_STATUS_NOTE explains.
   */
  databricks?: true;
  /**
   * The last browser connect that ended on a failure page (declined, no ad account on that login, a platform
   * error), until a later connect succeeds. A new one ends a zoma_status wait like any other change.
   */
  connect_failure?: ZomaConnectFailure;
}

export interface ZomaOnboardingDeps {
  getUser: (userId: string) => Promise<any>;
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  findLiveCustomerId: (user: any, userId: string) => Promise<string | null>;
  createCustomerForUser: (userId: string, email: string | undefined) => Promise<string>;
  resolvePaymentMethod: (user: any, userId: string) => Promise<UserPaymentMethod>;
  createPaymentMethodSetupSession: (p: { stripeCustomerId: string; userId: string; successUrl: string; cancelUrl: string }) => Promise<{ url?: string | null }>;
  buildMetaConnectUrl: (userId: string) => Promise<string>;
  /** ENG-2823: Google Ads connect link; defaults to the same URL GET /api/oauth/google-ads/init returns. */
  buildGoogleAdsConnectUrl?: (userId: string) => Promise<string>;
  /** ENG-2823: defaults to googleToolkitEnabled(). */
  googleEnabled?: () => boolean;
  /** ENG-3142: defaults to xAdsToolkitEnabled(). */
  xAdsEnabled?: () => boolean;
  /** ENG-3142: signed X Ads connect link (routes/xAdsAuth.ts /start). */
  buildXAdsConnectUrl?: (userId: string) => Promise<string>;
  /** LinkedIn Ads is on for Zoma (read or full); defaults to linkedInAdsToolkitEnabled(). */
  linkedInAdsEnabled?: () => boolean;
  /** LinkedIn Ads writes are on (full mode only); defaults to linkedInAdsWritesEnabled(). */
  linkedInWritesEnabled?: () => boolean;
  /** LinkedIn Ads connect link; defaults to the signed-state consent URL (services/linkedInAdsConnectUrl.ts). */
  buildLinkedInAdsConnectUrl?: (userId: string) => Promise<string>;
  /** ENG-3134: origin of Zoma's own pages (card return, docs) — the API, never the Emma app. */
  pagesUrl: () => string;
  now: () => number;
  /** zoma_status wait=true: pause between state checks; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  getUsage: (userId: string, range: { start: string; end: string }) => Promise<McpUserUsage>;
  /** ENG-3128: persist the ads-experience answer on the user row. */
  saveAdsExperience?: (userId: string, answer: ZomaAdsExperience) => Promise<void>;
  /** ENG-3131 plan section of zoma_status; undefined while billing is off. A directory caller gets no checkout link. */
  getPlan?: (userId: string, opts?: { mintLink?: boolean } & ZomaBillingAudience) => Promise<ZomaPlanSummary | undefined>;
  /** zoma_status wait for a Meta-side step: reads fields of the user's own ad account node (act_X). */
  readMetaAccount?: (userId: string, accountId: string, fields: string) => Promise<any>;
  /** ENG-3130 included/used/overage block of zoma_usage; undefined while billing is off. */
  getBillingUsage?: (userId: string) => Promise<ZomaBillingUsage | undefined>;
}

const defaultDeps: ZomaOnboardingDeps = {
  getUser: (userId) => userDb.getUserById(userId),
  listAccounts: getAccountsByUserIdIncludingOrgShared,
  findLiveCustomerId: (user, userId) => stripeService.findLiveCustomerIdForUser(user, userId),
  createCustomerForUser: (userId, email) => stripeService.createCustomerForUser(userId, email),
  resolvePaymentMethod: (user, userId) => stripeService.resolveUserPaymentMethod(user, userId),
  createPaymentMethodSetupSession: (p) => stripeService.createPaymentMethodSetupSession(p),
  // ENG-3134: the callback finishes on Zoma's pages for this user, not in the AgentWeb portal.
  buildMetaConnectUrl: (userId) => buildMetaConnectUrl(userId, 'marketing', zomaMcpStateClaims('meta')),
  pagesUrl: getBackendUrl,
  now: () => Date.now(),
  getUsage: (userId, range) => getMcpUserUsage(userId, range),
  saveAdsExperience: (userId, answer) => defaultAdsExperienceStore.save(userId, answer, new Date().toISOString()),
  getPlan: (userId, opts) => getZomaPlanSummary(userId, undefined, opts),
  readMetaAccount: async (userId, accountId, fields) =>
    (await import('../services/agentModeService')).agentModeService.readToolkitMetaCatalogGraph(userId, accountId, `act_${accountId}`, { fields }),
  getBillingUsage: (userId) => getZomaBillingUsage(userId),
};

/** Same usability rule the toolkit gateway applies to account resolution (now in zomaProviders). */
export { metaConnectionIsUsable };

export function adsManagementScopeState(account: ConnectedAccount): ZomaMetaAccountSummary['ads_management'] {
  const granted = (account.config as any)?.granted_scopes;
  if (!Array.isArray(granted)) return 'unknown';
  return granted.includes('ads_management') ? 'granted' : 'missing';
}

function catalogScopesGranted(cfg: any): boolean {
  const granted: unknown = cfg?.granted_scopes;
  return Array.isArray(granted) && granted.includes('business_management') && granted.includes('catalog_management');
}

function summarize(account: ConnectedAccount): ZomaMetaAccountSummary {
  const cfg: any = account.config;
  return {
    account_id: String(cfg?.ad_account_id || account.account_id || '').replace(/^act_/, ''),
    name: (account as any).account_name,
    currency: cfg?.currency,
    ads_management: adsManagementScopeState(account),
    ...(getMetaPagesAccessState(cfg) === 'missing' ? { page_access: 'missing' as const } : {}),
    ...(catalogScopesGranted(cfg) ? { catalog_access: 'granted' as const } : {}),
  };
}

const declinedPagePermission = (cfg: any): boolean =>
  Array.isArray(cfg?.declined_required_permissions) &&
  cfg.declined_required_permissions.some((p: unknown) => typeof p === 'string' && p.startsWith('pages_'));

/**
 * ENG-3125: classify a confirmed-missing Page state from what the connect/sweep probe stored.
 *  - existing ads run under a Page this connection cannot reach:
 *      the connection shares no Pages at all  -> page_not_granted (Page skipped on "Choose Pages")
 *      it shares other Pages but not that one -> no_advertiser_role (no "Create ads" access to it)
 *  - a pages_* permission was declined         -> page_not_granted
 *  - zero Pages and no Page of record          -> no_page_exists
 */
export function classifyMetaPageBlocker(cfg: any): ZomaMetaPageBlockerReason {
  const accessible = getAccessiblePageIds(cfg);
  const pageCount = typeof cfg?.meta_page_count === 'number' ? cfg.meta_page_count : accessible?.length;
  const existingPage = typeof cfg?.existing_ads_page_id === 'string' && cfg.existing_ads_page_id ? cfg.existing_ads_page_id : undefined;
  if (existingPage) return (pageCount ?? 0) > 0 ? 'no_advertiser_role' : 'page_not_granted';
  if (declinedPagePermission(cfg)) return 'page_not_granted';
  if (pageCount === 0) return 'no_page_exists';
  return 'page_not_granted';
}

/** ENG-3125: agent-relayable fix steps per reason. `link` is a fresh Meta connect link. */
export function metaPageFixSteps(
  reason: ZomaMetaPageBlockerReason,
  opts: { link?: string; pageId?: string; connectText?: string } = {},
): string[] {
  const connectTail = opts.connectText ?? (opts.link
    ? `open this Meta connect link and log in with the same Facebook account → ${opts.link}`
    : 'ask me for a fresh Meta connect link, open it and log in with the same Facebook account.');
  const connect = connectTail.charAt(0).toUpperCase() + connectTail.slice(1);
  const page = opts.pageId ? `Facebook Page ${opts.pageId}` : 'the Facebook Page you advertise from';
  const done = 'Tell me when it is done and I will re-check.';
  if (reason === 'no_page_exists') {
    return [
      `Create a Facebook Page for the business (skip if you already have one) → ${META_CREATE_PAGE_URL}`,
      connect,
      'When Meta asks which Pages to share, select that Page (or all current and future Pages) and approve every requested permission.',
      done,
    ];
  }
  if (reason === 'page_not_granted') {
    return [
      connect,
      'When Meta opens, choose Edit access (Edit settings) instead of continuing with the previous choices.',
      `On the Pages step select ${page} — or all current and future Pages — then approve every requested permission.`,
      done,
    ];
  }
  return [
    `This Facebook account does not have "Create ads" (Advertiser) access to ${page}.`,
    `Ask whoever manages that Page to open Meta Business Settings → Pages → select the Page → Assign people, and give you the "Create ads" / Ads task (${META_BUSINESS_PAGES_SETTINGS_URL}). For a Page outside a Business portfolio: Page settings → Page access → Add new, with Ads task access.`,
    `Once access is granted, ${connectTail}`,
    `On the Pages step select ${page} and approve every requested permission.`,
    done,
  ];
}

/**
 * ENG-3125 (was ENG-3078's plain message): a structured blocker for usable Meta accounts whose
 * Page access is confirmed missing. Never-probed (unknown) and granted change nothing.
 */
export function metaPageBlocker(accounts: ConnectedAccount[], link?: string): ZomaMetaPageBlocker | null {
  const missing = accounts.filter((a) => getMetaPagesAccessState(a.config as any) === 'missing');
  if (missing.length === 0) return null;
  const cfg: any = missing[0].config;
  const reason = classifyMetaPageBlocker(cfg);
  const pageId = typeof cfg?.existing_ads_page_id === 'string' && cfg.existing_ads_page_id ? cfg.existing_ads_page_id : undefined;
  return {
    type: 'meta_page_access',
    reason,
    account_ids: missing.map((a) => summarize(a).account_id),
    ...(pageId ? { page_id: pageId } : {}),
    message: [...new Set(missing.map((a) => getMetaAdsNoPagesMessage(a.config as any)))].join('\n'),
    steps: metaPageFixSteps(reason, { link, pageId }),
    ...(link ? { link } : {}),
    ...(reason === 'no_page_exists' ? { create_page_url: META_CREATE_PAGE_URL } : {}),
  };
}

/** ENG-3127: the Page step leads with the fact that reads still work; only ad creation is blocked. */
export const META_PAGE_READS_OK = 'Reading your Meta campaigns and reports works. Creating new ads is blocked until this is fixed:';

/** The blocker as zoma_status next_step text: reads-still-work lead, the canonical problem, then numbered steps. */
export function formatMetaPageBlocker(b: ZomaMetaPageBlocker): string {
  return [META_PAGE_READS_OK, b.message, '', 'To fix it:', ...b.steps.map((step, i) => `${i + 1}. ${step}`)].join('\n');
}

function usableAccounts(accounts: ConnectedAccount[], provider: ZomaProvider, now: number): ConnectedAccount[] {
  return accounts.filter((a) => provider.isAdAccount(a) && provider.isUsable(a, now));
}

function summarizeGoogle(account: ConnectedAccount): ZomaGoogleAdsAccountSummary {
  const cfg: any = account.config;
  return {
    customer_id: String(cfg?.customer_id ?? ''),
    name: (account as any).account_name,
    currency: cfg?.currency,
    login_customer_id: cfg?.login_customer_id,
  };
}

async function defaultXAdsConnectUrl(userId: string): Promise<string> {
  return (await import('./zomaXAdsConnect')).buildXAdsConnectLink(userId, getBackendUrl());
}

async function defaultLinkedInAdsConnectUrl(userId: string): Promise<string> {
  // Same pattern as Google: the state carries `zoma`, so the callback finishes on Zoma's pages for this user.
  // Consent asks only for the scopes of the current mode (read: no write scope).
  // The user's existing LinkedIn connections' scopes are asked for too, so a reconnect never narrows one.
  const { buildZomaLinkedInConnectUrl } = await import('../services/linkedInAdsConnectUrl');
  return buildZomaLinkedInConnectUrl(userId, linkedInAdsWritesEnabled(), zomaMcpStateClaims('linkedin_ads'));
}

async function defaultGoogleAdsConnectUrl(userId: string): Promise<string> {
  // ENG-3135: state carries `zoma` so the callback finishes on Zoma's pages for this user, not the Emma portal.
  return (await import('../services/googleAdsConnectUrl')).buildGoogleAdsConnectUrl(userId, zomaMcpStateClaims('google_ads'));
}

function zomaPaymentMethodRequired(): boolean {
  // Card requirement paused (2026-11-10, eng lead). Set ZOMA_REQUIRE_PAYMENT_METHOD=true to re-enable.
  // ENG-3131: a card is now asked for at the first publish (zomaBilling.ts), so leave this unset: setting
  // it brings back the card wall at signup, which the paid-launch plan rules out.
  return process.env.ZOMA_REQUIRE_PAYMENT_METHOD === 'true';
}

/**
 * True when any Stripe customer for this user has a saved payment method, asked live every
 * time (ENG-2571): the user-row `has_payment_method` flag is never cleared when a card or
 * customer is removed, so it cannot make a user ready on its own. Always true while no card
 * is required (see zomaPaymentMethodRequired).
 */
async function hasPaymentMethod(user: any, userId: string, deps: ZomaOnboardingDeps): Promise<boolean> {
  if (!zomaPaymentMethodRequired()) return true;
  return (await deps.resolvePaymentMethod(user, userId)).hasPaymentMethod;
}

async function paymentSetupLink(
  user: any,
  userId: string,
  deps: ZomaOnboardingDeps,
  returnUrls?: { successUrl: string; cancelUrl: string },
): Promise<string> {
  // Deleted or unknown candidates are skipped (ENG-2571): a just-deleted customer can still
  // come back from the eventually consistent search, and the row id can be stale.
  const customerId = (await deps.findLiveCustomerId(user, userId)) ?? (await deps.createCustomerForUser(userId, user?.email));
  const done = `${deps.pagesUrl().replace(/\/+$/, '')}/api/zoma/done?mcp=1`;
  const session = await deps.createPaymentMethodSetupSession({
    stripeCustomerId: customerId,
    userId,
    successUrl: returnUrls?.successUrl ?? done,
    cancelUrl: returnUrls?.cancelUrl ?? `${done}&canceled=1`,
  });
  if (!session?.url) throw new Error('Stripe did not return a Checkout URL.');
  return session.url;
}

/**
 * ENG-2496: mint the setup-mode Checkout link for a device-flow setup, returning the browser to
 * Zoma's own pages instead of the portal settings page.
 */
export async function createZomaPaymentSetupLink(
  userId: string,
  returnUrls: { successUrl: string; cancelUrl: string },
  deps: ZomaOnboardingDeps = defaultDeps,
): Promise<string> {
  const user = await deps.getUser(userId);
  if (!user) throw new ZomaNotReadyError('No Zoma account was found for this login.');
  return paymentSetupLink(user, userId, deps, returnUrls);
}

/**
 * Full readiness with links. Links are only minted for the missing step(s), so a fully
 * set-up user never causes a Stripe customer or session to be created. `mintLinks: false`
 * (ENG-2496 device-flow polling) reads state only, so a 5-second poll never creates a
 * Stripe Checkout session per request.
 */
export async function getZomaReadiness(
  userId: string,
  deps: ZomaOnboardingDeps = defaultDeps,
  opts: { mintLinks?: boolean; databricks?: boolean; planState?: boolean } & ZomaBillingAudience = {},
): Promise<ZomaReadiness> {
  const databricks = opts.databricks === true;
  // A ChatGPT caller is never sent a Stripe link (zomaBilling.ts ZomaBillingAudience).
  const audience: ZomaBillingAudience = opts.directoryClient ? { directoryClient: opts.directoryClient } : {};
  const user = await deps.getUser(userId);
  if (!user) throw new ZomaNotReadyError('No Zoma account was found for this login.');
  const adsExperience = parseZomaAdsExperience(user.zomaAdsExperience);
  // ENG-3128: no setup links until the question is answered, and none for "just a friend".
  const mintLinks = opts.mintLinks !== false && adsExperience !== null && adsExperience !== 'not_interested';

  const payment: ZomaReadiness['payment'] = zomaPaymentMethodRequired() ? { ready: false } : { ready: false, required: false };
  try {
    payment.ready = await hasPaymentMethod(user, userId, deps);
    if (!payment.ready && mintLinks && !restrictsInChatSelling(audience)) payment.link = await paymentSetupLink(user, userId, deps);
  } catch (error) {
    // Fail closed: an unreadable payment state never enables writes.
    payment.ready = false;
    payment.error = 'Could not check the payment method right now. Try zoma_status again shortly.';
    console.error('[zoma] payment check failed:', error instanceof Error ? error.message : error);
  }

  const allAccounts = await deps.listAccounts(userId);
  const goneLogins = (provider: ZomaProvider, ready: boolean): ZomaGoneLogins => {
    const ids = ready ? ownAccountsToReconnect(provider, allAccounts, userId, deps.now()) : [];
    return ids.length > 0 ? { needs_reconnect_account_ids: ids } : {};
  };
  const accounts = usableAccounts(allAccounts, META_PROVIDER, deps.now());
  const meta: ZomaReadiness['meta'] = { ready: accounts.length > 0, accounts: accounts.map(summarize), ...goneLogins(META_PROVIDER, accounts.length > 0) };
  // ENG-3521: a teammate's shared account says nothing about whether this person's own Meta login would work.
  const metaAccounts = allAccounts.filter((a) => META_PROVIDER.isAdAccount(a) && isOwnAccount(a, userId));
  if (!meta.ready && metaAccounts.length > 0 && metaAccounts.every((a) => metaUnusableMessage(a, deps.now()))) {
    meta.reason = 'meta_ad_account_not_shared';
    meta.not_shared_account_ids = [...new Set(metaAccounts.map((a) => META_PROVIDER.accountIds(a)[0]).filter(Boolean))];
  }
  if (!meta.ready && !meta.reason && mintLinks) {
    try {
      meta.link = await deps.buildMetaConnectUrl(userId);
    } catch (error) {
      console.error('[zoma] meta connect link failed:', error instanceof Error ? error.message : error);
    }
  }

  // A connection without a recorded ads_management grant reads fine, but the write gate refuses every
  // change on it and tells the user to get a reconnect link from zoma_status, so offer that link here.
  // ENG-3246: an asset-tier refusal (ad account not shared with this person) is not fixed by reconnecting.
  const lackingAdsPermission = meta.accounts
    .filter((a, i) => a.ads_management !== 'granted' && (accounts[i]?.config as any)?.ads_scope_tier !== 'asset')
    .map((a) => a.account_id);
  if (meta.ready && lackingAdsPermission.length > 0) {
    meta.reason = 'meta_reconnect_for_changes';
    meta.reconnect_account_ids = lackingAdsPermission;
  }
  if (mintLinks && (meta.reason === 'meta_reconnect_for_changes' || meta.needs_reconnect_account_ids)) {
    try {
      meta.link = await deps.buildMetaConnectUrl(userId);
    } catch (error) {
      console.error('[zoma] meta reconnect link failed:', error instanceof Error ? error.message : error);
    }
  }

  const writes_enabled = payment.ready && meta.ready && meta.accounts.some((a) => a.ads_management === 'granted');
  let blocker = metaPageBlocker(accounts);
  if (blocker && mintLinks) {
    try {
      blocker = metaPageBlocker(accounts, await deps.buildMetaConnectUrl(userId));
    } catch (error) {
      console.error('[zoma] meta reconnect link failed:', error instanceof Error ? error.message : error);
    }
  }
  const readiness: ZomaReadiness = {
    email: user.email, payment, meta, writes_enabled, ads_experience: adsExperience, blocker, next_step: null,
    google_ads: { available: false, ready: false, accounts: [], writes_enabled: false, reason: 'google_ads_provider_disabled' },
  };


  // ENG-2823: Google Ads is provider #2. Connecting either platform is enough to use Zoma;
  // a missing one is offered with its own connect link but is not a required next step.
  if ((deps.googleEnabled ?? googleToolkitEnabled)()) {
    const google = usableAccounts(allAccounts, GOOGLE_ADS_PROVIDER, deps.now());
    const g: ZomaReadiness['google_ads'] = {
      available: true,
      ready: google.length > 0,
      accounts: google.map(summarizeGoogle),
      writes_enabled: payment.ready && google.length > 0,
      ...goneLogins(GOOGLE_ADS_PROVIDER, google.length > 0),
    };
    if ((!g.ready || g.needs_reconnect_account_ids) && mintLinks) {
      try {
        g.link = await (deps.buildGoogleAdsConnectUrl ?? defaultGoogleAdsConnectUrl)(userId);
      } catch (error) {
        console.error('[zoma] google ads connect link failed:', error instanceof Error ? error.message : error);
      }
    }
    readiness.google_ads = g;
  }
  // ENG-3142: X Ads is provider #3, offered only while ZOMA_X_ADS_ENABLED is on.
  if ((deps.xAdsEnabled ?? xAdsToolkitEnabled)()) {
    const xAccounts = usableAccounts(allAccounts, X_ADS_PROVIDER, deps.now());
    const x: NonNullable<ZomaReadiness['x_ads']> = {
      available: true,
      ready: xAccounts.length > 0,
      accounts: xAccounts.map((a) => ({ account_id: String((a.config as any)?.ad_account_id ?? a.account_id), name: a.account_name, currency: (a.config as any)?.currency })),
      writes_enabled: payment.ready && xAccounts.length > 0,
      ...goneLogins(X_ADS_PROVIDER, xAccounts.length > 0),
    };
    if ((!x.ready || x.needs_reconnect_account_ids) && mintLinks) {
      try {
        x.link = await (deps.buildXAdsConnectUrl ?? defaultXAdsConnectUrl)(userId);
      } catch (error) {
        console.error('[zoma] x ads connect link failed:', error instanceof Error ? error.message : error);
      }
    }
    readiness.x_ads = x;
  }
  // LinkedIn Ads is provider #4, offered only while ZOMA_LINKEDIN_ADS_ENABLED is "read" or "true", and not to a
  // caller from a directory still reviewing Zoma (zomaToolDefinitions.ts LINKEDIN_HIDDEN_DIRECTORY_CLIENTS).
  if ((deps.linkedInAdsEnabled ?? linkedInAdsToolkitEnabled)() && !linkedInAdsHiddenFrom(opts.directoryClient)) {
    const liAccounts = usableAccounts(allAccounts, LINKEDIN_ADS_PROVIDER, deps.now());
    const writesOn = (deps.linkedInWritesEnabled ?? linkedInAdsWritesEnabled)();
    // An existing usable connection that already holds what the mode needs IS the connection: it is reported as
    // ready and no connect link is minted for it. A link is offered only when nothing usable holds the read scopes,
    // or (full mode) when the connection lacks the write consent.
    const readReady = liAccounts.filter((a) => linkedInConnectionHolds(a, LINKEDIN_READ_SCOPES_NEEDED));
    const canChange = liAccounts.some((a) => linkedInConnectionHolds(a, [...LINKEDIN_READ_SCOPES_NEEDED, LINKEDIN_WRITE_SCOPE_NEEDED]));
    const li: NonNullable<ZomaReadiness['linkedin_ads']> = {
      available: true,
      ready: readReady.length > 0,
      accounts: liAccounts.map((a) => ({ account_id: a.account_id, name: a.account_name, currency: (a.config as any)?.currency })),
      writes_enabled: writesOn && payment.ready && canChange,
      ...(!writesOn ? { reason: 'linkedin_standard_tier_pending' as const } : readReady.length > 0 && !canChange ? { reason: 'linkedin_reconnect_for_changes' as const } : {}),
      ...goneLogins(LINKEDIN_ADS_PROVIDER, readReady.length > 0),
    };
    if (mintLinks && (!li.ready || li.reason === 'linkedin_reconnect_for_changes' || li.needs_reconnect_account_ids)) {
      try {
        li.link = await (deps.buildLinkedInAdsConnectUrl ?? defaultLinkedInAdsConnectUrl)(userId);
      } catch (error) {
        console.error('[zoma] linkedin ads connect link failed:', error instanceof Error ? error.message : error);
      }
    }
    readiness.linkedin_ads = li;
  }

  const failure = parseZomaConnectFailure(user.zomaLastConnectFailure);
  if (failure && (failure.platform === 'meta' || readiness[failure.platform]?.available)) {
    readiness.connect_failure = failure;
  }
  if (mintLinks && deps.getPlan) {
    const plan = await deps.getPlan(userId, audience);
    if (plan) readiness.plan = plan;
  } else if (opts.planState && deps.getPlan && adsExperience !== null && adsExperience !== 'not_interested') {
    // Same rule as the minting read above, so a wait never sees a plan step the plain status does not show.
    // zoma_status wait: plan state only (no Checkout session), to see a plan the user just started.
    const plan = await deps.getPlan(userId, { mintLink: false });
    if (plan) readiness.plan = plan;
  }
  readiness.next_step = nextStep(adsExperience, payment, meta, readiness.google_ads, readiness.x_ads, readiness.linkedin_ads, audience)
    ?? (blocker ? formatMetaPageBlocker(blocker) : null)
    ?? (meta.reason === 'meta_reconnect_for_changes' && adsExperience !== null && adsExperience !== 'not_interested'
      ? metaReconnectForChangesText(meta.link, meta.reconnect_account_ids, meta.accounts.length)
      : null);
  if (databricks) readiness.databricks = true;
  readiness.docs_url = zomaDocsUrl(deps);
  await emitActivation(userId, ActivationStage.OnboardingStarted);
  if (meta.ready || readiness.google_ads?.ready || readiness.x_ads?.ready || readiness.linkedin_ads?.ready) await emitActivation(userId, ActivationStage.AdAccountConnected);
  // Completion is first-write-wins, so require the full setup: the ads question answered and a
  // write-ready provider (Meta only counts once its Page blocker is clear).
  const answered = adsExperience !== null && adsExperience !== 'not_interested';
  if (answered && ((writes_enabled && !blocker) || readiness.google_ads?.writes_enabled || readiness.x_ads?.writes_enabled || readiness.linkedin_ads?.writes_enabled)) {
    await emitActivation(userId, ActivationStage.OnboardingCompleted);
  }
  return readiness;
}

/** What zoma_status says when a Meta connection can read but was not granted permission to change ads. */
export function metaReconnectForChangesText(link?: string, accountIds: string[] = [], totalAccounts = accountIds.length): string {
  // Name the accounts only when some others can already be changed, so the user knows which ones this is about.
  const which = accountIds.length && accountIds.length < totalAccounts ? ` on ${accountIds.map((id) => `act_${id}`).join(', ')}` : '';
  return [
    `Reading your Meta campaigns and reports works. Changing ads${which} needs one more permission from Meta.`,
    link
      ? `Reconnect Meta and allow Zoma to manage your ads → ${link}`
      : 'Call zoma_status again for a fresh Meta reconnect link (the link could not be created just now).',
    'Tell me when it is done and I will re-check.',
  ].join('\n');
}

/** ENG-3516: what the ads tools already say for an ad account that was never shared with this person. */
const metaNotSharedText = (meta: ZomaReadiness['meta']): string =>
  `${META_ADS_ASSET_ACCESS_MESSAGE} Affected account: ${(meta.not_shared_account_ids ?? []).map((id) => `act_${id}`).join(', ')}.`;

/** ENG-3519: the ads tools' own words for a login that is gone, plus the accounts and the link that fixes them. */
function goneLoginLines(provider: ZomaProvider, state: ZomaGoneLogins & { link?: string }): string[] {
  const ids = state.needs_reconnect_account_ids;
  if (!ids) return [];
  const affected = ids.map((id) => (provider.platform === 'meta' ? `act_${id}` : id)).join(', ');
  return [`      ${connectionGoneMessage(provider)} Affected account: ${affected}. Reconnect ${provider.label}${
    state.link ? ` → ${state.link}` : `. Call zoma_status again for a fresh ${provider.label} connect link (the link could not be created just now).`
  }`];
}

/** ENG-3134: Zoma's own guide (served by the API, no AgentWeb/Emma app). */
export const zomaDocsUrl = (deps: Pick<ZomaOnboardingDeps, 'pagesUrl'> = defaultDeps) =>
  `${deps.pagesUrl().replace(/\/+$/, '')}/api/meta-toolkit/skill.md`;

/** ENG-3134: the concrete first thing to ask once an ad account is connected. */
export const ZOMA_FIRST_PROMPT =
  'Show my Meta ad spend, impressions, clicks, CTR, CPC, conversions and ROAS by campaign for the last 7 days.';

/** ENG-3134: the "connected" answer — docs plus a concrete next prompt (zoma_ads_report is Meta-only). */
export function zomaAllSetText(docsUrl: string, metaConnected = true, otherLabel = 'Google Ads'): string {
  return [
    'All set. Your ad account is connected to Zoma.',
    `Docs: ${docsUrl}`,
    metaConnected
      ? `Try asking: "${ZOMA_FIRST_PROMPT}" (runs zoma_ads_report).`
      : `Try asking: "How did my ${otherLabel} campaigns do over the last 7 days?"`,
  ].join('\n');
}

/** ENG-3128 order: the ads question, then ad accounts (with setup guidance for new advertisers), then the card. */
function nextStep(
  adsExperience: ZomaAdsExperience | null,
  payment: ZomaReadiness['payment'],
  meta: ZomaReadiness['meta'],
  googleAds: ZomaReadiness['google_ads'],
  xAds?: ZomaReadiness['x_ads'],
  linkedInAds?: ZomaReadiness['linkedin_ads'],
  audience: ZomaBillingAudience = {},
): string | null {
  // A directory still reviewing Zoma is not told about LinkedIn (no answer option, no setup step).
  const linkedin = linkedInAdsToolkitEnabled() && !linkedInAdsHiddenFrom(audience.directoryClient);
  if (adsExperience === null) return adsExperienceQuestionText('zoma_status { "ads_experience": "<value>" }', linkedin);
  if (adsExperience === 'not_interested') return ZOMA_NOT_INTERESTED_MESSAGE;
  const google = googleAds.available ? googleAds : undefined;
  if (!meta.ready && !google?.ready && !xAds?.ready && !linkedInAds?.ready) {
    // ENG-3134: the answer leads straight to Meta connect; a new advertiser gets the setup guide
    // after the link (same link once they have an ad account), never instead of it.
    return [
      meta.reason === 'meta_ad_account_not_shared'
        ? metaNotSharedText(meta)
        : meta.link
        ? `Connect Meta (Facebook login) and pick your ad account → ${meta.link}`
        : 'Call zoma_status again for a fresh Meta connect link (the link could not be created just now).',
      // ENG-3135: never fall back to the bare ads.google.com — that is Google's campaign signup.
      ...(google
        ? [google.link
          ? `Or connect an existing Google Ads account → ${google.link} (connecting only reads your accounts: it creates no campaign and spends nothing)`
          : 'Or call zoma_status again for a fresh Google Ads connect link (the link could not be created just now).']
        : []),
      ...(xAds
        ? [xAds.link
          ? `Or connect an existing X (Twitter) Ads account → ${xAds.link} (connecting only reads your accounts: it creates no campaign and spends nothing)`
          : 'Or call zoma_status again for a fresh X Ads connect link (the link could not be created just now).']
        : []),
      ...(linkedInAds
        ? [linkedInAds.link
          ? `Or connect an existing LinkedIn Ads account → ${linkedInAds.link} (connecting only reads your accounts: it creates no campaign and spends nothing)`
          : 'Or call zoma_status again for a fresh LinkedIn Ads connect link (the link could not be created just now).']
        : []),
      'Tell me when it is connected and I will re-check.',
      // Both notes are about making a Meta connection, which this person already has when a reason is set.
      ...(meta.reason ? [] : adsExperience === 'new_to_ads' ? ['', newToAdsGuideText(linkedin)] : [ZOMA_META_LOGIN_NOTE]),
    ].join('\n');
  }
  if (!payment.ready) {
    if (payment.error) return payment.error;
    if (restrictsInChatSelling(audience)) {
      // No Stripe link for a ChatGPT caller (zomaBilling.ts ZomaBillingAudience).
      return `Changes to ads need a payment method on your Zoma account; reads work without one. Payment details are handled outside this chat (${ZOMA_PRICING_URL}).`;
    }
    return [
      `Add a payment method → ${payment.link}`,
      'Reads work without one; Zoma needs a payment method on file before it changes anything in an ad account. Nothing is charged by adding it.',
      'Tell me when it is done and I will re-check.',
    ].join('\n');
  }
  return null;
}

/** Honest about what LinkedIn lets Zoma do: reporting is confirmed for every ad account; changes need LinkedIn's approval per account. */
function linkedInAdsStatusNote(li: NonNullable<ZomaReadiness['linkedin_ads']>): string {
  if (li.reason === 'linkedin_standard_tier_pending') {
    return 'Reading and reporting work. Creating or editing needs LinkedIn Standard-tier approval and only works on accounts LinkedIn has enabled for the app.';
  }
  if (li.reason === 'linkedin_reconnect_for_changes') {
    return `Reading and reporting work. This connection was made without permission to change ads: reconnect LinkedIn Ads${li.link ? ` → ${li.link}` : ''}. Even then, changes only work on accounts LinkedIn has enabled for the app.`;
  }
  return 'Reading and reporting work. Creating or editing only works on ad accounts LinkedIn has enabled for the app; for any other it says so and changes nothing.';
}

export function formatZomaStatus(r: ZomaReadiness, audience: ZomaBillingAudience = {}): string {
  // ENG-3134: first contact is the welcome and one question — no checklist yet. A friend gets
  // exactly the thank-you, nothing else.
  if (r.ads_experience === null && r.next_step) return r.next_step;
  if (r.ads_experience === 'not_interested') return ZOMA_NOT_INTERESTED_MESSAGE;
  const box = (ok: boolean) => (ok ? '[x]' : '[ ]');
  const lines = [
    'Zoma setup:',
    `  [x] Zoma login${r.email ? ` (${r.email})` : ''}`,
    `  ${box(r.ads_experience !== null)} How familiar you are with ads${r.ads_experience ? ` (${r.ads_experience})` : ''}`,
    // ENG-3195: no card is asked for at setup, so there is nothing to claim as on file.
    ...(r.payment.required === false ? [] : [`  ${box(r.payment.ready)} Payment method on file`]),
    `  ${box(r.meta.ready)} Meta ad account connected${
      r.meta.accounts.length ? ` (${r.meta.accounts.map((a) => `${a.account_id}${a.currency ? `, ${a.currency}` : ''}`).join('; ')})` : ''
    }${!r.meta.ready && r.google_ads.available && r.google_ads.ready && r.meta.link ? ` → ${r.meta.link}` : ''}`,
    // With no other platform connected, next_step already says this.
    ...(r.meta.reason === 'meta_ad_account_not_shared' && (r.google_ads.ready || r.x_ads?.ready || r.linkedin_ads?.ready)
      ? [`      ${metaNotSharedText(r.meta)}`]
      : []),
    ...goneLoginLines(META_PROVIDER, r.meta),
    ...(r.meta.reason === 'meta_reconnect_for_changes'
      ? [`  [ ] Meta permission to change ads${
        r.meta.reconnect_account_ids?.length && r.meta.reconnect_account_ids.length < r.meta.accounts.length
          ? ` (${r.meta.reconnect_account_ids.join('; ')})`
          : ''
      }`]
      : []),
    ...(r.blocker ? ['  [ ] Facebook Page usable for ads'] : []),
    ...(r.google_ads.available
      ? [`  ${box(r.google_ads.ready)} Google Ads account connected${youtubeAdsToolkitEnabled() ? ' (Search and YouTube ads)' : ''}${
        r.google_ads.accounts.length
          ? ` (${r.google_ads.accounts.map((a) => `${a.customer_id}${a.currency ? `, ${a.currency}` : ''}`).join('; ')})`
          : r.google_ads.link ? ` → ${r.google_ads.link}` : ''
      }`, ...goneLoginLines(GOOGLE_ADS_PROVIDER, r.google_ads)]
      : []),
    ...(r.x_ads
      ? [`  ${box(r.x_ads.ready)} X Ads account connected${
        r.x_ads.accounts.length
          ? ` (${r.x_ads.accounts.map((a) => `${a.account_id}${a.currency ? `, ${a.currency}` : ''}`).join('; ')})`
          : r.x_ads.link ? ` → ${r.x_ads.link}` : ''
      }`, ...goneLoginLines(X_ADS_PROVIDER, r.x_ads)]
      : []),
    ...(r.linkedin_ads
      ? [
        `  ${box(r.linkedin_ads.ready)} LinkedIn Ads account connected${
          r.linkedin_ads.accounts.length
            ? ` (${r.linkedin_ads.accounts.map((a) => `${a.account_id}${a.currency ? `, ${a.currency}` : ''}`).join('; ')})`
            : r.linkedin_ads.link ? ` → ${r.linkedin_ads.link}` : ''
        }`,
        ...(r.linkedin_ads.ready ? [`      ${linkedInAdsStatusNote(r.linkedin_ads)}`] : []),
        ...goneLoginLines(LINKEDIN_ADS_PROVIDER, r.linkedin_ads),
      ]
      : []),
    ...(r.plan ? [formatZomaPlanLine(r.plan, getZomaBillingConfig(), audience)] : []),
    ...(r.databricks ? ['', ZOMA_DATABRICKS_STATUS_NOTE] : []),
    ...(r.connect_failure ? ['', zomaConnectFailureText(r.connect_failure)] : []),
    '',
    r.next_step ?? zomaAllSetText(
      r.docs_url ?? zomaDocsUrl(),
      r.meta.ready,
      r.google_ads.ready ? 'Google Ads' : r.x_ads?.ready ? 'X Ads' : r.linkedin_ads?.ready ? 'LinkedIn Ads' : 'Google Ads',
    ),
  ];
  return lines.join('\n');
}

/** Calendar month (UTC) containing `now`, as [start, end) ISO strings. */
export function currentUsageMonth(now: number): { start: string; end: string } {
  const d = new Date(now);
  return {
    start: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(),
    end: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString(),
  };
}

export function formatZomaUsage(
  u: McpUserUsage,
  billing?: ZomaBillingUsage,
  google: boolean = googleToolkitEnabled(),
  audience: ZomaBillingAudience = {},
): string {
  const lines = [
    `Zoma usage ${u.start.slice(0, 7)} (UTC month):`,
    `  Tool calls: ${u.toolCalls}`,
    `  Writes sent to ad platforms: ${u.writes.total} (confirmed ${u.writes.confirmed}, mismatch ${u.writes.mismatch}, unconfirmed ${u.writes.unconfirmed})`,
    // Google writes are listed (and labelled) only while ZOMA_GOOGLE_ENABLED is on.
    ...u.recentWrites.filter((w) => (google || w.platform !== 'google_ads') && (xAdsToolkitEnabled() || w.platform !== 'x_ads') && (linkedInAdsToolkitEnabled() || w.platform !== 'linkedin_ads')).map((w) => `  • ${w.ts.slice(0, 16).replace('T', ' ')}  ${w.platform === 'google_ads' ? '[Google Ads] ' : w.platform === 'x_ads' ? '[X Ads] ' : w.platform === 'linkedin_ads' ? '[LinkedIn Ads] ' : ''}${w.action ?? ''} ${w.entityType ?? ''}${w.objectId ? ` ${w.objectId}` : ''} → ${w.verification ?? 'unknown'}`),
    ...(billing ? formatZomaBillingUsage(billing, audience) : ['Billing is not enabled yet; usage is only recorded.']),
  ];
  return lines.join('\n');
}

/** ENG-3225 / Databricks stage 2: what zoma_status adds for a Databricks caller (the approval step for spend-raising changes). */
export const ZOMA_DATABRICKS_STATUS_NOTE =
  'From Databricks, Zoma works as it does everywhere: every change is previewed first. A change that can raise spend ' +
  '(turning ads on, budget, bid or schedule changes, boosting a post, experiments) also needs the user\'s approval: its ' +
  'preview returns an approval_url, and when the user clicks Approve there, Zoma makes the change itself. Then repeat ' +
  'the call with confirm=true and the preview_token to get the result.';

/**
 * zoma_status wait=true: the agent hands the user a setup link (Meta, Google, X, LinkedIn, payment) and then
 * waits inside this call, so it carries on by itself when the user finishes, instead of the user coming back
 * to say "done". An MCP server cannot start a model turn on its own; a tool call that is still open is the
 * one place the agent is listening. State is read without minting links (no Stripe session, no OAuth state)
 * every ZOMA_STATUS_WAIT_POLL_MS, for at most ZOMA_STATUS_WAIT_MS so the call stays under client tool
 * timeouts; the agent calls again while the user is still on the link.
 */
export const ZOMA_STATUS_WAIT_MS = 45_000;
export const ZOMA_STATUS_WAIT_POLL_MS = 3_000;

/** What the user can finish in a browser. A change in any of these ends the wait. */
function setupSignature(r: ZomaReadiness, planPart?: string): string {
  const parts: unknown[] = [
    r.ads_experience,
    r.payment.ready,
    r.meta.ready,
    r.meta.accounts.map((a) => `${a.account_id}:${a.ads_management}:${a.catalog_access ?? '-'}`).sort(),
    r.meta.reason ?? null,
    r.blocker ? JSON.stringify(r.blocker) : null,
    r.google_ads.ready,
    r.google_ads.accounts.map((a: any) => String(a.customer_id ?? a.account_id ?? '')).sort(),
    r.x_ads?.ready ?? null,
    r.x_ads?.accounts.map((a) => a.account_id).sort() ?? null,
    r.linkedin_ads?.ready ?? null,
    r.linkedin_ads?.reason ?? null,
    r.linkedin_ads?.accounts.map((a) => a.account_id).sort() ?? null,
    // Only a plan step still open counts (absent, or publish allowed, read the same with or without the plan).
    // A plan that could not be read is unknown, never a state of its own.
    planPart ?? (r.plan?.check_failed ? 'plan:?' : r.plan && !r.plan.publish_enabled ? `plan:${r.plan.status}` : 'plan:ok'),
  ];
  // Added only when a login is gone, so every other setup_state stays the same as before.
  const gone = [r.meta, r.google_ads, r.x_ads, r.linkedin_ads].map((p) => p?.needs_reconnect_account_ids?.slice().sort() ?? null);
  if (gone.some(Boolean)) parts.push(gone);
  return JSON.stringify(parts);
}

function failureTag(r: ZomaReadiness): string | undefined {
  const f = r.connect_failure;
  return f && setupStateToken(`${f.platform}:${f.at}`);
}

function setupStateFor(r: ZomaReadiness): string {
  const base = setupStateToken(setupSignature(r));
  const tag = failureTag(r);
  return tag ? `${base}.${tag}` : base;
}

/** Every plan part a setup signature can carry (Stripe subscription statuses, no plan, plan ok, unknown). */
const PLAN_PARTS = ['plan:?', 'plan:ok', 'plan:none', 'plan:incomplete', 'plan:incomplete_expired', 'plan:trialing', 'plan:active',
  'plan:past_due', 'plan:canceled', 'plan:unpaid', 'plan:paused'];

/**
 * Does the setup in `r` match the setup_state `token`? A token minted while the plan could not be read
 * ('plan:?') matches on everything else; a read whose plan failed is not evidence of a change either.
 */
function matchesSetupState(r: ZomaReadiness, token: string, tagChanged = false): boolean {
  const [base, tag] = token.split('.');
  return (tag !== failureTag(r)) === tagChanged && matchesSetupBase(r, base);
}

function matchesSetupBase(r: ZomaReadiness, token: string): boolean {
  if (setupStateToken(setupSignature(r)) === token) return true;
  // The token was minted while the plan could not be read: compare everything but the plan.
  if (setupStateToken(setupSignature(r, 'plan:?')) === token) return true;
  // This read could not see the plan: any plan state with the same everything-else is a match.
  return Boolean(r.plan?.check_failed) && PLAN_PARTS.some((part) => setupStateToken(setupSignature(r, part)) === token);
}

/** Short, stable token for a setup signature: returned as setup_state, passed back as wait's `since`. */
function setupStateToken(signature: string): string {
  return crypto.createHash('sha256').update(signature).digest('hex').slice(0, 12);
}

/**
 * `since` is the setup_state the agent last saw: a step finished between two calls (a client approval
 * prompt, a slow model) differs from it and returns at once, instead of becoming the new baseline.
 */
/** Steps the user finishes on Meta's side, which Zoma's own records do not show: read from the ad account. */
export const ZOMA_META_SIDE_STEPS = ['meta_custom_audience_terms', 'meta_payment_method'] as const;
export type ZomaMetaSideStep = (typeof ZOMA_META_SIDE_STEPS)[number];

async function readMetaSideStep(userId: string, deps: ZomaOnboardingDeps, step: ZomaMetaSideStep, accountId: string): Promise<string> {
  const read = deps.readMetaAccount ?? defaultDeps.readMetaAccount!;
  if (step === 'meta_custom_audience_terms') {
    const node = await read(userId, accountId, 'tos_accepted');
    return node?.tos_accepted?.custom_audience_tos ? 'accepted' : 'pending';
  }
  const node = await read(userId, accountId, 'funding_source');
  return node?.funding_source ? 'set' : 'none';
}

/** Read the plan (Stripe) on every PLAN_POLL_EVERY-th poll only: a Checkout takes longer than that, and Stripe's search is rate-limited. */
const PLAN_POLL_EVERY = 3;

type SetupWait =
  | { changed: boolean; seconds: number; baseline: string; startedAt: number; already?: true }
  | { skipped: 'meta_read_failed' };

async function waitForSetupChange(
  userId: string, deps: ZomaOnboardingDeps, databricks: boolean, since?: string,
  metaSide?: { step: ZomaMetaSideStep; accountId: string },
  audience: ZomaBillingAudience = {},
): Promise<SetupWait> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Read as the final zoma_status read does (same directory audience), so a section held back from this
  // caller (LinkedIn for a directory in review) is absent from both sides of the comparison.
  const ro = { ...(databricks ? { databricks: true } : {}), ...audience };
  const startedAt = deps.now();
  const first = await getZomaReadiness(userId, deps, { mintLinks: false, planState: true, ...ro });
  // Watch the plan only while a plan step is open and it could be read; otherwise it cannot change by itself.
  const watchPlan = Boolean(first.plan && !first.plan.publish_enabled && !first.plan.check_failed);
  // The Meta-side step is watched only if its first read works; a failed read must not look like a change later.
  let metaBefore: string | null = null;
  if (metaSide) metaBefore = await readMetaSideStep(userId, deps, metaSide.step, metaSide.accountId).catch(() => null);
  const watchMeta = metaSide !== undefined && metaBefore !== null;
  // Nothing else to compare against: say so now instead of a silent 45s wait on an account Meta would not read.
  if (metaSide && !watchMeta && since === undefined) return { skipped: 'meta_read_failed' };
  const baseline = since ?? setupStateFor(first);
  // The Meta-side step already shows as done on the ad account: nothing to wait for.
  if (watchMeta && (metaBefore === 'accepted' || metaBefore === 'set')) return { changed: true, seconds: 0, baseline, startedAt, already: true };
  if (since !== undefined && !matchesSetupState(first, since)) return { changed: true, seconds: 0, baseline, startedAt };
  let lastPlan = watchPlan ? first.plan : undefined;
  const signatureOf = (r: ZomaReadiness) => setupStateFor({ ...r, plan: lastPlan });
  const before = `${signatureOf(first)}|${watchMeta ? metaBefore : ''}`;
  const start = deps.now();
  const polls = Math.floor(ZOMA_STATUS_WAIT_MS / ZOMA_STATUS_WAIT_POLL_MS);
  for (let i = 1; i <= polls && deps.now() - start < ZOMA_STATUS_WAIT_MS; i++) {
    await sleep(ZOMA_STATUS_WAIT_POLL_MS);
    let now: string;
    try {
      const readPlan = watchPlan && i % PLAN_POLL_EVERY === 0;
      const r = await getZomaReadiness(userId, deps, { mintLinks: false, planState: readPlan, ...ro });
      // A plan read that failed keeps the last known plan: a Stripe error is not a change.
      if (readPlan && r.plan && !r.plan.check_failed) lastPlan = r.plan;
      now = `${signatureOf(r)}|${watchMeta ? await readMetaSideStep(userId, deps, metaSide!.step, metaSide!.accountId) : ''}`;
    } catch {
      continue; // a transient read failure is not a change; the final zoma_status read reports any real error
    }
    if (now !== before) return { changed: true, seconds: Math.round((i * ZOMA_STATUS_WAIT_POLL_MS) / 1000), baseline, startedAt };
  }
  return { changed: false, seconds: Math.round((polls * ZOMA_STATUS_WAIT_POLL_MS) / 1000), baseline, startedAt };
}

/** True when this status hands the user a setup link to open in a browser. */
function hasSetupLink(r: ZomaReadiness): boolean {
  return Boolean(r.payment.link || r.meta.link || r.blocker?.link || r.google_ads.link || r.x_ads?.link || r.linkedin_ads?.link);
}

/** The instruction appended to a status that hands out a link; `since` is this status's setup_state. */
export function zomaWaitHint(setupState: string): string {
  return `After giving the user the link, call zoma_status with wait=true and since=${setupState}: it returns as soon as they finish in the browser (or after about 45 seconds with no change; then call it again the same way while they are still on the link).`;
}

function withWaitHint(summary: string, r: ZomaReadiness, setupState: string): string {
  return hasSetupLink(r) ? `${summary}\n\n${zomaWaitHint(setupState)}` : summary;
}

/** Tool entry point for the toolkit gateway. Returns the text plus the structured state. */
export async function runZomaTool(
  name: ZomaToolName,
  args: unknown,
  context: { userId: string; databricks?: boolean } & ZomaBillingAudience,
  deps: ZomaOnboardingDeps = defaultDeps,
) {
  const audience: ZomaBillingAudience = context.directoryClient ? { directoryClient: context.directoryClient } : {};
  if (name === 'zoma_status') {
    // Lenient on purpose: models send optional fields as null or "true". Only true / "true" waits; anything
    // else is a plain status call, never an error. A since that is not a setup_state is ignored.
    const rawWait = (args as { wait?: unknown } | null | undefined)?.wait;
    const wantsWait = rawWait === true || rawWait === 'true';
    const rawStep = (args as { waiting_for?: unknown } | null | undefined)?.waiting_for;
    const accountArg = (args as { account_id?: unknown } | null | undefined)?.account_id;
    // A number above 2^53 was already rounded when the request was parsed: its digits name another account.
    const rawAccount = typeof accountArg === 'string' ? accountArg.trim().replace(/^act_/, '')
      : typeof accountArg === 'number' && Number.isSafeInteger(accountArg) && accountArg > 0 ? String(accountArg) : '';
    const metaSide = (ZOMA_META_SIDE_STEPS as readonly unknown[]).includes(rawStep) && /^\d+$/.test(rawAccount)
      ? { step: rawStep as ZomaMetaSideStep, accountId: rawAccount }
      : undefined;
    const rawSince = (args as { since?: unknown } | null | undefined)?.since;
    const since = typeof rawSince === 'string' && /^[0-9a-f]{12}(?:\.[0-9a-f]{12})?$/.test(rawSince) ? rawSince : undefined;
    // ENG-3128: an agent that asked "How familiar are you with ads?" in chat records the answer here.
    const raw = (args as { ads_experience?: unknown } | null | undefined)?.ads_experience;
    let newAnswer = false;
    if (raw !== undefined) {
      const answer = parseZomaAdsExperience(raw);
      if (!answer) throw new ZomaNotReadyError(`ads_experience must be one of: ${ZOMA_ADS_EXPERIENCE_VALUES.join(', ')}.`);
      // An agent may carry the answer it already recorded along on a wait call: that is not a new answer.
      newAnswer = parseZomaAdsExperience((await deps.getUser(context.userId))?.zomaAdsExperience) !== answer;
      if (newAnswer) await (deps.saveAdsExperience ?? defaultDeps.saveAdsExperience!)(context.userId, answer);
    }
    // A new answer is what produces the first setup link, which the user has not seen yet: nothing to wait for.
    // Without since there is no state to compare against: a step the user finished before this call would become
    // the starting point and be missed, so answer with the current status at once and ask for since next time.
    // A Meta-side wait (waiting_for) needs no since: it returns at once when that step is already done.
    const waitResult = wantsWait && !newAnswer && (since !== undefined || metaSide !== undefined)
      ? await waitForSetupChange(context.userId, deps, context.databricks === true, since, metaSide, audience)
      : undefined;
    const metaReadFailed = waitResult !== undefined && 'skipped' in waitResult;
    const waiting = waitResult && !('skipped' in waitResult) ? waitResult : undefined;
    const skippedWait = wantsWait && newAnswer;
    const needsSince = wantsWait && !newAnswer && since === undefined && metaSide === undefined;
    const readiness = await getZomaReadiness(context.userId, deps, { ...(context.databricks ? { databricks: true } : {}), ...audience });
    const setupState = setupStateFor(readiness);
    // A change between the last poll and this final read still counts.
    const waited = waiting ? { changed: waiting.changed || !matchesSetupState(readiness, waiting.baseline), seconds: waiting.seconds } : undefined;
    // ENG-3134: a friend's whole answer is the thank-you — no checklist, links or setup state.
    if (readiness.ads_experience === 'not_interested') {
      return { summary: ZOMA_NOT_INTERESTED_MESSAGE, ads_experience: readiness.ads_experience, next_step: null, ...(waited ? { waited } : {}) };
    }
    const summary = formatZomaStatus(readiness, audience);
    if (!waited) {
      const note = skippedWait
        ? 'Answer recorded, so no wait this time: give the user the link below first.\n\n'
        : metaReadFailed
          ? (readiness.meta.accounts.some((a) => a.account_id === metaSide!.accountId)
            ? `Meta did not answer a read of ad account act_${metaSide!.accountId} (it is connected), so there is nothing to wait on. Retry the action; if Meta refuses again, give the user the step from that refusal. Current setup state: ${setupState}.\n\n`
            : `Could not read ad account act_${metaSide!.accountId} from Meta, and it is not one of the connected ad accounts below, so there is nothing to wait on. Retry the action with a connected account_id; if Meta refuses again, give the user the step from that refusal. Current setup state: ${setupState}.\n\n`)
          : needsSince
          ? `Current setup state below (setup_state ${setupState}). To wait for the user, call zoma_status with wait=true and since=${setupState}.\n\n`
          : '';
      // A wait that could not start is an idle wait (waited.changed false): the gateway does not meter it.
      return { summary: `${note}${withWaitHint(summary, readiness, setupState)}`, ...readiness, setup_state: setupState, ...(metaReadFailed ? { waited: { changed: false, seconds: 0 } } : {}) };
    }
    // The change is a failure page the user is looking at: shown during this wait, or the only difference from since.
    const failure = readiness.connect_failure;
    const failedConnect = waited.changed && waiting !== undefined && !waiting.already && failure !== undefined
      && (Date.parse(failure.at) >= waiting.startedAt || matchesSetupState(readiness, waiting.baseline, true));
    const lead = waiting?.already
      ? (metaSide!.step === 'meta_payment_method'
        ? `Meta already shows a payment method on ad account act_${metaSide!.accountId}. Retry the action now; if Meta refuses again with the payment-method error, tell the user the card on that ad account is not working (expired or declined) and needs fixing in Meta's billing. Current setup:`
        : `Meta already shows the Custom Audience terms as accepted on ad account act_${metaSide!.accountId}. Retry the action now; if Meta refuses again with a terms error, give the user the terms link from that refusal (it may be different terms). Current setup:`)
      : failedConnect
      ? 'The user\'s browser connect did not finish (what the page told them is below). Tell them what went wrong and how to fix it. If they want to try again and the setup below shows a link for that platform, give them that link; if it shows the platform as connected, that connection still works and nothing else is needed.'
      : waited.changed
      ? 'The user just finished a setup step. Here is where setup stands now:'
      : `No change yet: the user has not finished the step (waited ${waited.seconds}s). If they are still on the link, call zoma_status with wait=true and since=${setupState} again; stop after about 10 minutes in total and tell them to say "Check my Zoma setup" when done.${
        metaSide?.step === 'meta_custom_audience_terms' ? ' If Meta told them they lack permission, only someone with full control of that ad account can accept the terms: tell them that and stop waiting.' : ''}`;
    return { summary: `${lead}\n\n${waited.changed ? withWaitHint(summary, readiness, setupState) : summary}`, ...readiness, setup_state: setupState, waited };
  }
  if (name === 'zoma_support_ticket') {
    const text = args && typeof args === 'object' && 'description' in args ? args.description : null;
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 2000 ||
        /\bbearer\s+[\w.+/~=-]{12,}|(?:access_token|password|api[_-]?key|cookie)\s*[:=]\s*\S+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{10,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(text)) {
      throw new ZomaNotReadyError('Provide a description of 1–2000 characters without credentials.');
    }
    const user = await deps.getUser(context.userId);
    if (!user?.email) throw new ZomaNotReadyError('A signed-in Zoma account with email is required.');
    const { fileProductFeedback } = await import('../services/productFeedbackFiling');
    const result = await fileProductFeedback({
      user: { userId: context.userId, email: user.email },
      reportType: 'bug', titlePrefix: 'Zoma MCP', tag: 'Bug', description: text.trim(),
    }).catch(() => null);
    if (!result?.issueId) throw new ZomaNotReadyError('Ticket submission could not be confirmed. Do not retry automatically.');
    return { summary: `Zoma support ticket: ${result.issueId}`, ticket_id: result.issueId };
  }
  if (name === 'zoma_usage') {
    const usage = await deps.getUsage(context.userId, currentUsageMonth(deps.now()));
    const billing = deps.getBillingUsage ? await deps.getBillingUsage(context.userId) : undefined;
    return {
      summary: formatZomaUsage(usage, billing, googleToolkitEnabled(), audience),
      ...usage,
      ...(billing ? { billing: zomaBillingUsageFor(billing, audience) } : {}),
    };
  }
  throw new ZomaNotReadyError(`Unknown Zoma tool ${name}.`);
}

/**
 * Write gate (P3): payment method on file + a usable Meta connection. Throws a
 * ZomaNotReadyError naming the missing step; never mints links (zoma_status does that).
 */
export async function assertZomaWriteReady(
  userId: string,
  deps: ZomaOnboardingDeps = defaultDeps,
  platform: ZomaPlatform = 'meta',
): Promise<void> {
  const user = await deps.getUser(userId);
  if (!user) throw new ZomaNotReadyError('No Zoma account was found for this login.');
  let paid = false;
  try {
    paid = await hasPaymentMethod(user, userId, deps);
  } catch (error) {
    console.error('[zoma] payment check failed:', error instanceof Error ? error.message : error);
    throw new ZomaNotReadyError('Could not verify a payment method right now, so no change was made. Try again shortly.');
  }
  if (!paid) {
    throw new ZomaNotReadyError('No payment method on file, so no change was made. Reads still work. Run zoma_status for the link to add one.');
  }
  const provider = ZOMA_PROVIDERS[platform];
  if (usableAccounts(await deps.listAccounts(userId), provider, deps.now()).length === 0) {
    throw new ZomaNotReadyError(`No usable ${provider.accountNoun} is connected, so no change was made. Run zoma_status for the connect link.`);
  }
}
