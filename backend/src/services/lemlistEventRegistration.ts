import { signLemlistWebhookToken } from "./lemlistWebhookToken";
import { LEMLIST_EVENT_TYPES } from "./lemlistEvents";
import type { LemlistHook } from "./lemlistService";

/**
 * Putting AgentWeb's event webhooks on a customer's Lemlist team, and taking them off again. Pure: the Lemlist calls are injected.
 *
 * Lemlist webhooks are team wide (one per event type: uniqueness is on the URL alone, so each type gets its own URL). We only ever touch webhooks
 * whose URL points at THIS deployment's path for THIS connection: the customer's own webhooks (Zapier, n8n...) are never changed or deleted.
 */
const PATH = "/api/webhooks/lemlist/";

export interface HookApi {
  list(apiKey: string): Promise<LemlistHook[]>;
  add(apiKey: string, input: { targetUrl: string; type: string; secret?: string }): Promise<LemlistHook>;
  del(apiKey: string, hookId: string): Promise<void>;
}

export const lemlistWebhookUrlFor = (baseUrl: string, secret: string, accountId: string, type: string): string =>
  `${baseUrl}${PATH}${encodeURIComponent(accountId)}/${type}/${signLemlistWebhookToken(secret, accountId, type)}`;

const isOurs = (h: LemlistHook, accountId: string, baseUrl: string): boolean => h.targetUrl.startsWith(`${baseUrl}${PATH}${encodeURIComponent(accountId)}/`);

export interface EnsureHooksResult {
  status: "ok" | "no_public_url";
  created: string[];
  present: string[];
  removed: number;
  /** Event types whose webhook Lemlist had switched off (`disabled`); each was deleted and registered again, and is also listed in `created`. */
  repaired: number;
}

const isDuplicateUrl = (e: unknown): boolean => !!e && typeof e === "object" && (e as { status?: number }).status === 409 && /already exists/i.test(String((e as { message?: string }).message));

/**
 * Makes sure the team has exactly one WORKING AgentWeb webhook per event type we read. Idempotent: safe on every connect, every sync and every
 * hourly poll. A webhook Lemlist has disabled (it answered 404 or 410 once) is as good as missing: it is deleted and registered again, because
 * Lemlist never re-enables it and it would otherwise silently stop every reply, bounce and opt-out until someone noticed.
 */
export async function ensureLemlistWebhooks(api: HookApi, args: { apiKey: string; accountId: string; baseUrl: string | null; secret: string }): Promise<EnsureHooksResult> {
  const out: EnsureHooksResult = { status: "ok", created: [], present: [], removed: 0, repaired: 0 };
  if (!args.baseUrl) return { ...out, status: "no_public_url" };
  const wanted = new Map(LEMLIST_EVENT_TYPES.map(t => [lemlistWebhookUrlFor(args.baseUrl!, args.secret, args.accountId, t), t]));
  // Working webhooks first, so a working one is kept and a disabled twin of it is only removed.
  const ours = (await api.list(args.apiKey)).filter(h => isOurs(h, args.accountId, args.baseUrl!)).sort((a, b) => Number(a.disabled === true) - Number(b.disabled === true));
  const kept = new Set<string>();
  const repaired = new Set<string>();
  for (const h of ours) {
    if (h.disabled !== true && wanted.has(h.targetUrl) && !kept.has(h.targetUrl)) {
      kept.add(h.targetUrl);
      continue;
    }
    // A disabled webhook, an old token (the secret changed) or a type we no longer read: removed, so no event is lost to an address that does not deliver.
    await api.del(args.apiKey, h.id);
    if (h.disabled === true && wanted.has(h.targetUrl) && !kept.has(h.targetUrl)) repaired.add(h.targetUrl);
    else out.removed++;
  }
  out.repaired = repaired.size;
  for (const [targetUrl, type] of wanted) {
    if (kept.has(targetUrl)) {
      out.present.push(type);
      continue;
    }
    // The URL's token doubles as Lemlist's `secret`, which it echoes in every delivery.
    const secret = targetUrl.slice(targetUrl.lastIndexOf("/") + 1);
    try {
      await api.add(args.apiKey, { targetUrl, type, secret });
      out.created.push(type);
    } catch (e) {
      if (!isDuplicateUrl(e)) throw e;
      out.present.push(type); // registered by a concurrent sync
    }
  }
  return out;
}

/** Removes every AgentWeb webhook of this connection from the team. */
export async function removeLemlistWebhooks(api: HookApi, args: { apiKey: string; accountId: string; baseUrl: string }): Promise<number> {
  let removed = 0;
  for (const h of (await api.list(args.apiKey)).filter(x => isOurs(x, args.accountId, args.baseUrl))) {
    await api.del(args.apiKey, h.id);
    removed++;
  }
  return removed;
}
