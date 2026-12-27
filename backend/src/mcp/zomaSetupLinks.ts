/**
 * ENG-2496 — browser-journey links for Zoma setup.
 *
 * Paths are relative to the backend origin. The browser carries a short signed token between
 * steps (after Meta, after the account picker, Stripe's success/cancel return) instead of
 * relying on an AgentWeb portal session, which may belong to a different account.
 *
 * Device-flow tokens never carry a userId: the user always comes from the device item the token
 * names. ENG-3134: an MCP-connected user (OAuth / aw_ key) has no device item, so their Meta
 * connect state and account picker use `zoma: ZOMA_MCP_SETUP` plus `uid` — the same signed,
 * short-lived binding the Meta OAuth state itself already carries. They are signed with a key DERIVED from JWT_SECRET (never the raw secret), so a Zoma
 * link token can never verify as an AgentWeb auth token, nor the reverse.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';

export const ZOMA_META_CALLBACK_PATH = '/api/zoma/meta/callback';
export const ZOMA_META_SELECT_PATH = '/api/zoma/meta/select';
export const ZOMA_GOOGLE_CALLBACK_PATH = '/api/zoma/google/callback';
export const ZOMA_GOOGLE_SELECT_PATH = '/api/zoma/google/select';
export const ZOMA_LINKEDIN_CALLBACK_PATH = '/api/zoma/linkedin/callback';
export const ZOMA_LINKEDIN_SELECT_PATH = '/api/zoma/linkedin/select';
export const ZOMA_CONTINUE_PATH = '/api/zoma/continue';
export const ZOMA_DONE_PATH = '/api/zoma/done';

export type ZomaLinkPurpose = 'continue' | 'pick_meta_account' | 'pick_google_account' | 'pick_linkedin_account';

/** `zoma` value of a Meta connect state / picker link minted for an MCP-connected user (no device). */
export const ZOMA_MCP_SETUP = 'mcp';

/**
 * ENG-2840: an MCP user's connect state names the user, and the public pages behind it offer a new
 * link when something fails. They may do so only this long after the FIRST link of the chain was
 * issued, so a leaked link cannot be renewed for ever. A link the user's agent asks for starts a new
 * chain. `chainIat` (that first signed `iat`) rides every re-issued state and picker token.
 */
export const ZOMA_REISSUE_WINDOW_SEC = 3600;

/** The ad platform an MCP connect state is signed for; only that platform's callback takes it (ENG-2840). */
export type ZomaConnectPlatform = 'meta' | 'google_ads' | 'linkedin_ads';

/** What the MCP connect handlers read from a verified OAuth state. */
export interface ZomaStateClaims {
  userId?: unknown;
  zoma?: unknown;
  zomaPlatform?: unknown;
  iat?: unknown;
  chainIat?: unknown;
  /** 1 on a link that also asks for the product catalog permissions (zomaCatalogAccess.ts META_CATALOG_STATE). */
  catalogs?: unknown;
}

/** Signed claims of an MCP connect state: every one is minted through here. `chainIat` only on a re-issued one. */
export function zomaMcpStateClaims(platform: ZomaConnectPlatform, chainIat?: number): Record<string, string | number> {
  const claims = { zoma: ZOMA_MCP_SETUP, zomaPlatform: platform };
  return chainIat === undefined ? claims : { ...claims, chainIat };
}

/** False when a VERIFIED state names another platform. A state signed before the name existed carries none and passes. */
export function zomaStateIsFor(platform: ZomaConnectPlatform, claims: ZomaStateClaims): boolean {
  return claims.zomaPlatform === undefined || claims.zomaPlatform === platform;
}

/** When the chain of a VERIFIED state or picker token began: the carried `chainIat`, else (a first link) its own `iat`. */
export function zomaChainIat(claims: { iat?: unknown; chainIat?: unknown }): number | undefined {
  const iat = claims.chainIat ?? claims.iat;
  return typeof iat === 'number' ? iat : undefined;
}

/** Whether a browser page may still offer a new link in this chain. A chain that cannot be dated may not. */
export function zomaMayReissue(chainIat: number | undefined, nowMs: number): boolean {
  return chainIat !== undefined && nowMs < (chainIat + ZOMA_REISSUE_WINDOW_SEC) * 1000;
}

export interface ZomaLinkClaims {
  purpose: ZomaLinkPurpose;
  /** deviceId (sha256 of the device_code) of the setup this link belongs to, or ZOMA_MCP_SETUP. */
  zoma: string;
  /** ZOMA_MCP_SETUP links only: the user the link was minted for. */
  uid?: string;
  /** ZOMA_MCP_SETUP pickers: when the chain's first connect link was issued (ENG-2840). */
  chainIat?: number;
  /** Set by signing; read back on verify. */
  iat?: number;
  /** pick_meta_account only: the token session from finalize + the accounts offered. */
  tokenSessionId?: string;
  accounts?: Array<{ account_id: string; name: string; currency: string; account_status: number }>;
  /** pick_google_account only (ZOMA_MCP_SETUP): the token session from finalize + the ad accounts offered. */
  googleAccounts?: Array<{ customer_id: string; name: string; currency: string }>;
  /** pick_linkedin_account only (ZOMA_MCP_SETUP): the token session from finalize + the ad accounts offered. */
  linkedinAccounts?: Array<{ account_id: string; name: string; currency: string; status: string }>;
}

export interface ZomaLinkCodec {
  sign(claims: ZomaLinkClaims, expiresInSec: number): string;
  verify(token: unknown, purpose: ZomaLinkPurpose): ZomaLinkClaims | null;
}

export function makeZomaLinkCodec(rootSecret: () => string): ZomaLinkCodec {
  const key = () => crypto.createHash('sha256').update(`zoma-setup-link:v1:${rootSecret()}`).digest('hex');
  return {
    sign: (claims, expiresInSec) => jwt.sign(claims, key(), { algorithm: 'HS256', expiresIn: expiresInSec }),
    verify(token, purpose) {
      if (typeof token !== 'string' || !token) return null;
      try {
        const claims = jwt.verify(token, key(), { algorithms: ['HS256'] }) as ZomaLinkClaims;
        if (claims.purpose !== purpose || typeof claims.zoma !== 'string') return null;
        if (/^[0-9a-f]{64}$/.test(claims.zoma)) return claims;
        return claims.zoma === ZOMA_MCP_SETUP && typeof claims.uid === 'string' && claims.uid ? claims : null;
      } catch {
        return null;
      }
    },
  };
}

export const defaultZomaLinkCodec = makeZomaLinkCodec(getJwtSecret);
