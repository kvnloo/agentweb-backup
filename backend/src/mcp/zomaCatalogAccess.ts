/**
 * Who may use Zoma's Meta product catalog tools, and which Meta connect link asks for the catalog permissions.
 *
 * The catalog tools need two Meta permissions Zoma's connection does not normally request:
 * catalog_management, and business_management, which Meta lists as its dependency (catalogs belong to the
 * Business portfolio, so even finding an ad account's catalogs needs it). Meta App Review granted both to the
 * AgentWeb Meta app on 2026-12-25, so the tools are on for everyone, with two exceptions:
 *
 *   - ZOMA_META_CATALOGS=off is the kill switch: back to AgentWeb admins and users with zomaMetaCatalogs only.
 *   - A caller from an app directory that is still reviewing Zoma does not get them (DIRECTORIES_IN_REVIEW).
 *
 * AgentWeb admins (AW-Users isAdmin) and users whose AW-Users record has zomaMetaCatalogs = true (the Meta App
 * Review reviewer login) always get them. A failed user read fails closed (no catalogs). Results are cached per
 * user for a few minutes.
 *
 * The permissions are asked for only when someone uses a catalog tool: the tool answers with a reconnect link that
 * asks for them (META_CATALOG_STATE in its signed state). Every other connect link stays as it was, so people who
 * never use catalogs are not asked for access to their business.
 */
import { DIRECTORIES_IN_REVIEW, type ZomaDirectoryClient } from './zomaDirectoryClients';

export const ZOMA_META_CATALOGS = 'ZOMA_META_CATALOGS';

/** The Meta permissions the catalog tools need, on top of the normal marketing scopes. */
export const META_CATALOG_SCOPES = ['business_management', 'catalog_management'] as const;

/** Signed claim of a Meta connect state whose link asks for the catalog permissions too. */
export const META_CATALOG_STATE = { catalogs: 1 } as const;

/** True unless ZOMA_META_CATALOGS is off (false, 0 and no count too): the catalog tools are on for every user. */
export function metaCatalogsOnForEveryone(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['off', 'false', '0', 'no'].includes(String(env[ZOMA_META_CATALOGS] ?? '').trim().toLowerCase());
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

/** This user is an AgentWeb admin or has zomaMetaCatalogs set. */
async function hasOwnCatalogAccess(
  userId: string | undefined,
  load: LoadCatalogSubject = loadSubjectFromDb,
  now: () => number = Date.now,
): Promise<boolean> {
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

/** Catalogs are on for everyone, or for this user. */
export async function metaCatalogsEnabledForUserId(
  userId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  load: LoadCatalogSubject = loadSubjectFromDb,
  now: () => number = Date.now,
): Promise<boolean> {
  return metaCatalogsOnForEveryone(env) || hasOwnCatalogAccess(userId, load, now);
}

/** The one gate for a signed-in caller: as above, but held back from a directory that is still reviewing Zoma. */
export async function metaCatalogsOfferedTo(
  caller: { userId: string; directoryClient?: ZomaDirectoryClient },
  env: NodeJS.ProcessEnv = process.env,
  load: LoadCatalogSubject = loadSubjectFromDb,
): Promise<boolean> {
  const held = caller.directoryClient !== undefined && DIRECTORIES_IN_REVIEW.has(caller.directoryClient);
  return held ? hasOwnCatalogAccess(caller.userId, load) : metaCatalogsEnabledForUserId(caller.userId, env, load);
}

/** The scopes of a connect link that asks for catalogs: the normal ones plus the catalog permissions, where catalogs are on for this user. */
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
