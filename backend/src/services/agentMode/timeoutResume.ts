/**
 * ENG-3394: plan-free automatic continuation of a portal /generate turn that ran out of time.
 *
 * When an opted-in org's interactive turn hits its soft time budget (truncatedByTimeBudget) or the
 * whole-turn hard cap, and it made real progress on an enumerable request with items still left, the
 * server continues it itself instead of asking the customer to reply "continue".
 *
 * State lives in two places only:
 *  - the session's incrementally persisted history (ENG-473): what ran, what it returned;
 *  - one additive attribute on the existing AW-ChatSessions item, `timeoutResume` (no table, no
 *    index, no backfill): the chain id, the claimed round, and a ledger of write targets. Every write
 *    from the initial turn through every resume claims its target in that ledger with a conditional
 *    update before dispatch, so a repeat (including a paraphrased create, an edit of the same object,
 *    a send to the same recipient) is refused across workers, and a target whose outcome is unknown
 *    stops the chain and asks the user.
 *
 * This file is pure: no IO. The store, the dispatch guard and the round orchestrator are separate.
 */
import { createHash } from 'crypto';
import { isReadOnlyToolName } from '../../utils/toolWriteClassification';
import { MEDIA_GEN_TOOLS, stableStringify } from './core/toolDispatch';

export const TIMEOUT_RESUME_ATTRIBUTE = 'timeoutResume';
/** The existing server marker: the portal renders it as a divider, never as a user bubble. */
export const TIMEOUT_RESUME_MESSAGE_KIND = 'auto-continuation';
export const TIMEOUT_RESUME_MAX_ROUNDS = 100;
/** An intent not touched for this long no longer counts as a running chain. */
export const TIMEOUT_RESUME_LIVE_MS = 30 * 60 * 1000;
const MAX_LEDGER_ENTRIES = 200;

type Env = Record<string, string | undefined>;

export type WriteStatus = 'p' | 'd' | 'u'; // pending (claimed, not settled) | done | unknown outcome
export type WriteKind = 'create' | 'edit' | 'send';

export interface WriteEntry {
  s: WriteStatus;
  /** tool name */
  t: string;
  k: WriteKind;
  /** normalized target entities: identity words (create), recipients (send), object ids (edit) */
  e: string[];
  /** round that claimed it */
  r: number;
  /** id the tool returned, when it returned one */
  id?: string;
}

export interface TimeoutResumeIntent {
  chainId: string;
  round: number;
  status: 'active' | 'stopped';
  /** epoch ms the chain's root turn started (its user message is saved at or after this) */
  rootAt: number;
  startedAt: number;
  updatedAt: number;
  /** optimistic version, bumped by every ledger write */
  v: number;
  /** session-limit spend counter (micro-USD) when the chain was armed, for spend logging */
  spend0?: number;
  stopReason?: string;
  /** set when a write could not be resolved to a target: the chain cannot be resumed safely */
  tainted?: boolean;
  writes?: Record<string, WriteEntry>;
}

export interface OrgLike {
  portalTimeoutResumeEnabled?: unknown;
}

/** Org opt-in, default off. `PORTAL_TIMEOUT_RESUME=off|false|0` is a global kill switch. */
export function isTimeoutResumeEnabledForOrg(org: OrgLike | null | undefined, env: Env = process.env): boolean {
  const flag = (env.PORTAL_TIMEOUT_RESUME ?? '').trim().toLowerCase();
  if (flag === 'off' || flag === 'false' || flag === '0') return false;
  return org?.portalTimeoutResumeEnabled === true;
}

export function isTimeoutResumeIntentLive(intent: TimeoutResumeIntent | null | undefined, now: number): boolean {
  return !!intent && intent.status === 'active' && typeof intent.updatedAt === 'number' && now - intent.updatedAt < TIMEOUT_RESUME_LIVE_MS;
}

/**
 * Whether the session's tail (a dangling auto-continuation directive) belongs to a timeout-resume
 * chain, live or stopped. The media durability backstop must not pick it up and run a competing
 * media continuation over it.
 */
export function timeoutResumeOwnsTail(intent: TimeoutResumeIntent | null | undefined, messages: any[] | null | undefined): boolean {
  if (!intent || !Array.isArray(messages) || messages.length === 0) return false;
  const last = messages[messages.length - 1];
  if (last?.role !== 'user' || last?.metadata?.kind !== TIMEOUT_RESUME_MESSAGE_KIND) return false;
  return messageTime(last) >= intent.rootAt;
}

// ---------------------------------------------------------------------------------------------
// Tokens and request items

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'into', 'about',
  'is', 'are', 'be', 'this', 'that', 'these', 'those', 'it', 'its', 'my', 'our', 'your', 'me', 'us',
  'please', 'pls', 'called', 'named', 'titled', 'new', 'one', 'all',
]);

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Lowercased content words, emails kept whole, light plural folding. Order-free on purpose. */
export function contentTokens(text: unknown): string[] {
  if (typeof text !== 'string' && typeof text !== 'number') return [];
  const s = String(text).toLowerCase();
  const out = new Set<string>();
  const emails = s.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || [];
  emails.forEach((e) => out.add(e));
  const rest = emails.reduce((acc, e) => acc.split(e).join(' '), s);
  for (const raw of rest.split(/[^a-z0-9]+/)) {
    if (!raw || STOP_WORDS.has(raw)) continue;
    out.add(stem(raw));
  }
  return [...out];
}

const ITEM_LINE = /^\s*(?:\d{1,3}[.)]|[-*•])\s+(.+?)\s*$/;

/**
 * The ordered work items of a request: its numbered or bulleted lines (at least two). Null when the
 * request cannot be enumerated — there is then no clear unfinished work to continue.
 */
export function extractRequestItems(text: unknown): string[] | null {
  if (typeof text !== 'string') return null;
  const items = text.split(/\r?\n/).map((line) => line.match(ITEM_LINE)?.[1]).filter((v): v is string => !!v && v.length > 0);
  return items.length >= 2 ? items : null;
}

// ---------------------------------------------------------------------------------------------
// Write targets

/** Tools that only touch the session's own bookkeeping: never targets, never taint a chain. */
const EXEMPT_TOOLS = new Set([
  'ask_user_question', 'present_question_deck', 'wait_seconds', 'install_skills', 'set_work_plan_status',
]);
const SEND_TOOL = /(^|_)(send|email|message|reply|dm|invite|outreach|post|publish|tweet|notify|sms|call)(_|$)/;
const EDIT_TOOL = /^(update|edit|modify|set|patch|rename|delete|remove|archive|pause|resume|unpause|move|assign|change|enable|disable|toggle|mark|approve|reject|cancel|complete)(_|$)/;
const CREATE_TOOL = /^(create|add|new|make|build|schedule|upload|import|save|insert|register|write|draft|duplicate|clone|launch|start)(_|$)/;
const IDENTITY_FIELD = /^(name|title|subject|headline|label|display_?name|file_?name|filename|(campaign|list|page|post|ad|audience|segment|template|report|document|doc|file|folder|project|task|skill|schedule)_?(name|title))$/i;
const RECIPIENT_FIELD = /^(to|cc|email|emails|recipient|recipients|recipient_?emails?|lead_?emails?|phone|phone_?number|channel|channel_?id|thread_?id|conversation_?id|lead_?ids?|contact_?ids?|profile_?url|linkedin_?url|username|handle|user_?handle)$/i;
const ID_FIELD = /^(id|ids|.+_id|.+_ids|.+Id|.+Ids)$/;
const SCOPE_ID_FIELD = /^(user|session|org|organization|workspace|team|account|ad_?account|tenant|run)_?ids?$/i;

export type WriteTarget =
  | { kind: WriteKind; tool: string; entities: string[]; key: string }
  | { kind: 'unresolved'; tool: string }
  | { kind: 'read'; tool: string }
  | { kind: 'exempt'; tool: string };

function stringsOf(v: unknown): string[] {
  if (typeof v === 'string' || typeof v === 'number') return [String(v)];
  if (Array.isArray(v)) return v.flatMap((x) => (typeof x === 'string' || typeof x === 'number' ? [String(x)] : []));
  return [];
}

function fieldValues(args: any, field: RegExp, exclude?: RegExp): string[] {
  if (!args || typeof args !== 'object') return [];
  return Object.entries(args).flatMap(([k, v]) => (field.test(k) && !(exclude && exclude.test(k)) ? stringsOf(v) : []));
}

function hashKey(parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
}

/** Resolve a tool call to the target it acts on. Unresolved means "cannot say what this writes". */
export function resolveWriteTarget(tool: string, args: any): WriteTarget {
  if (EXEMPT_TOOLS.has(tool)) return { kind: 'exempt', tool };
  if (isReadOnlyToolName(tool)) return { kind: 'read', tool };
  if (MEDIA_GEN_TOOLS.has(tool)) return { kind: 'unresolved', tool };
  let kind: WriteKind | undefined;
  let entities: string[] = [];
  if (SEND_TOOL.test(tool)) {
    kind = 'send';
    entities = [...new Set(fieldValues(args, RECIPIENT_FIELD).map((v) => v.trim().toLowerCase()).filter(Boolean))];
  } else if (EDIT_TOOL.test(tool)) {
    kind = 'edit';
    entities = [...new Set(fieldValues(args, ID_FIELD, SCOPE_ID_FIELD).map((v) => v.trim()).filter(Boolean))];
  } else if (CREATE_TOOL.test(tool)) {
    kind = 'create';
    entities = [...new Set(fieldValues(args, IDENTITY_FIELD).flatMap(contentTokens))];
  }
  if (!kind || entities.length === 0) return { kind: 'unresolved', tool };
  const sorted = [...entities].sort();
  return { kind, tool, entities: sorted, key: hashKey([kind, tool, ...sorted]) };
}

function overlaps(kind: WriteKind, a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const bs = new Set(b);
  const shared = a.filter((x) => bs.has(x)).length;
  if (kind !== 'create') return shared > 0; // same recipient / same object id
  // A paraphrased create names the same thing with the same content words in any order.
  return shared / Math.min(a.length, b.length) >= 0.75 && shared / Math.max(a.length, b.length) >= 0.5;
}

/** An existing ledger entry the target repeats, if any. */
export function findWriteConflict(
  target: WriteTarget,
  writes: Record<string, WriteEntry> | undefined,
): { key: string; entry: WriteEntry } | null {
  if (target.kind !== 'create' && target.kind !== 'edit' && target.kind !== 'send') return null;
  for (const [key, entry] of Object.entries(writes || {})) {
    if (entry.t === target.tool && entry.k === target.kind && overlaps(target.kind, target.entities, entry.e)) return { key, entry };
  }
  return null;
}

export function ledgerIsFull(writes: Record<string, WriteEntry> | undefined): boolean {
  return Object.keys(writes || {}).length >= MAX_LEDGER_ENTRIES;
}

export function readCallKey(tool: string, args: any): string {
  return hashKey(['read', tool, stableStringify(args ?? {})]);
}

/** Common places a write tool reports the id of what it created or changed. */
export function extractResultId(result: any): string | undefined {
  const r = result && typeof result === 'object' ? result : undefined;
  if (!r) return undefined;
  const pools = [r, r.data, r.result].filter((x) => x && typeof x === 'object');
  for (const pool of pools) {
    if (typeof pool.id === 'string' || typeof pool.id === 'number') return String(pool.id);
    for (const [k, v] of Object.entries(pool)) {
      if (/(^|_)id$|Id$/.test(k) && !SCOPE_ID_FIELD.test(k) && (typeof v === 'string' || typeof v === 'number')) return String(v);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Progress from persisted history

function messageTime(m: any): number {
  const raw = m?.timestamp || m?.metadata?.timestamp;
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? t : NaN;
}

function isRealUserMessage(m: any): boolean {
  return m?.role === 'user' && m?.metadata?.kind !== TIMEOUT_RESUME_MESSAGE_KIND;
}

function parseArgs(raw: unknown): any {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try { return JSON.parse(raw); } catch { return undefined; }
}

function looksLikeToolError(content: unknown): boolean {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) return true;
  if (/^(err(or)?\b|failed\b)/i.test(text)) return true;
  try {
    const parsed = JSON.parse(text);
    return !!parsed && typeof parsed === 'object' && (parsed.error !== undefined || parsed.success === false);
  } catch {
    return false;
  }
}

export interface ChainProgress {
  originalRequest: string | null;
  items: string[] | null;
  userInputSinceRoot: boolean;
  completed: Array<{ index: number; text: string; tool: string; id?: string; round: number }>;
  remaining: Array<{ index: number; text: string }>;
  retrieved: Array<{ tool: string; excerpt: string }>;
  /** successful read call keys whose results were persisted before `ms` */
  readKeysBefore(ms: number): Set<string>;
  /** successful reads first made at or after `ms` */
  novelReadsSince(ms: number): number;
  completedInRound(round: number): number;
}

const EXCERPT_CHARS = 600;
const RETRIEVED_MAX = 12;

export function summarizeChainProgress(
  messages: any[] | null | undefined,
  intent: TimeoutResumeIntent | null | undefined,
  rootAtMs: number,
): ChainProgress {
  const list = Array.isArray(messages) ? messages : [];
  const sinceRoot = list.filter((m) => messageTime(m) >= rootAtMs);
  const realUsers = sinceRoot.filter(isRealUserMessage);
  const root = realUsers[0];
  const originalRequest = typeof root?.content === 'string' ? root.content : null;
  const items = extractRequestItems(originalRequest);

  // reads: tool_call id -> (tool, args) from assistant turns; results from tool messages
  const callsById = new Map<string, { tool: string; args: any }>();
  for (const m of sinceRoot) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (tc?.id && tc?.function?.name) callsById.set(tc.id, { tool: tc.function.name, args: parseArgs(tc.function.arguments) });
    }
  }
  const reads: Array<{ key: string; at: number; tool: string; content: string }> = [];
  for (const m of sinceRoot) {
    if (m?.role !== 'tool') continue;
    const call = callsById.get(m.tool_call_id);
    if (!call || call.args === undefined || !isReadOnlyToolName(call.tool)) continue;
    if (looksLikeToolError(m.content)) continue;
    reads.push({ key: readCallKey(call.tool, call.args), at: messageTime(m), tool: call.tool, content: String(m.content) });
  }

  // completed items: done ledger entries matched to items in order, each entry used once
  const done = Object.values(intent?.writes || {}).filter((w) => w.s === 'd');
  const completed: ChainProgress['completed'] = [];
  const matchedItem = new Set<number>();
  if (items) {
    const itemTokens = items.map((t) => new Set(contentTokens(t)));
    for (const entry of done) {
      const entities = entry.k === 'create' ? entry.e : entry.e.flatMap(contentTokens);
      let best = -1;
      let bestScore = 0;
      itemTokens.forEach((tokens, i) => {
        if (matchedItem.has(i)) return;
        const shared = entities.filter((x) => tokens.has(x)).length;
        const score = entities.length ? shared / entities.length : 0;
        if (score >= 0.75 && score > bestScore) { best = i; bestScore = score; }
      });
      if (best >= 0) {
        matchedItem.add(best);
        completed.push({ index: best + 1, text: items[best], tool: entry.t, id: entry.id, round: entry.r });
      }
    }
    completed.sort((a, b) => a.index - b.index);
  }
  const remaining = items ? items.map((text, i) => ({ index: i + 1, text })).filter((it) => !matchedItem.has(it.index - 1)) : [];

  const retrieved: ChainProgress['retrieved'] = [];
  const seen = new Set<string>();
  for (const r of reads) {
    if (seen.has(r.key) || retrieved.length >= RETRIEVED_MAX) continue;
    seen.add(r.key);
    retrieved.push({ tool: r.tool, excerpt: r.content.length > EXCERPT_CHARS ? `${r.content.slice(0, EXCERPT_CHARS)}…` : r.content });
  }

  return {
    originalRequest,
    items,
    userInputSinceRoot: realUsers.length > 1,
    completed,
    remaining,
    retrieved,
    readKeysBefore: (ms) => new Set(reads.filter((r) => r.at < ms).map((r) => r.key)),
    novelReadsSince: (ms) => {
      const before = new Set(reads.filter((r) => r.at < ms).map((r) => r.key));
      return new Set(reads.filter((r) => r.at >= ms && !before.has(r.key)).map((r) => r.key)).size;
    },
    completedInRound: (round) => completed.filter((c) => c.round === round).length,
  };
}

// ---------------------------------------------------------------------------------------------
// The handoff directive (model-facing, persisted with the hidden auto-continuation marker)

export function buildHandoffDirective(progress: ChainProgress): string {
  const lines: string[] = [
    '[SYSTEM] This is an automatic continuation, not a message from the user. The previous turn reached its time limit before finishing. Continue the ORIGINAL request below from where it stopped.',
    '',
    'Original request:',
    '"""',
    progress.originalRequest ?? '',
    '"""',
  ];
  if (progress.completed.length) {
    lines.push('', 'Already completed — do NOT repeat, re-create, re-edit or re-send any of these:');
    for (const c of progress.completed) lines.push(`${c.index}. ${c.text} — ${c.tool}${c.id ? ` id ${c.id}` : ''}`);
  }
  if (progress.retrieved.length) {
    lines.push('', 'Data already retrieved — reuse it; do NOT call these reads again:');
    for (const r of progress.retrieved) lines.push(`- ${r.tool}: ${r.excerpt}`);
  }
  lines.push('', 'Remaining items, in order:');
  for (const r of progress.remaining) lines.push(`${r.index}. ${r.text}`);
  const next = progress.remaining[0];
  lines.push(
    '',
    `${next ? `Start with item ${next.index}. ` : ''}Work through the remaining items in order. If an item's target is unclear, or a step needs the user's input or approval, stop and ask the user instead of guessing. Do not ask the user to reply "continue".`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// The stop ladder

const QUESTION_TOOLS = new Set(['ask_user_question', 'present_question_deck']);

/** The round handed control back to the user: a question, an approval, or a closing question. */
export function responseAsksUser(response: any): boolean {
  if (!response) return false;
  if (response.pendingApprovalDeck) return true;
  const calls: any[] = Array.isArray(response.toolCalls) ? response.toolCalls : [];
  if (calls.some((tc) => QUESTION_TOOLS.has(tc?.name) || tc?.result?.requiresApproval === true || tc?.result?.halt === true || tc?.result?.awaitingApproval === true)) return true;
  const kind = response.workPlanTurnDisposition?.kind;
  if (typeof kind === 'string' && /input|question|approval/i.test(kind)) return true;
  const text = typeof response.content === 'string' ? response.content.trim() : '';
  const lastLine = text.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean).pop() || '';
  return lastLine.endsWith('?');
}

export interface DecideNextRoundInput {
  enabled: boolean;
  /** the round that just finished */
  round: number;
  timeout: 'soft' | 'hard' | null;
  cancelled: boolean;
  userInputSinceRoot: boolean;
  pausedBySessionLimit: boolean;
  asksUser: boolean;
  intent: 'ok' | 'missing' | 'superseded' | 'stopped';
  tainted: boolean;
  itemsKnown: boolean;
  remaining: number;
  novelProgress: boolean;
  creditsAllowed: boolean;
  errored: boolean;
}

export type StopReason =
  | 'disabled' | 'unknown_state' | 'user_input' | 'cancelled' | 'session_limit' | 'question_or_approval'
  | 'unresolved_target' | 'done' | 'not_timed_out' | 'no_progress' | 'fuse' | 'org_credits' | 'error'
  | 'busy' | 'other_scheduler';

export type RoundDecision = { action: 'continue' } | { action: 'stop'; reason: StopReason };

export function decideNextRound(i: DecideNextRoundInput): RoundDecision {
  const stop = (reason: StopReason): RoundDecision => ({ action: 'stop', reason });
  if (!i.enabled) return stop('disabled');
  if (i.intent !== 'ok') return stop('unknown_state');
  if (i.errored) return stop('error');
  if (i.userInputSinceRoot) return stop('user_input');
  if (i.cancelled) return stop('cancelled');
  if (i.pausedBySessionLimit) return stop('session_limit');
  if (i.asksUser) return stop('question_or_approval');
  if (i.tainted) return stop('unresolved_target');
  if (!i.itemsKnown) return stop('unknown_state');
  if (i.remaining === 0) return stop('done');
  if (i.timeout === null) return stop('not_timed_out');
  if (!i.novelProgress) return stop('no_progress');
  if (i.round >= TIMEOUT_RESUME_MAX_ROUNDS) return stop('fuse');
  if (!i.creditsAllowed) return stop('org_credits');
  return { action: 'continue' };
}
