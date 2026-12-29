/**
 * AgentSuite spend/publish approval gate (ENG-3297, scope ENG-2782 §3).
 *
 * In AgentSuite customer channels, any spend or publish action is posted as a
 * draft with Approve/Reject buttons. One approval covers a whole TASK (every
 * tool call tagged with that task id and the same action class) until it
 * expires — not one action at a time.
 *
 * Persistence is injected via `ApprovalStore`. The default is in-process only;
 * a durable store would be a new table and is held at the pre-merge database
 * gate (Requires: Me). The audit trail reuses the existing structured-log
 * pattern (`recordAdminAudit`, ENG-721) — append-only, no new table.
 *
 * Button text is placeholder; final wording is out of scope (Requires: Me).
 */

import { createHash, randomUUID } from 'crypto';
import { recordAdminAudit } from './adminAuditLog';

export type ApprovalActionClass = 'spend' | 'publish';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

export const DEFAULT_APPROVAL_TTL_MS = 8 * 60 * 60 * 1000;

export interface ApprovalRecord {
  approvalId: string;
  taskId: string;
  requestedBy: string;
  actionClass: ApprovalActionClass;
  payloadHash: string;
  channelId: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  decidedBy?: string;
  decidedAt?: number;
}

export interface ApprovalStore {
  get(approvalId: string): Promise<ApprovalRecord | undefined>;
  put(record: ApprovalRecord): Promise<void>;
  listByTask(taskId: string): Promise<ApprovalRecord[]>;
}

export type AuditSink = (event: { action: string; actorUserId: string; [k: string]: unknown }) => void;

export interface ApprovalDeps {
  store: ApprovalStore;
  now?: () => number;
  audit?: AuditSink;
  newId?: () => string;
}

/** Stable hash of a payload: key order does not change the hash. */
export function hashApprovalPayload(payload: unknown): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') {
      return Object.keys(v as Record<string, unknown>).sort()
        .reduce((acc, k) => { acc[k] = canon((v as Record<string, unknown>)[k]); return acc; }, {} as Record<string, unknown>);
    }
    return v;
  };
  return createHash('sha256').update(JSON.stringify(canon(payload) ?? null)).digest('hex');
}

export function createInMemoryApprovalStore(): ApprovalStore {
  const m = new Map<string, ApprovalRecord>();
  return {
    async get(id) { const r = m.get(id); return r ? { ...r } : undefined; },
    async put(r) { m.set(r.approvalId, { ...r }); },
    async listByTask(taskId) { return [...m.values()].filter((r) => r.taskId === taskId).map((r) => ({ ...r })); },
  };
}

function auditOf(deps: ApprovalDeps): AuditSink {
  return deps.audit ?? ((e) => recordAdminAudit({ ...e, action: `agentsuite_approval_${e.action}` }));
}

export interface RequestApprovalInput {
  taskId: string;
  requestedBy: string;
  actionClass: ApprovalActionClass;
  payload: unknown;
  channelId: string;
  ttlMs?: number;
}

export async function requestApproval(input: RequestApprovalInput, deps: ApprovalDeps): Promise<ApprovalRecord> {
  for (const k of ['taskId', 'requestedBy', 'channelId'] as const) {
    if (!input[k] || !String(input[k]).trim()) throw new Error(`approval request requires ${k}`);
  }
  if (input.actionClass !== 'spend' && input.actionClass !== 'publish') throw new Error('invalid actionClass');
  const now = (deps.now ?? Date.now)();
  const record: ApprovalRecord = {
    approvalId: (deps.newId ?? randomUUID)(),
    taskId: input.taskId,
    requestedBy: input.requestedBy,
    actionClass: input.actionClass,
    payloadHash: hashApprovalPayload(input.payload),
    channelId: input.channelId,
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS),
    status: 'pending',
  };
  await deps.store.put(record);
  auditOf(deps)({ action: 'requested', actorUserId: input.requestedBy, approvalId: record.approvalId, taskId: record.taskId, actionClass: record.actionClass, payloadHash: record.payloadHash, channelId: record.channelId });
  return record;
}

export type DecisionResult =
  | { ok: true; record: ApprovalRecord }
  | { ok: false; reason: 'not_found' | 'already_decided' | 'expired' };

export async function decideApproval(
  approvalId: string, decision: 'approve' | 'reject', decidedBy: string, deps: ApprovalDeps,
): Promise<DecisionResult> {
  const now = (deps.now ?? Date.now)();
  const rec = await deps.store.get(approvalId);
  if (!rec) return { ok: false, reason: 'not_found' };
  if (rec.status !== 'pending') return { ok: false, reason: 'already_decided' };
  if (now >= rec.expiresAt) return { ok: false, reason: 'expired' };
  const updated: ApprovalRecord = { ...rec, status: decision === 'approve' ? 'approved' : 'rejected', decidedBy, decidedAt: now };
  await deps.store.put(updated);
  auditOf(deps)({ action: decision === 'approve' ? 'approved' : 'rejected', actorUserId: decidedBy, approvalId, taskId: rec.taskId, actionClass: rec.actionClass });
  return { ok: true, record: updated };
}

export type AuthorizeResult =
  | { allowed: true; approvalId: string }
  | { allowed: false; reason: 'no_approval' | 'rejected' | 'expired' };

/**
 * Task-scoped check: an unexpired approved record for this task and action
 * class covers the call, whatever the individual payload. A different action
 * class needs its own approval. A rejection ends every approval given before it
 * (ENG-3823): the last answer counts, and on equal times the rejection.
 */
export async function authorizeTaskAction(
  call: { taskId: string; actionClass: ApprovalActionClass; actorUserId: string; payload?: unknown },
  deps: ApprovalDeps,
): Promise<AuthorizeResult> {
  const now = (deps.now ?? Date.now)();
  const recs = (await deps.store.listByTask(call.taskId)).filter((r) => r.actionClass === call.actionClass);
  const lastRejection = Math.max(-Infinity, ...recs.filter((r) => r.status === 'rejected').map((r) => r.decidedAt ?? Infinity));
  const approvals = recs.filter((r) => r.status === 'approved' && (r.decidedAt ?? -Infinity) > lastRejection);
  const live = approvals.find((r) => now < r.expiresAt);
  if (live) {
    auditOf(deps)({ action: 'executed', actorUserId: call.actorUserId, approvalId: live.approvalId, taskId: call.taskId, actionClass: call.actionClass, payloadHash: hashApprovalPayload(call.payload) });
    return { allowed: true, approvalId: live.approvalId };
  }
  if (approvals.length) return { allowed: false, reason: 'expired' };
  if (recs.some((r) => r.status === 'rejected')) return { allowed: false, reason: 'rejected' };
  return { allowed: false, reason: 'no_approval' };
}

export const APPROVE_ACTION_ID = 'agentsuite_approval_approve';
export const REJECT_ACTION_ID = 'agentsuite_approval_reject';

/** Block Kit draft message with Approve/Reject buttons. Placeholder text. */
export function buildApprovalRequestBlocks(record: ApprovalRecord, summary: string): Record<string, unknown>[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `[Draft — ${record.actionClass}] ${summary}` } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `Task ${record.taskId} · expires <!date^${Math.floor(record.expiresAt / 1000)}^{date_short_pretty} {time}|${new Date(record.expiresAt).toISOString()}>` }] },
    {
      type: 'actions',
      block_id: `approval:${record.approvalId}`,
      elements: [
        { type: 'button', action_id: APPROVE_ACTION_ID, style: 'primary', value: record.approvalId, text: { type: 'plain_text', text: 'Approve' } },
        { type: 'button', action_id: REJECT_ACTION_ID, style: 'danger', value: record.approvalId, text: { type: 'plain_text', text: 'Reject' } },
      ],
    },
  ];
}

/** Block Kit replacement once decided (buttons removed). */
export function buildApprovalDecisionBlocks(record: ApprovalRecord): Record<string, unknown>[] {
  const verb = record.status === 'approved' ? 'Approved' : record.status === 'rejected' ? 'Rejected' : 'Pending';
  return [{ type: 'section', text: { type: 'mrkdwn', text: `${verb} by <@${record.decidedBy ?? 'unknown'}> — task ${record.taskId} (${record.actionClass})` } }];
}
