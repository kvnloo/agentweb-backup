/**
 * ENG-3326 (child of ENG-2879): Zoma fresh-account ad-platform connection preflight.
 *
 * Pure: given the connected-account rows for a user, decide whether a platform
 * (Meta, Google, X) is ready for ad creation. Every failure is a structured,
 * non-throwing result with a machine-readable reason code and a remediation hint.
 * Malformed input fails closed; it never throws and never reports silent success.
 */

export type AdPlatform = 'meta' | 'google' | 'x';

export type ConnectionPreflightReason =
  | 'missing_connection'
  | 'token_expired'
  | 'token_revoked'
  | 'missing_ads_scope'
  | 'no_ad_account'
  | 'invalid_input';

export interface ConnectionAccountRow {
  platform?: string;
  account_id?: string | null;
  config?: Record<string, unknown> | null;
}

export type ConnectionPreflightResult =
  | { ok: true; platform: AdPlatform; adAccountId: string }
  | {
      ok: false;
      platform: AdPlatform;
      reason: ConnectionPreflightReason;
      missingScopes?: string[];
      remediation: string;
    };

/** Required ads scopes per platform (any one listed scope group must be fully granted). */
export const REQUIRED_ADS_SCOPES: Record<AdPlatform, string[]> = {
  meta: ['ads_management'],
  google: ['https://www.googleapis.com/auth/adwords'],
  x: ['ads:write'],
};

const PLATFORM_LABEL: Record<AdPlatform, string> = { meta: 'Meta', google: 'Google Ads', x: 'X Ads' };

const AD_ACCOUNT_KEYS = ['ad_account_id', 'customer_id', 'ads_account_id'];

function remediationFor(platform: AdPlatform, reason: ConnectionPreflightReason, missing?: string[]): string {
  const label = PLATFORM_LABEL[platform];
  switch (reason) {
    case 'missing_connection':
      return `Connect your ${label} account, then retry.`;
    case 'token_expired':
      return `Your ${label} connection has expired. Reconnect ${label} to refresh access, then retry.`;
    case 'token_revoked':
      return `Access to ${label} was revoked. Reconnect ${label} and approve the requested permissions.`;
    case 'missing_ads_scope':
      return `Reconnect ${label} and grant the ads permissions (${(missing ?? []).join(', ')}).`;
    case 'no_ad_account':
      return `Your ${label} login is connected but no ad account is linked. Select or create an ad account, then retry.`;
    default:
      return `Could not verify your ${label} connection. Reconnect ${label}, then retry.`;
  }
}

function fail(platform: AdPlatform, reason: ConnectionPreflightReason, missingScopes?: string[]): ConnectionPreflightResult {
  return {
    ok: false,
    platform,
    reason,
    ...(missingScopes ? { missingScopes } : {}),
    remediation: remediationFor(platform, reason, missingScopes),
  };
}

function toMillis(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function scopesOf(config: Record<string, unknown>): string[] {
  const raw = config.granted_scopes ?? config.scopes ?? config.scope;
  if (Array.isArray(raw)) return raw.filter((s): s is string => typeof s === 'string');
  if (typeof raw === 'string') return raw.split(/[\s,]+/).filter(Boolean);
  return [];
}

function adAccountOf(row: ConnectionAccountRow, config: Record<string, unknown>): string | null {
  for (const key of AD_ACCOUNT_KEYS) {
    const v = config[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  if (config.account_type === 'ad_account' && typeof row.account_id === 'string' && row.account_id.trim()) {
    return row.account_id.trim();
  }
  return null;
}

/** Evaluate one platform. Never throws. */
export function preflightAdPlatformConnection(
  platform: AdPlatform,
  accounts: unknown,
  now: number = Date.now(),
): ConnectionPreflightResult {
  try {
    if (!Array.isArray(accounts)) return fail(platform, 'invalid_input');
    const rows = accounts.filter(
      (r): r is ConnectionAccountRow => !!r && typeof r === 'object' && (r as ConnectionAccountRow).platform === platform,
    );
    if (rows.length === 0) return fail(platform, 'missing_connection');

    // Prefer a row that is fully valid; otherwise report the most actionable failure.
    const order: ConnectionPreflightReason[] = ['no_ad_account', 'missing_ads_scope', 'token_expired', 'token_revoked', 'invalid_input'];
    let worst: ConnectionPreflightResult | null = null;
    for (const row of rows) {
      const r = evaluateRow(platform, row, now);
      if (r.ok) return r;
      if (!worst || (!worst.ok && order.indexOf(r.reason) < order.indexOf(worst.reason))) worst = r;
    }
    return worst ?? fail(platform, 'invalid_input');
  } catch {
    return fail(platform, 'invalid_input');
  }
}

function evaluateRow(platform: AdPlatform, row: ConnectionAccountRow, now: number): ConnectionPreflightResult {
  const config = row.config;
  if (!config || typeof config !== 'object') return fail(platform, 'invalid_input');

  const status = typeof config.status === 'string' ? config.status.toLowerCase() : '';
  if (config.revoked === true || status === 'revoked') return fail(platform, 'token_revoked');

  const token = config.access_token ?? config.refresh_token;
  if (typeof token !== 'string' || !token.trim()) return fail(platform, 'token_revoked');

  const expiresAt = toMillis(config.token_expires_at ?? config.expires_at);
  const hasRefresh = typeof config.refresh_token === 'string' && config.refresh_token.trim() !== '';
  if (status === 'expired' || (expiresAt !== null && expiresAt <= now && !hasRefresh)) {
    return fail(platform, 'token_expired');
  }

  const granted = new Set(scopesOf(config));
  const missing = REQUIRED_ADS_SCOPES[platform].filter((s) => !granted.has(s));
  if (missing.length > 0) return fail(platform, 'missing_ads_scope', missing);

  const adAccountId = adAccountOf(row, config);
  if (!adAccountId) return fail(platform, 'no_ad_account');

  return { ok: true, platform, adAccountId };
}
