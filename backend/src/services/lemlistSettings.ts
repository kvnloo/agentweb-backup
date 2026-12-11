import { getSecret, secretExists } from "../utils/secretsManager";

/**
 * The Lemlist switches and marker secret. Production's Elastic Beanstalk environment is full (all variables share one 4 KB setting), so
 * these three can come from one Secrets Manager secret, a JSON object, with the environment as the fallback. A value in the secret wins,
 * so "false" there switches a feature off without a deploy (within the refresh interval).
 */
export const LEMLIST_SETTING_KEYS = ["LEMLIST_INTEGRATION_ENABLED", "LEMLIST_PUSH_ENABLED", "LEMLIST_MARKER_SECRET"] as const;
type LemlistSettingKey = (typeof LEMLIST_SETTING_KEYS)[number];
export const LEMLIST_SETTINGS_REFRESH_MS = 5 * 60_000;

let fromSecret: Partial<Record<LemlistSettingKey, string>> = {};

/** The three settings as the code reads them: the environment, with the secret's values on top. */
export const lemlistEnv = (env: Record<string, string | undefined> = process.env): Record<string, string | undefined> => ({
  LEMLIST_INTEGRATION_ENABLED: fromSecret.LEMLIST_INTEGRATION_ENABLED ?? env.LEMLIST_INTEGRATION_ENABLED,
  LEMLIST_PUSH_ENABLED: fromSecret.LEMLIST_PUSH_ENABLED ?? env.LEMLIST_PUSH_ENABLED,
  LEMLIST_MARKER_SECRET: fromSecret.LEMLIST_MARKER_SECRET ?? env.LEMLIST_MARKER_SECRET,
});

/** Production reads prod/AgentWeb/Lemlist; elsewhere only a secret named in LEMLIST_SECRET_NAME is read. */
const secretName = (): string | undefined =>
  process.env.LEMLIST_SECRET_NAME || (process.env.NODE_ENV === "production" ? "prod/AgentWeb/Lemlist" : undefined);

/**
 * Reads the secret once. Never throws. A secret that is missing or cannot be read keeps what was read before: at startup that is
 * nothing, so the environment decides and the integration stays off unless the environment says otherwise.
 */
export async function loadLemlistSettings(read: typeof getSecret = getSecret, exists: typeof secretExists = secretExists): Promise<void> {
  const name = secretName();
  if (!name) return;
  try {
    // Asked first so that a secret that has not been created yet is not logged as an error on every refresh.
    if (!(await exists(name))) return;
    const parsed = JSON.parse(await read(name)) as Record<string, unknown>;
    const next: Partial<Record<LemlistSettingKey, string>> = {};
    for (const key of LEMLIST_SETTING_KEYS) {
      const value = parsed?.[key];
      if (typeof value === "boolean") next[key] = String(value);
      else if (typeof value === "string" && value.trim()) next[key] = value.trim();
    }
    fromSecret = next;
  } catch {
    // Never the error itself: a parse error quotes the secret.
    console.warn(`[Lemlist] The settings secret ${name} could not be read; keeping the last values.`);
  }
}

let started: Promise<void> | undefined;

/**
 * Loads at startup, then keeps the values fresh. Every process that reads the switches calls it: the server and the forked chat worker,
 * which does not share this module's memory. Safe to call again.
 */
export function startLemlistSettingsRefresh(): Promise<void> {
  if (!started) {
    setInterval(() => void loadLemlistSettings(), LEMLIST_SETTINGS_REFRESH_MS).unref();
    started = loadLemlistSettings();
  }
  return started;
}

/** Resolves once the first read has finished; at once when nothing started one. */
export const lemlistSettingsReady = (): Promise<void> => started ?? Promise.resolve();
