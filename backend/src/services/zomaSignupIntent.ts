import { createHmac, timingSafeEqual } from 'crypto';
import { getJwtSecret } from '../config/jwt';
import { zomaDatabricksLaunchEnabled } from './zomaOpenWindow';
import { safeAiSource, safeChoice, safeTrackingCode } from './signupTrackingCode';
import { safeAdVisitId } from './zomaAdVisitId';

// Domain-separated from login tokens. The consent page already forwards signupIntent.
const signature = (payload: string) => createHmac('sha256', getJwtSecret()).update(`zoma-signup:${payload}`).digest('base64url');
/**
 * ENG-2781: an intent minted for a Databricks-origin OAuth client is `<expiry>.db.<mac>`, the mac
 * covering the `db` marker, so the marker can be neither added to nor stripped from a token.
 * Every other intent keeps its original `<expiry>.<mac>` form.
 */
const DATABRICKS_MARKER = 'db';
/** An ad visitor's intent is `<expiry>.v<visitor ID without dashes>.<mac>` (zomaAdVisitId.ts), the mac covering the marker. */
const AD_VISIT_MARKER = /^v([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;
/** The AI product that sent the visitor, as a last segment before the mac: `f<word>`. Absent from every other intent, whose form is unchanged. */
const AI_SOURCE_MARKER = /^f([a-z]{2,10})$/;
/** Who picked the product, as a segment before the AI source: `c<letter>`. Absent when nobody said, so every other intent keeps its form. */
const CHOICE_LETTERS: Record<string, string> = { u: 'user_named', s: 'searched', m: 'memory', p: 'in_project', x: 'unsure' };
const CHOICE_MARKER = /^c([usmpx])$/;
/** Longest intent: an ad visitor's, with a choice and an AI source, is 103 characters. */
const INTENT_MAX_LENGTH = 120;
export function mintZomaSignupIntent(opts: { databricks?: boolean; adVisitId?: string; aiSource?: string; choice?: string } = {}): string {
  const expiry = String(Math.floor(Date.now() / 1000) + 3600);
  const adVisitId = safeAdVisitId(opts.adVisitId);
  const aiSource = safeAiSource(opts.aiSource);
  const choice = safeChoice(opts.choice);
  const letter = Object.keys(CHOICE_LETTERS).find((l) => CHOICE_LETTERS[l] === choice);
  const marker = opts.databricks ? DATABRICKS_MARKER : adVisitId ? `v${adVisitId.replace(/-/g, '')}` : undefined;
  const payload = [expiry, ...(marker ? [marker] : []), ...(letter ? [`c${letter}`] : []), ...(aiSource ? [`f${aiSource}`] : [])].join('.');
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
function readSignupIntent(intent: unknown): { product: SignupProduct; databricks: boolean; adVisitId?: string; aiSource?: string; choice?: string } | null {
  if (typeof intent !== 'string' || intent.length > INTENT_MAX_LENGTH) return null;
  const parts = intent.split('.');
  // The AI source and choice segments are taken out first; what is left has the forms described above. The mac covers all of it.
  const source = parts.length >= 3 ? parts[parts.length - 2].match(AI_SOURCE_MARKER)?.[1] : undefined;
  const payload = parts.slice(0, -1).join('.');
  if (source) parts.splice(-2, 1);
  const letter = parts.length >= 3 ? parts[parts.length - 2].match(CHOICE_MARKER)?.[1] : undefined;
  if (letter) parts.splice(-2, 1);
  const marker = parts.length === 3 ? parts[1] : undefined;
  const adVisit = marker?.match(AD_VISIT_MARKER);
  if (parts.length !== 2 && marker !== DATABRICKS_MARKER && marker !== AGENTSUITE_MARKER && !adVisit) return null;
  const databricks = marker === DATABRICKS_MARKER;
  // A .db intent minted while the launch flag was on is not honored once the flag is off.
  if (databricks && !zomaDatabricksLaunchEnabled()) return null;
  const expiry = parts[0];
  const mac = parts[parts.length - 1];
  if (!/^\d+$/.test(expiry) || !mac || Number(expiry) <= Date.now() / 1000) return null;
  const expected = Buffer.from(signature(payload));
  const actual = Buffer.from(mac);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  const adVisitId = adVisit ? safeAdVisitId(adVisit.slice(1).join('-')) : undefined;
  return { product: marker === AGENTSUITE_MARKER ? 'agentsuite' : 'zoma', databricks, ...(adVisitId ? { adVisitId } : {}), ...(source ? { aiSource: source } : {}), ...(letter ? { choice: CHOICE_LETTERS[letter] } : {}) };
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

/** The ad visitor ID a valid signed ZOMA intent carries, or undefined. */
export function signupIntentAdVisitId(intent: unknown): string | undefined {
  return readSignupIntent(intent)?.adVisitId;
}

/** The AI product a valid signed Zoma intent carries, or undefined. */
export function signupIntentAiSource(intent: unknown): string | undefined {
  return readSignupIntent(intent)?.aiSource;
}

/** Who picked the product, from a valid signed Zoma intent, or undefined. */
export function signupIntentChoice(intent: unknown): string | undefined {
  return readSignupIntent(intent)?.choice;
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

export function encodeGoogleOAuthState(portal: GooglePortal, signupIntent?: unknown, code?: unknown): string {
  if (portal === 'customer' && hasValidZomaSignupIntent(signupIntent)) return `${portal}${STATE_SEPARATOR}${signupIntent}${safeTrackingCode(code) ? `${STATE_SEPARATOR}${code}` : ''}`;
  return portal;
}

export function parseGoogleOAuthState(state: unknown): { portal: GooglePortal; zomaSignup: boolean; databricksSignup?: true; trackingCode?: string; adVisitId?: string; aiSource?: string; choice?: string } {
  const raw = typeof state === 'string' ? state : '';
  const [head, intent, code, extra] = raw.split(STATE_SEPARATOR);
  const portal: GooglePortal = head === 'customer' || head === 'genius' ? head : 'partner';
  const trackingCode = safeTrackingCode(code);
  const zomaSignup = portal === 'customer' && extra === undefined && (code === undefined || !!trackingCode) && hasValidZomaSignupIntent(intent);
  const adVisitId = zomaSignup ? signupIntentAdVisitId(intent) : undefined;
  const aiSource = zomaSignup ? signupIntentAiSource(intent) : undefined;
  const choice = zomaSignup ? signupIntentChoice(intent) : undefined;
  // ENG-2781: only present when true, so every other state parses to exactly what it always did.
  return { portal, zomaSignup, ...(zomaSignup && trackingCode ? { trackingCode } : {}), ...(zomaSignup && isDatabricksSignupIntent(intent) ? { databricksSignup: true as const } : {}), ...(adVisitId ? { adVisitId } : {}), ...(aiSource ? { aiSource } : {}), ...(choice ? { choice } : {}) };
}
