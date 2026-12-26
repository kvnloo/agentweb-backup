/**
 * ENG-2823 — Zoma ad-platform providers. The Zoma layer (ENG-2282/2283/2303) was written for
 * Meta only; this is the pluggable seam it now runs on. Meta is provider #1 with exactly the
 * rules and messages it had; Google Ads is provider #2.
 *
 * A provider says which connected accounts belong to it, when a connection is usable, how an
 * account id is normalized, and how its errors read. The shared machinery — account
 * resolution (own + org-shared), the preview → confirm guard (zomaWriteGuard.ts), per-call
 * metering (platform recorded on every event) and setup status (zomaOnboarding.ts) — is
 * provider-neutral.
 *
 * Pure apart from the connected-account shape: no db, no network.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import { isMetaAdAccount } from '../services/metaTokenRefresh';
import { META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';

export type ZomaPlatform = 'meta' | 'google_ads' | 'x_ads' | 'linkedin_ads';

export interface ZomaProvider {
  platform: ZomaPlatform;
  /** "Meta", "Google Ads", "X Ads": used in status lines. */
  label: string;
  /** "Meta ad account": singular noun used in refusals. */
  accountNoun: string;
  /** Tool argument that names the account ("account_id" | "customer_id"). */
  accountArg: string;
  isAdAccount(account: ConnectedAccount): boolean;
  isUsable(account: ConnectedAccount, now: number): boolean;
  /** ENG-3246: provider-specific refusal for an unusable connection, when the generic "revoked or expired" text would be wrong. */
  unusableMessage?(account: ConnectedAccount, now: number): string | undefined;
  normalizeId(raw: unknown): string;
  /** Normalized ids this connection answers to. */
  accountIds(account: ConnectedAccount): string[];
}

/** The token's end date passed, or Meta said the login is gone before that (metaLogin.ts). Only a reconnect fixes either. */
const metaLoginIsGone = (config: any, now: number): boolean =>
  Boolean(config?.needs_reconnect) || (typeof config?.token_expires_at === 'number' && config.token_expires_at < now);

/** ENG-2303: a Meta connection is unusable once its ads scope was revoked or its login is gone. */
export function metaConnectionIsUsable(account: ConnectedAccount, now: number): boolean {
  const config: any = account.config;
  return !config?.ads_scope_revoked_at && !metaLoginIsGone(config, now);
}

/**
 * ENG-3246: an asset-tier refusal (app grant present, ad account never shared
 * with this person) is not fixed by reconnecting; say who can fix it instead.
 * ENG-3521: an expired login does need a reconnect, whatever else is wrong with it.
 */
export function metaUnusableMessage(account: ConnectedAccount, now: number): string | undefined {
  const config: any = account.config;
  if (metaLoginIsGone(config, now)) return undefined;
  if (config?.ads_scope_revoked_at && config?.ads_scope_tier === 'asset') return META_ADS_ASSET_ACCESS_MESSAGE;
  return undefined;
}

const normalizeMetaId = (id: unknown) => String(id ?? '').trim().replace(/^act_/, '');

export const META_PROVIDER: ZomaProvider = {
  platform: 'meta',
  label: 'Meta',
  accountNoun: 'Meta ad account',
  accountArg: 'account_id',
  isAdAccount: isMetaAdAccount,
  isUsable: metaConnectionIsUsable,
  unusableMessage: metaUnusableMessage,
  normalizeId: normalizeMetaId,
  // Ordered: ad_account_id is the canonical id when an account is auto-selected.
  accountIds: (a) => [normalizeMetaId((a.config as any)?.ad_account_id), normalizeMetaId(a.account_id)].filter(Boolean),
};

const normalizeGoogleId = (id: unknown) => String(id ?? '').trim().replace(/-/g, '');

/**
 * A Google Ads connection (routes/googleAdsAuth.ts /connect) carries customer_id +
 * login_customer_id. googleAdsService refreshes an expired access token with the refresh
 * token, so expiry alone does not make it unusable; no refresh token and an expired
 * access token does. So does needs_reconnect: Google refused the refresh token (googleAdsLogin.ts).
 */
export function googleAdsConnectionIsUsable(account: ConnectedAccount, now: number): boolean {
  const cfg: any = account.config;
  if (!cfg?.customer_id || cfg.needs_reconnect) return false;
  if (cfg.refresh_token) return true;
  if (!cfg.access_token) return false;
  return !(typeof cfg.token_expires_at === 'number' && cfg.token_expires_at < now);
}

export const GOOGLE_ADS_PROVIDER: ZomaProvider = {
  platform: 'google_ads',
  label: 'Google Ads',
  accountNoun: 'Google Ads account',
  accountArg: 'customer_id',
  isAdAccount: (a) => a.platform === 'google_ads',
  isUsable: googleAdsConnectionIsUsable,
  normalizeId: normalizeGoogleId,
  accountIds: (a) => [normalizeGoogleId((a.config as any)?.customer_id)].filter(Boolean),
};

const normalizeXAdsId = (id: unknown) => String(id ?? '').trim().toLowerCase();

/**
 * ENG-3142: an X Ads connection (routes/xAdsAuth.ts) holds an OAuth 1.0a access token + secret,
 * which do not expire; it is unusable once either is missing or an Ads API call saw a 401.
 */
export function xAdsConnectionIsUsable(account: ConnectedAccount, _now: number): boolean {
  const cfg: any = account.config;
  return Boolean(cfg?.ad_account_id && cfg?.access_token && cfg?.access_token_secret && !cfg?.needs_reconnect);
}

export const X_ADS_PROVIDER: ZomaProvider = {
  platform: 'x_ads',
  label: 'X Ads',
  accountNoun: 'X Ads account',
  accountArg: 'account_id',
  isAdAccount: (a) => a.platform === 'x_ads',
  isUsable: xAdsConnectionIsUsable,
  normalizeId: normalizeXAdsId,
  accountIds: (a) => [normalizeXAdsId((a.config as any)?.ad_account_id)].filter(Boolean),
};

/** LinkedIn ad account ids are numeric; a stored or requested `urn:li:sponsoredAccount:` prefix is not part of the id. */
const normalizeLinkedInAdsId = (id: unknown) => String(id ?? '').trim().replace(/^urn:li:sponsoredAccount:/i, '');

/**
 * A LinkedIn Ads connection (routes/linkedInAdsAuth.ts /connect, shared with Zoma's connect page)
 * is an ad-account row with an access token. An expired access token is refreshed with the refresh
 * token before every call (services/linkedInAdsCredentials.ts), so expiry alone does not make it
 * unusable; no refresh token and an expired access token does. So does needs_reconnect: LinkedIn
 * refused the saved login (linkedInAdsToolkitGateway.ts).
 */
export function linkedInAdsConnectionIsUsable(account: ConnectedAccount, now: number): boolean {
  const cfg: any = account.config;
  if (!cfg?.access_token || cfg.needs_reconnect) return false;
  if (cfg.refresh_token) return true;
  return !(typeof cfg.token_expires_at === 'number' && cfg.token_expires_at < now);
}

/** What a LinkedIn connection must hold for Zoma's reads (accounts, campaigns, creatives, targeting, adAnalytics). */
export const LINKEDIN_READ_SCOPES_NEEDED: readonly string[] = ['r_ads', 'r_ads_reporting'];
/** What changing anything needs on top of that. */
export const LINKEDIN_WRITE_SCOPE_NEEDED = 'rw_ads';

/** True when the stored connection holds every scope in `needed`; a connection that never recorded its scopes is not judged. */
export function linkedInConnectionHolds(account: ConnectedAccount, needed: readonly string[]): boolean {
  const scopes = (account.config as any)?.scopes;
  return !Array.isArray(scopes) || needed.every((scope) => scopes.includes(scope));
}

export const LINKEDIN_ADS_PROVIDER: ZomaProvider = {
  platform: 'linkedin_ads',
  label: 'LinkedIn Ads',
  accountNoun: 'LinkedIn Ads account',
  accountArg: 'account_id',
  isAdAccount: (a) => a.platform === 'linkedin_ads' && (a.config as any)?.account_type === 'ad_account',
  isUsable: linkedInAdsConnectionIsUsable,
  normalizeId: normalizeLinkedInAdsId,
  accountIds: (a) => [normalizeLinkedInAdsId(a.account_id)].filter(Boolean),
};

export const ZOMA_PROVIDERS: Record<ZomaPlatform, ZomaProvider> = {
  meta: META_PROVIDER,
  google_ads: GOOGLE_ADS_PROVIDER,
  x_ads: X_ADS_PROVIDER,
  linkedin_ads: LINKEDIN_ADS_PROVIDER,
};

export { googleToolkitEnabled, xAdsToolkitEnabled, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled } from './zomaToolDefinitions';

export type ConnectionRecovery = {
  error: 'not_connected' | 'platform_not_connected' | 'authorization_expired';
  platform: ZomaPlatform;
};

export type AccountResolution =
  | { ok: true; accountId: string; account: ConnectedAccount }
  | { ok: false; kind: 'forbidden' | 'ambiguous'; message: string; connectionRecovery?: ConnectionRecovery };

/** What a tool says when the login behind a connected account is gone; "Reconnect <platform>" follows it. */
export const connectionGoneMessage = ({ label, accountNoun }: ZomaProvider): string =>
  `The ${label} connection for this ${accountNoun.replace(`${label} `, '')} was revoked or expired.`;

/** False only for an account a teammate shared with the org: only its owner can reconnect it or get it shared in Meta. */
export const isOwnAccount = (account: ConnectedAccount, userId: string): boolean =>
  [undefined, null, '', userId].includes((account as { userId?: string | null }).userId);

/**
 * ENG-3519: ids of the caller's own connected accounts whose login is gone and that a reconnect fixes: the ones
 * resolveProviderAccount answers with authorization_expired. A teammate's shared account is left out, because
 * only its owner can reconnect it.
 */
export function ownAccountsToReconnect(provider: ZomaProvider, accounts: ConnectedAccount[], userId: string, now: number): string[] {
  const gone = accounts.filter((a) =>
    provider.isAdAccount(a) && !provider.isUsable(a, now) && !provider.unusableMessage?.(a, now) && isOwnAccount(a, userId));
  return [...new Set(gone.map((a) => provider.accountIds(a)[0]).filter(Boolean))];
}

/**
 * Resolve the account a call runs against, from the caller's own + org-shared connections.
 * A requested account must be one the caller can see and its connection must be usable;
 * without a request, exactly one usable connection must exist.
 * ENG-3524: when none is usable, `userId` keeps teammates' accounts out of the reason given, as in zoma_status.
 */
export function resolveProviderAccount(
  provider: ZomaProvider,
  accounts: ConnectedAccount[],
  requestedAccountId: unknown,
  now: number,
  userId: string,
): AccountResolution {
  const visible = accounts.filter(provider.isAdAccount);
  const requested = provider.normalizeId(requestedAccountId);
  const label = provider.label;
  const recovery = (error: ConnectionRecovery['error']) => ({ connectionRecovery: { error, platform: provider.platform } });

  if (requested) {
    const match = visible.find((a) => provider.accountIds(a).includes(requested));
    if (!match) return { ok: false, kind: 'forbidden', message: `That ${provider.accountNoun} is not connected to this account.` };
    if (!provider.isUsable(match, now)) {
      const specific = provider.unusableMessage?.(match, now);
      if (specific) return { ok: false, kind: 'forbidden', message: specific };
      return { ok: false, kind: 'forbidden', ...recovery('authorization_expired'), message: `${connectionGoneMessage(provider)} Reconnect ${label}.` };
    }
    return { ok: true, accountId: requested, account: match };
  }

  const usable = visible.filter((a) => provider.isUsable(a, now));
  if (usable.length === 0) {
    const own = visible.filter((a) => isOwnAccount(a, userId));
    // ENG-3513: when no connection can be fixed by reconnecting, say what does fix them. Any other one is fixed by a reconnect.
    const specific = own.length > 0 && own.every((a) => provider.unusableMessage?.(a, now)) ? provider.unusableMessage?.(own[0], now) : undefined;
    if (specific) return { ok: false, kind: 'forbidden', message: specific };
    const otherPlatform = Object.values(ZOMA_PROVIDERS).some((other) =>
      other !== provider && accounts.some((a) => other.isAdAccount(a) && other.isUsable(a, now)));
    const connectionRecovery = own.length === 0
      ? recovery(otherPlatform ? 'platform_not_connected' : 'not_connected')
      : recovery('authorization_expired');
    return { ok: false, kind: 'forbidden', ...connectionRecovery, message: `No usable ${provider.accountNoun} is connected. Connect or reconnect ${label}.` };
  }
  if (usable.length > 1) {
    return { ok: false, kind: 'ambiguous', message: `Multiple ${provider.accountNoun}s are connected; pass ${provider.accountArg}.` };
  }
  return { ok: true, accountId: provider.accountIds(usable[0])[0], account: usable[0] };
}
