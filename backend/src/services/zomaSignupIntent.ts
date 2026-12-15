import { createHmac, timingSafeEqual } from 'crypto';
import { getJwtSecret } from '../config/jwt';
import { zomaDatabricksLaunchEnabled } from './zomaOpenWindow';

// Domain-separated from login tokens. The consent page already forwards signupIntent.
const signature = (payload: string) => createHmac('sha256', getJwtSecret()).update(`zoma-signup:${payload}`).digest('base64url');
/**
 * ENG-2781: an intent minted for a Databricks-origin OAuth client is `<expiry>.db.<mac>`, the mac
 * covering the `db` marker, so the marker can be neither added to nor stripped from a token.
 * Every other intent keeps its original `<expiry>.<mac>` form.
 */
const DATABRICKS_MARKER = 'db';
export function mintZomaSignupIntent(opts: { databricks?: boolean } = {}): string {
  const expiry = String(Math.floor(Date.now() / 1000) + 3600);
  if (!opts.databricks) return `${expiry}.${signature(expiry)}`;
  const payload = `${expiry}.${DATABRICKS_MARKER}`;
  return `${payload}.${signature(payload)}`;
}

/**
 * ENG-3292: the signed intent carries a product. Zoma intents keep their exact existing forms;
 * an AgentSuite intent is `<expiry>.as.<mac>`, the mac covering the `as` marker, so a token can
 * never be moved between products.
 */
export type SignupProduct = 'zoma' | 'agentsuite';
const AGENTSUITE_MARKER = 'as';

export function mintSignupIntent(product: SignupProduct): string {
  if (product === 'zoma') return mintZomaSignupIntent();
  const payload = `${Math.floor(Date.now() / 1000) + 3600}.${AGENTSUITE_MARKER}`;
  return `${payload}.${signature(payload)}`;
}

/** The signed intent's content, or null when it is forged, malformed, expired or an unknown product. */
function readSignupIntent(intent: unknown): { product: SignupProduct; databricks: boolean } | null {
  if (typeof intent !== 'string' || intent.length > 100) return null;
  const parts = intent.split('.');
  const marker = parts.length === 3 ? parts[1] : undefined;
  if (parts.length !== 2 && marker !== DATABRICKS_MARKER && marker !== AGENTSUITE_MARKER) return null;
  const databricks = marker === DATABRICKS_MARKER;
  // A .db intent minted while the launch flag was on is not honored once the flag is off.
  if (databricks && !zomaDatabricksLaunchEnabled()) return null;
  const expiry = parts[0];
  const mac = parts[parts.length - 1];
  if (!/^\d+$/.test(expiry) || !mac || Number(expiry) <= Date.now() / 1000) return null;
  const expected = Buffer.from(signature(marker ? `${expiry}.${marker}` : expiry));
  const actual = Buffer.from(mac);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return { product: marker === AGENTSUITE_MARKER ? 'agentsuite' : 'zoma', databricks };
}

function readZomaSignupIntent(intent: unknown): { databricks: boolean } | null {
  const read = readSignupIntent(intent);
  return read?.product === 'zoma' ? { databricks: read.databricks } : null;
}

/** The product of a valid signed intent, or null. */
export function signupIntentProduct(intent: unknown): SignupProduct | null {
  return readSignupIntent(intent)?.product ?? null;
}

/**
 * True only for an unexpired, server-signed Zoma intent (minted by /oauth/authorize).
 * An AgentSuite intent is never a Zoma intent, so it cannot reach Zoma admission or the brand build.
 */
export function hasValidZomaSignupIntent(intent: unknown): boolean {
  return readZomaSignupIntent(intent) !== null;
}

/** True only for a valid signed intent that /oauth/authorize minted for a Databricks-origin client. */
export function isDatabricksSignupIntent(intent: unknown): boolean {
  return readZomaSignupIntent(intent)?.databricks === true;
}

export function isZomaSignup(body: { signupProduct?: unknown; signupIntent?: unknown }): boolean {
  if (body.signupProduct === 'zoma') return true;
  return hasValidZomaSignupIntent(body.signupIntent);
}

/**
 * ENG-3124: Google OAuth `state`. Google round-trips it verbatim, so a Zoma signup carries its
 * signed intent as `<portal>~<intent>`; the intent's own HMAC + expiry is what makes it trusted.
 * A plain portal name (the pre-existing format) still parses unchanged.
 */
export type GooglePortal = 'customer' | 'genius' | 'partner';
const STATE_SEPARATOR = '~';

const AIM_CODE = /^aim1\.[a-z]\.[0-9a-f]{16}\.[0-9a-z]{1,10}\.[0-9a-f]{24}$/;
export function encodeGoogleOAuthState(portal: GooglePortal, signupIntent?: unknown, code?: unknown): string {
  if (portal === 'customer' && hasValidZomaSignupIntent(signupIntent)) return `${portal}${STATE_SEPARATOR}${signupIntent}${typeof code === 'string' && AIM_CODE.test(code) ? `${STATE_SEPARATOR}${code}` : ''}`;
  return portal;
}

export function parseGoogleOAuthState(state: unknown): { portal: GooglePortal; zomaSignup: boolean; databricksSignup?: true; aimCode?: string } {
  const raw = typeof state === 'string' ? state : '';
  const [head, intent, code, extra] = raw.split(STATE_SEPARATOR);
  const portal: GooglePortal = head === 'customer' || head === 'genius' ? head : 'partner';
  const aimCode = code && AIM_CODE.test(code) ? code : undefined;
  const zomaSignup = portal === 'customer' && extra === undefined && (code === undefined || !!aimCode) && hasValidZomaSignupIntent(intent);
  // ENG-2781: only present when true, so every other state parses to exactly what it always did.
  return { portal, zomaSignup, ...(zomaSignup && aimCode ? { aimCode } : {}), ...(zomaSignup && isDatabricksSignupIntent(intent) ? { databricksSignup: true as const } : {}) };
}
