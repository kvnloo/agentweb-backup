/**
 * ENG-2840: publishing directly over MCP, by an outside agent holding a customer's API key. What goes live cannot be taken back unseen, so a
 * call that `liveAction` classifies as publishing or rolling back, from an external caller, passes this gate or does not run
 * (McpToolRegistry.execute):
 *
 *  - only an `aw_` key that holds `content:publish` (apiKeyScopes.ts). OAuth and every other external caller are refused;
 *  - an ACCOUNT may publish at most OUTSIDE_PUBLISH_HOURLY_LIMIT times in any rolling hour, all of its keys together, and the same publish
 *    (same tool, same declared arguments) is refused while it runs and for OUTSIDE_PUBLISH_COOLDOWN_MS after, so an agent that retries does
 *    not post twice. This catches retries, not a caller who rewords a post: the hourly limit is what bounds that;
 *  - a rollback (undoing the last publish of a landing page) needs the same key but is not counted: it can only undo a publish, once, and a
 *    used-up hour must not keep a bad page live;
 *  - at the last moment before the write, the key is read again: by the tool, and again by the route that writes (the id of the key travels
 *    in the signed self-call token), so one revoked while the work was under way changes nothing;
 *  - each attempt that reaches this gate, and each refusal it makes, writes one `[mcp_publish]` log line with ids only, never the content.
 *
 * It replaces, for these callers only, the scheduled-run consent check (scheduledPublishConsentGuard.ts). That check identifies an
 * unattended run by its chat session; an external caller has none, and the id on its context names the MCP connection. The handler gets the
 * context without it, so no route reads it as a chat session either.
 *
 * Counters are in memory and per process. Production runs ONE backend instance (MinSize=MaxSize=1, checked 2026-12-03), so the numbers
 * are exact there; if the backend scales out, each instance counts separately. A restart empties them.
 */
import { createHash } from 'crypto';
import { isPublishCall } from '../../utils/schedulePublishAuthorization';
import { outsideKeyWithdrawn, KeyStillHoldsScope } from '../../utils/scheduledPublishConsentGuard';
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

export type LiveAction = 'publish' | 'rollback';

/** What a call does to something live, when made from outside: publishes to it, rolls a publish back, or neither. */
export function liveAction(tool: string, args: any): LiveAction | null {
  if (tool === 'revert_landing_page_publish') return 'rollback';
  if (tool === 'emma_edit_landing_page') {
    if (args?.revert_last_publish === true) return 'rollback';
    return args?.publish === true ? 'publish' : null;
  }
  return isPublishCall(tool, args) ? 'publish' : null;
}

interface Attempt {
  at: number;
  fingerprint: string;
  /** The same publish is refused until then. Infinity while it is still running. */
  blockedUntil: number;
}

export type Reservation =
  | { ok: true; ticket: Attempt }
  | { ok: false; reason: 'cooldown' | 'limit' | 'capacity'; message: string };

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export class OutsidePublishLimiter {
  /** Attempts that still count or still block a repeat, oldest first, per account. */
  private readonly accounts = new Map<string, Attempt[]>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** Start a publish: refuse it, or count it against the account's hour and block a repeat of it. */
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
    const same = [...attempts].reverse().find((a) => a.fingerprint === fingerprint && now < a.blockedUntil);
    if (same) {
      const wait = same.blockedUntil === Infinity
        ? 'is still running. Nothing was sent now. Check whether it went out before trying again.'
        : `was already sent. Nothing was sent now. Check whether it went out. To publish it again, wait about ${minutes(same.blockedUntil - now)} minutes or change it.`;
      return { ok: false, reason: 'cooldown', message: `An identical publish (same tool and arguments) from this account ${wait}` };
    }
    const counted = attempts.filter((a) => now - a.at < OUTSIDE_PUBLISH_WINDOW_MS);
    if (counted.length >= OUTSIDE_PUBLISH_HOURLY_LIMIT) {
      return {
        ok: false, reason: 'limit',
        message: `This account has used, or has in progress, its ${OUTSIDE_PUBLISH_HOURLY_LIMIT} direct publishes from outside agents for the last hour (all of its API keys together). Nothing was published. Try again in about ${minutes(counted[0].at + OUTSIDE_PUBLISH_WINDOW_MS - now)} minutes.`,
      };
    }
    const ticket: Attempt = { at: now, fingerprint, blockedUntil: Infinity };
    this.accounts.set(account, [...attempts, ticket]);
    return { ok: true, ticket };
  }

  /** The attempt ended and something went, or may have gone, out: it keeps counting, and a repeat is refused for `holdMs` from now. */
  settle(ticket: Attempt, holdMs: number): void {
    ticket.blockedUntil = this.clock() + holdMs;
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
    const now = this.clock();
    return this.recent(account, now).filter((a) => now - a.at < OUTSIDE_PUBLISH_WINDOW_MS).length;
  }

  private recent(account: string, now: number): Attempt[] {
    const attempts = (this.accounts.get(account) ?? []).filter((a) => now - a.at < OUTSIDE_PUBLISH_WINDOW_MS || now < a.blockedUntil);
    if (attempts.length) this.accounts.set(account, attempts);
    else this.accounts.delete(account);
    return attempts;
  }
}

export const outsidePublishLimiter = new OutsidePublishLimiter();

export interface OutsidePublishDeps {
  /** Absent: the stored key record is read. */
  keyStillHoldsScope?: KeyStillHoldsScope;
  limiter: OutsidePublishLimiter;
}

const defaultDeps: OutsidePublishDeps = { limiter: outsidePublishLimiter };

/** The same value for the same arguments, whatever order their keys came in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The argument names a tool's schema declares, each with its default if the schema states one. */
export type DeclaredArguments = Record<string, { default?: unknown } | undefined>;

/**
 * What makes two publish calls "the same": the tool and the arguments it declares. Text is compared trimmed, and an argument that is
 * absent, empty, equal to its declared default or not part of the tool's schema makes no difference, so a retry that only differs in those
 * is still a retry.
 */
function fingerprintOf(tool: string, args: any, declared: DeclaredArguments): string {
  const meant: Record<string, unknown> = {};
  for (const name of Object.keys(declared)) {
    const value = typeof args?.[name] === 'string' ? args[name].trim() : args?.[name];
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
    if (value === declared[name]?.default) continue;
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

/** Admits an external caller's publish or rollback, or throws the refusal to answer it with. */
export function admitOutsidePublish(
  tool: string,
  args: any,
  context: any,
  declared: DeclaredArguments,
  deps: OutsidePublishDeps = defaultDeps,
): AdmittedPublish {
  const userId: string = context?.userId;
  const apiKeyId: string = context?.apiKeyId;
  const rollback = liveAction(tool, args) === 'rollback';
  const log = (outcome: string) => console.log(`[mcp_publish] ${JSON.stringify({
    tool, outcome, userId, apiKeyId, authMethod: context?.authMethod, ...targetOf(args),
    usedThisHour: userId ? deps.limiter.used(userId) : 0,
  })}`);
  const refuse = (outcome: string, message: string): never => {
    log(outcome);
    throw new Error(message);
  };

  const what = rollback ? 'rolling a publish back' : 'publishing';
  const nothing = rollback ? 'Nothing was changed.' : 'Nothing was published.';
  const preview = tool.startsWith('emma_publish_') ? ' A preview (without publish: true) still works.' : '';
  if (context?.authMethod !== 'api_key' || !apiKeyId || !userId) {
    refuse('refused_not_api_key', `${tool} was not run: ${what} from an outside agent needs an AgentWeb API key that holds the '${API_KEY_SCOPE_CONTENT_PUBLISH}' scope. A signed-in (OAuth) connection cannot ${rollback ? 'do that' : 'publish'}. ${nothing}${preview}`);
  }
  if (!(context.apiKeyScopes ?? []).includes(API_KEY_SCOPE_CONTENT_PUBLISH)) {
    refuse('refused_scope', `${tool} was not run: this API key does not hold the '${API_KEY_SCOPE_CONTENT_PUBLISH}' scope. The account owner grants it by creating a key with that scope (see https://api.agentweb.pro/skill.md). ${nothing}${preview}`);
  }

  let ticket: Attempt | undefined;
  if (!rollback) {
    const reservation = deps.limiter.reserve(userId, fingerprintOf(tool, args, declared));
    if (reservation.ok === false) refuse(`refused_${reservation.reason}`, `${tool} was not run. ${reservation.message}`);
    ticket = (reservation as Extract<Reservation, { ok: true }>).ticket;
  }
  const release = () => { if (ticket) deps.limiter.release(userId, ticket); };
  const settle = (holdMs: number) => { if (ticket) deps.limiter.settle(ticket, holdMs); };

  /** Set once the handler has passed the last check and is about to write. */
  let writing = false;
  const assertPublishStillAuthorized = async () => {
    const withdrawn = await outsideKeyWithdrawn(tool, userId, apiKeyId, deps.keyStillHoldsScope);
    if (!withdrawn) writing = true;
    return withdrawn;
  };

  return {
    context: { ...context, sessionId: undefined, outsidePublishKeyId: apiKeyId, assertPublishStillAuthorized },
    run: async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        const result = await work();
        const answer: any = answerOf(result);
        if (!writing && (answer?.published === false || answer?.success === false || (result as any)?.isError === true)) {
          release();
          log('not_published');
        } else {
          settle(OUTSIDE_PUBLISH_COOLDOWN_MS);
          const done = answer?.published === true || answer?.success === true || answer?.reverted === true;
          log(!done ? 'unconfirmed' : rollback ? 'rolled_back' : 'published');
        }
        return result;
      } catch (error) {
        const timedOut = error instanceof SelfCallTimeoutError;
        if (writing ? refusedBeforeWriting(error) : !timedOut) {
          release();
          log('not_published');
        } else {
          // The route may still be working on a write we stopped waiting for: no repeat for as long as the attempt counts.
          settle(writing && timedOut ? OUTSIDE_PUBLISH_WINDOW_MS : OUTSIDE_PUBLISH_COOLDOWN_MS);
          log('unconfirmed');
        }
        if (writing && timedOut) {
          throw new Error(`${tool}: AgentWeb stopped waiting before the ${rollback ? 'rollback' : 'publish'} finished. It may still be going out. Do not send it again; check the account or page first.`);
        }
        throw error;
      }
    },
  };
}
