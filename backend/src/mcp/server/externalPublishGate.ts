/**
 * ENG-2840: publishing directly over MCP, by an outside agent holding a customer's API key. A publish cannot be taken back, so a call that
 * `isPublishCall` classifies as publishing, from an external caller, passes this gate or does not run (McpToolRegistry.execute):
 *
 *  - only an `aw_` key that holds `content:publish` (apiKeyScopes.ts). OAuth and every other external caller are refused;
 *  - an ACCOUNT may publish at most OUTSIDE_PUBLISH_HOURLY_LIMIT times in any rolling hour, all of its keys together, and the same call
 *    (same tool, same declared arguments) is refused for OUTSIDE_PUBLISH_COOLDOWN_MS, so an agent that retries does not post twice. This
 *    catches retries, not a caller who rewords a post: the hourly limit is what bounds that;
 *  - at the last moment before the write, the key is read again: one revoked while the tool was working publishes nothing;
 *  - every attempt and refusal writes one `[mcp_publish]` log line with ids only, never the content.
 *
 * It replaces, for these callers only, the scheduled-run consent check (scheduledPublishConsentGuard.ts). That check identifies an
 * unattended run by its chat session; an external caller has none, and the id on its context names the MCP connection. The handler gets the
 * context without it, so no route reads it as a chat session either.
 *
 * Counters are in memory and per process. Production runs ONE backend instance (MinSize=MaxSize=1, checked 2026-12-03), so the numbers
 * are exact there; if the backend scales out, each instance counts separately. A restart empties them.
 */
import { createHash } from 'crypto';
import { API_KEY_SCOPE_CONTENT_PUBLISH } from './apiKeyScopes';
import { SelfCallTimeoutError } from './selfCallTimeoutError';

export const OUTSIDE_PUBLISH_HOURLY_LIMIT = 10;
export const OUTSIDE_PUBLISH_WINDOW_MS = 60 * 60 * 1000;
export const OUTSIDE_PUBLISH_COOLDOWN_MS = 10 * 60 * 1000;

/** Memory bound: accounts counted at once. */
const MAX_TRACKED_ACCOUNTS = 1000;

/**
 * Statuses with which a publish route refuses BEFORE it writes anything (bad input, no access, tests still running, over budget). A 404 is
 * left out: the landing page publish can answer it after its merge. A 5xx or a lost connection says nothing about what went out.
 */
const REFUSED_BEFORE_WRITING = new Set([400, 401, 403, 409, 422, 429]);

interface Attempt {
  at: number;
  fingerprint: string;
}

export type Reservation =
  | { ok: true; ticket: Attempt }
  | { ok: false; reason: 'cooldown' | 'limit' | 'capacity'; message: string };

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export class OutsidePublishLimiter {
  /** Attempts of the last hour that count, oldest first, per account. */
  private readonly accounts = new Map<string, Attempt[]>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** Start a publish: refuse it, or count it against the account's hour and remember it for the cooldown. */
  reserve(account: string, fingerprint: string): Reservation {
    const now = this.clock();
    if (!this.accounts.has(account) && this.accounts.size >= MAX_TRACKED_ACCOUNTS) {
      for (const other of [...this.accounts.keys()]) this.recent(other, now);
      // Never drop an account that is being counted (that would reset its limits).
      if (this.accounts.size >= MAX_TRACKED_ACCOUNTS) {
        return { ok: false, reason: 'capacity', message: 'Too many accounts are publishing right now. Nothing was published. Try again in a few minutes.' };
      }
    }
    const attempts = this.recent(account, now);
    const same = [...attempts].reverse().find((a) => a.fingerprint === fingerprint && now - a.at < OUTSIDE_PUBLISH_COOLDOWN_MS);
    if (same) {
      return {
        ok: false, reason: 'cooldown',
        message: `An identical publish (same tool and arguments) was started from this account less than ${minutes(OUTSIDE_PUBLISH_COOLDOWN_MS)} minutes ago. Nothing was sent now. Check whether it already went out. To publish it again, wait about ${minutes(same.at + OUTSIDE_PUBLISH_COOLDOWN_MS - now)} minutes or change it.`,
      };
    }
    if (attempts.length >= OUTSIDE_PUBLISH_HOURLY_LIMIT) {
      return {
        ok: false, reason: 'limit',
        message: `This account has used, or has in progress, its ${OUTSIDE_PUBLISH_HOURLY_LIMIT} direct publishes from outside agents for the last hour (all of its API keys together). Nothing was published. Try again in about ${minutes(attempts[0].at + OUTSIDE_PUBLISH_WINDOW_MS - now)} minutes.`,
      };
    }
    const ticket: Attempt = { at: now, fingerprint };
    this.accounts.set(account, [...attempts, ticket]);
    return { ok: true, ticket };
  }

  /** Nothing went out: the attempt no longer counts, and the same call may be made again at once. */
  release(account: string, ticket: Attempt): void {
    const attempts = this.accounts.get(account);
    if (!attempts) return;
    const left = attempts.filter((a) => a !== ticket);
    if (left.length) this.accounts.set(account, left);
    else this.accounts.delete(account);
  }

  /** Attempts counted against the account in the last hour. */
  used(account: string): number {
    return this.recent(account, this.clock()).length;
  }

  private recent(account: string, now: number): Attempt[] {
    const attempts = (this.accounts.get(account) ?? []).filter((a) => now - a.at < OUTSIDE_PUBLISH_WINDOW_MS);
    if (attempts.length) this.accounts.set(account, attempts);
    else this.accounts.delete(account);
    return attempts;
  }
}

export const outsidePublishLimiter = new OutsidePublishLimiter();

export interface OutsidePublishDeps {
  keyStillHoldsScope: (keyId: string, userId: string, scope: string) => Promise<boolean>;
  limiter: OutsidePublishLimiter;
}

const defaultDeps: OutsidePublishDeps = {
  keyStillHoldsScope: async (keyId, userId, scope) => {
    const { agentApiKeyService } = await import('../../services/agentApiKeyService');
    return agentApiKeyService.keyStillHoldsScope(keyId, userId, scope);
  },
  limiter: outsidePublishLimiter,
};

/** The same value for the same arguments, whatever order their keys came in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * What makes two publish calls "the same": the tool and the arguments it declares. Text is compared trimmed, and an argument that is
 * absent, empty or not part of the tool's schema makes no difference, so a retry that only differs in those is still a retry.
 */
function fingerprintOf(tool: string, args: any, declared: readonly string[]): string {
  const meant: Record<string, unknown> = {};
  for (const name of declared) {
    const value = typeof args?.[name] === 'string' ? args[name].trim() : args?.[name];
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
    meant[name] = value;
  }
  return createHash('sha256').update(canonical([tool, meant])).digest('hex');
}

/** The ids that say where a publish was aimed. Only id-shaped text is logged; arguments are caller-controlled. */
function targetOf(args: any): Record<string, string> {
  const target: Record<string, string> = {};
  for (const key of ['account_id', 'page_id']) {
    const value = args?.[key];
    if (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) target[key] = value;
  }
  return target;
}

/** A tool's answer as an object, whether it returned one or wrapped it as MCP text content. */
function answerOf(result: any): any {
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return result;
  try {
    return JSON.parse(text);
  } catch {
    return result;
  }
}

function refusedBeforeWriting(error: unknown): boolean {
  const status = /^API error \((\d{3})\)/.exec(error instanceof Error ? error.message : '');
  return !!status && REFUSED_BEFORE_WRITING.has(Number(status[1]));
}

export interface AdmittedPublish {
  /** The context to run the handler with. */
  context: any;
  /** Runs the handler and records what became of the attempt. */
  run: <T>(work: () => Promise<T>) => Promise<T>;
}

/** Admits an external caller's publish, or throws the refusal to answer it with. `declared` is the argument names in the tool's schema. */
export function admitOutsidePublish(
  tool: string,
  args: any,
  context: any,
  declared: readonly string[],
  deps: OutsidePublishDeps = defaultDeps,
): AdmittedPublish {
  const userId: string = context?.userId;
  const apiKeyId: string = context?.apiKeyId;
  const log = (outcome: string) => console.log(`[mcp_publish] ${JSON.stringify({
    tool, outcome, userId, apiKeyId, authMethod: context?.authMethod, ...targetOf(args),
    usedThisHour: userId ? deps.limiter.used(userId) : 0,
  })}`);
  const refuse = (outcome: string, message: string): never => {
    log(outcome);
    throw new Error(message);
  };

  const preview = tool.startsWith('emma_publish_') ? ' A preview (without publish: true) still works.' : '';
  if (context?.authMethod !== 'api_key' || !apiKeyId || !userId) {
    refuse('refused_not_api_key', `${tool} was not run: publishing from an outside agent needs an AgentWeb API key that holds the '${API_KEY_SCOPE_CONTENT_PUBLISH}' scope. A signed-in (OAuth) connection cannot publish. Nothing was published.${preview}`);
  }
  if (!(context.apiKeyScopes ?? []).includes(API_KEY_SCOPE_CONTENT_PUBLISH)) {
    refuse('refused_scope', `${tool} was not run: this API key does not hold the '${API_KEY_SCOPE_CONTENT_PUBLISH}' scope. The account owner grants it by creating a key with that scope (see https://api.agentweb.pro/skill.md). Nothing was published.${preview}`);
  }

  const reservation = deps.limiter.reserve(userId, fingerprintOf(tool, args, declared));
  if (reservation.ok === false) refuse(`refused_${reservation.reason}`, `${tool} was not run. ${reservation.message}`);
  const { ticket } = reservation as Extract<Reservation, { ok: true }>;

  /** Set once the handler has passed the last check and is about to write. */
  let writing = false;
  const assertPublishStillAuthorized = async () => {
    let holds = false;
    try {
      holds = await deps.keyStillHoldsScope(apiKeyId, userId, API_KEY_SCOPE_CONTENT_PUBLISH);
    } catch (error) {
      console.error(`[mcp_publish] could not re-read key ${apiKeyId} before ${tool} wrote; withholding the publish:`, error);
    }
    if (holds) {
      writing = true;
      return null;
    }
    return {
      success: false as const,
      blocked: true as const,
      reason: 'publish_consent' as const,
      error: `${tool} stopped before publishing: this API key could not be confirmed as still allowed to publish. Nothing was published.`,
    };
  };

  return {
    context: { ...context, sessionId: undefined, assertPublishStillAuthorized },
    run: async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        const result = await work();
        const answer: any = answerOf(result);
        if (!writing && (answer?.published === false || answer?.success === false || (result as any)?.isError === true)) {
          deps.limiter.release(userId, ticket);
          log('not_published');
        } else {
          log(answer?.published === true || answer?.success === true ? 'published' : 'unconfirmed');
        }
        return result;
      } catch (error) {
        const timedOut = error instanceof SelfCallTimeoutError;
        if (writing ? refusedBeforeWriting(error) : !timedOut) {
          deps.limiter.release(userId, ticket);
          log('not_published');
        } else {
          log('unconfirmed');
        }
        if (writing && timedOut) {
          throw new Error(`${tool}: AgentWeb stopped waiting before the publish finished. It may still be going out. Do not send it again; check the account or page first.`);
        }
        throw error;
      }
    },
  };
}
