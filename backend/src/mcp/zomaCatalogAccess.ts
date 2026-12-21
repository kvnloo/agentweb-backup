/**
 * Who may use Zoma's Meta product catalog tools, and whose Meta connect asks for the catalog permissions.
 *
 * The catalog tools need two Meta permissions Zoma's connection does not normally request:
 * catalog_management, and business_management, which Meta lists as its dependency (catalogs belong to the
 * Business portfolio, so even finding an ad account's catalogs needs it). Both are at Standard access on the
 * AgentWeb Meta app: until Meta App Review grants Advanced access, only people with a role on the Meta app can
 * grant them. So, until then:
 *
 *   - AgentWeb admins (AW-Users isAdmin) get the catalog tools and are asked for both permissions on Meta
 *     connect. That is what the App Review screencast is recorded with. Customers see no change.
 *   - A user whose AW-Users record has zomaMetaCatalogs = true gets the same, without being an admin. This is
 *     for the Meta App Review reviewer login: reviewers must be able to use the catalog tools, and an admin
 *     account would also open AgentWeb's admin views to them.
 *   - ZOMA_META_CATALOGS=on turns both on for everyone. Set it once Meta approves Advanced access.
 *
 * A failed user read fails closed (no catalogs). Results are cached per user for a few minutes, because
 * tools/list and the Meta connect link both ask.
 */

export const ZOMA_META_CATALOGS = 'ZOMA_META_CATALOGS';

/** The Meta permissions the catalog tools need, on top of the normal marketing scopes. */
export const META_CATALOG_SCOPES = ['business_management', 'catalog_management'] as const;

/** True when the catalog tools are on for every user (after Meta App Review). */
export function metaCatalogsOnForEveryone(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env[ZOMA_META_CATALOGS] ?? '').trim().toLowerCase() === 'on';
}

export type LoadCatalogSubject = (userId: string) => Promise<{ isAdmin?: boolean; zomaMetaCatalogs?: boolean } | undefined>;

const loadSubjectFromDb: LoadCatalogSubject = async (userId) => {
  const { userDb } = await import('../services/db');
  const user: any = await userDb.getUserByIdConsistent(userId);
  return user ? { isAdmin: user.isAdmin === true, zomaMetaCatalogs: user.zomaMetaCatalogs === true } : undefined;
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { enabled: boolean; at: number }>();

export function __resetMetaCatalogAccessCache() {
  cache.clear();
}

/** The one gate: catalogs on for everyone, or this user is an AgentWeb admin or has zomaMetaCatalogs set. */
export async function metaCatalogsEnabledForUserId(
  userId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  load: LoadCatalogSubject = loadSubjectFromDb,
  now: () => number = Date.now,
): Promise<boolean> {
  if (metaCatalogsOnForEveryone(env)) return true;
  if (!userId) return false;
  const hit = cache.get(userId);
  if (hit && now() - hit.at < CACHE_TTL_MS) return hit.enabled;
  let enabled = false;
  try {
    const subject = await load(userId);
    enabled = subject?.isAdmin === true || subject?.zomaMetaCatalogs === true;
  } catch (error) {
    console.error('[zoma-catalogs] admin read failed:', error instanceof Error ? error.message : error);
    return false; // not cached: the next call retries
  }
  cache.set(userId, { enabled, at: now() });
  return enabled;
}

/** The scopes a Meta marketing connect link should request for this user. */
export async function metaMarketingScopesFor(userId: string, baseScopes: readonly string[], enabled = metaCatalogsEnabledForUserId): Promise<string[]> {
  const scopes = [...baseScopes];
  let withCatalogs = false;
  try {
    withCatalogs = await enabled(userId);
  } catch {
    withCatalogs = false;
  }
  if (withCatalogs) for (const s of META_CATALOG_SCOPES) if (!scopes.includes(s)) scopes.push(s);
  return scopes;
}

/** Meta's refusal when the connection lacks one of the catalog permissions, e.g. "(#100) Requires business_management permission to access the field." */
const MISSING_CATALOG_PERMISSION = /Requires (business_management|catalog_management) permission/i;

export function isMissingCatalogPermission(message: string): boolean {
  return MISSING_CATALOG_PERMISSION.test(message);
}

const RECONNECT_PREFIX = 'Product catalogs need two Meta permissions that this Meta connection has not granted (business_management and catalog_management).';

/** The refusal shown instead of Meta's raw permission error. */
export function metaCatalogReconnectMessage(link: string | undefined): string {
  const action = link
    ? `Reconnect Meta and approve product catalog access on Meta's screen → ${link}`
    : 'Reconnect Meta (zoma_status has the link) and approve product catalog access on Meta\'s screen.';
  return `${RECONNECT_PREFIX} Nothing was read or changed. ${action}`;
}

export function isMetaCatalogReconnectRefusal(message: string): boolean {
  return message.startsWith(RECONNECT_PREFIX);
}
