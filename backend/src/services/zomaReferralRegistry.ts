/**
 * ENG-3132 slice A — Zoma referral-code registry.
 *
 * ENG-2906 records a free-form `ref` label on the referred user (`signupRef`). That label proves
 * nothing about WHO referred them: anyone can type `?ref=anything`, and the same field carries
 * marketing channels (`hn`, `linkedin`). This registry is the missing half: a code only earns a
 * referrer money if it is registered here and active. Unregistered refs stay analytics-only.
 *
 * DATA-PLANE: one new table `${prefix}AW-ZomaReferralCodes`, PK `code` (S), no sort key, no GSI
 * (defined in scripts/create-tables.ts). One item per code. A referrer may own several codes.
 *
 * Dark: nothing calls this until a later slice wires accrual behind ZOMA_REFERRAL_ENABLED. The
 * store is an interface so the accrual code and its tests never need a real table. The table is NOT
 * in ensureCriticalTables (money data, created deliberately): create it before enabling the flag.
 * Accrual must also reject self-referral (record.userId === the referred user) and keep payeeName
 * out of logs and PostHog.
 */
import AWS from 'aws-sdk';
import { TABLE_PREFIX } from '../config/constants';
import { REF_PATTERN, validateRef } from './journeyAttribution';
import { classifyAcquisitionSource } from './zomaChannelAttribution';

export const ZOMA_REFERRAL_CODES_TABLE = `${TABLE_PREFIX}AW-ZomaReferralCodes`;

// ---------------------------------------------------------------------------------------------
// Config (env-driven, like ZOMA_BILLING_*; nothing here reads Stripe prices)
// ---------------------------------------------------------------------------------------------

export interface ZomaReferralConfig {
  enabled: boolean;
  /** Default commission in basis points (20% = 2000). A code may override it. */
  percentBps: number;
  /** How many commissionable invoices per referred user earn commission. */
  months: number;
}

export const DEFAULT_REFERRAL_PERCENT_BPS = 2000;
export const DEFAULT_REFERRAL_MONTHS = 3;

const PERCENT_FORMAT = /^\d{1,3}(\.\d{1,2})?$/;

/** Percent as a plain decimal with at most 2 decimals, 0 < p <= 100, returned as basis points. */
export function parsePercentToBps(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text || !PERCENT_FORMAT.test(text)) return undefined;
  const n = Number(text);
  return n > 0 && n <= 100 ? Math.round(n * 100) : undefined;
}

/**
 * A variable that is set but unusable (`15%`, `1,5`, `0`, `0x14`) must never quietly pay the default:
 * that is an overpay or underpay nobody chose. The program turns itself off and says why, so the
 * mistake is visible instead of silent. An unset variable uses the default.
 */
export function getZomaReferralConfig(env: NodeJS.ProcessEnv = process.env): ZomaReferralConfig {
  const percentRaw = env.ZOMA_REFERRAL_PERCENT?.trim();
  const monthsRaw = env.ZOMA_REFERRAL_MONTHS?.trim();
  const percentBps = percentRaw ? parsePercentToBps(percentRaw) : DEFAULT_REFERRAL_PERCENT_BPS;
  const months = monthsRaw ? (/^\d{1,2}$/.test(monthsRaw) ? Number(monthsRaw) : NaN) : DEFAULT_REFERRAL_MONTHS;
  const monthsOk = Number.isInteger(months) && months >= 1 && months <= 12;
  const invalid = percentBps === undefined || !monthsOk;
  if (invalid && env.ZOMA_REFERRAL_ENABLED === 'true') {
    console.error('[zoma-referral] ZOMA_REFERRAL_PERCENT or ZOMA_REFERRAL_MONTHS is set but invalid; referral commissions are OFF until it is fixed.');
  }
  return {
    enabled: env.ZOMA_REFERRAL_ENABLED === 'true' && !invalid,
    percentBps: percentBps ?? DEFAULT_REFERRAL_PERCENT_BPS,
    months: monthsOk ? months : DEFAULT_REFERRAL_MONTHS,
  };
}

// ---------------------------------------------------------------------------------------------
// Code rules
// ---------------------------------------------------------------------------------------------

export const MIN_CODE_LENGTH = 4;

/**
 * Words that mean something elsewhere in the `ref` namespace or the product. `constructor` and
 * `__proto__` are the two valid refs that name an Object.prototype member: refused here by name, so
 * the rule does not depend on how the channel classifier treats them.
 */
const RESERVED_CODES: ReadonlySet<string> = new Set([
  'direct', 'other', 'unknown', 'none', 'null', 'undefined', 'test', 'admin', 'agentweb', 'emma', 'zoma', 'mcp', 'api',
  'constructor', '__proto__',
]);

export type CodeProblem = 'invalid' | 'too_short' | 'reserved';

/**
 * A code must be a valid `ref` (lowercase [a-z0-9_-], 1–64), at least MIN_CODE_LENGTH long, and must
 * not collide with a launch-channel alias: `classifyAcquisitionSource` would file such a signup under
 * that channel, so the referral and the channel report would disagree.
 */
export function validateReferralCode(raw: unknown): { ok: true; code: string } | { ok: false; reason: CodeProblem } {
  const code = validateRef(raw);
  if (!code) return { ok: false, reason: 'invalid' };
  if (code.length < MIN_CODE_LENGTH) return { ok: false, reason: 'too_short' };
  if (RESERVED_CODES.has(code) || classifyAcquisitionSource({ ref: code }) !== 'direct') return { ok: false, reason: 'reserved' };
  return { ok: true, code };
}

// ---------------------------------------------------------------------------------------------
// Records and store
// ---------------------------------------------------------------------------------------------

export type ZomaReferralCodeStatus = 'active' | 'revoked';

export interface ZomaReferralCode {
  code: string;
  /** Stable id of the person/partner being paid. Several codes can share one referrerId. */
  referrerId: string;
  /** Display name for the payout report. Admin-only; never sent to PostHog or logs. */
  payeeName: string;
  /** Linked AgentWeb user, when the referrer has an account. Optional: partners may not. */
  userId?: string;
  /** Per-referrer override of the default commission, in basis points. */
  percentBps?: number;
  status: ZomaReferralCodeStatus;
  createdAt: string;
  createdBy: string;
  revokedAt?: string;
}

export interface ZomaReferralStore {
  /** False when the code already exists (codes are never overwritten, even a revoked one). */
  create(record: ZomaReferralCode): Promise<boolean>;
  get(code: string): Promise<ZomaReferralCode | null>;
  /** Idempotent. False only when the code does not exist. */
  revoke(code: string, nowIso: string): Promise<boolean>;
}

const isConditionFailure = (error: unknown) => (error as { code?: string })?.code === 'ConditionalCheckFailedException';

export class DynamoZomaReferralStore implements ZomaReferralStore {
  constructor(
    private readonly db: Pick<AWS.DynamoDB.DocumentClient, 'put' | 'get' | 'update'> = new AWS.DynamoDB.DocumentClient({
      region: process.env.AWS_REGION || 'us-west-2',
    }),
    private readonly table: string = ZOMA_REFERRAL_CODES_TABLE,
  ) {}

  async create(record: ZomaReferralCode): Promise<boolean> {
    try {
      await this.db.put({ TableName: this.table, Item: record, ConditionExpression: 'attribute_not_exists(#code)', ExpressionAttributeNames: { '#code': 'code' } }).promise();
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async get(code: string): Promise<ZomaReferralCode | null> {
    const r = await this.db.get({ TableName: this.table, Key: { code }, ConsistentRead: true }).promise();
    return (r.Item as ZomaReferralCode | undefined) ?? null;
  }

  async revoke(code: string, nowIso: string): Promise<boolean> {
    try {
      await this.db.update({
        TableName: this.table,
        Key: { code },
        // if_not_exists keeps the ORIGINAL revocation time on a repeat call.
        UpdateExpression: 'SET #status = :revoked, revokedAt = if_not_exists(revokedAt, :now)',
        ConditionExpression: 'attribute_exists(#code)',
        ExpressionAttributeNames: { '#status': 'status', '#code': 'code' },
        ExpressionAttributeValues: { ':revoked': 'revoked', ':now': nowIso },
      }).promise();
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }
}

let defaultStore: ZomaReferralStore | undefined;
/** Lazily built so importing this module never opens a DynamoDB client. */
export function getZomaReferralStore(): ZomaReferralStore {
  return (defaultStore ??= new DynamoZomaReferralStore());
}

// ---------------------------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------------------------

export interface CreateReferralCodeInput {
  code: unknown;
  referrerId: unknown;
  payeeName: unknown;
  createdBy: string;
  userId?: string;
  percentBps?: number;
}

export type CreateReferralCodeResult =
  | { status: 'created'; record: ZomaReferralCode }
  | { status: 'exists' }
  | { status: 'invalid'; field: 'code' | 'referrerId' | 'payeeName' | 'percentBps' | 'userId'; reason: string };

export async function createReferralCode(
  input: CreateReferralCodeInput,
  store: ZomaReferralStore = getZomaReferralStore(),
  now: () => Date = () => new Date(),
): Promise<CreateReferralCodeResult> {
  const code = validateReferralCode(input.code);
  if (!code.ok) return { status: 'invalid', field: 'code', reason: code.reason };
  // Same grammar as a ref on purpose: one simple lowercase slug for every identifier in the program.
  const referrerId = typeof input.referrerId === 'string' && REF_PATTERN.test(input.referrerId) ? input.referrerId : undefined;
  if (!referrerId) return { status: 'invalid', field: 'referrerId', reason: 'invalid' };
  const payeeName = typeof input.payeeName === 'string' ? input.payeeName.trim() : '';
  if (!payeeName || payeeName.length > 120) return { status: 'invalid', field: 'payeeName', reason: 'invalid' };
  if (input.userId !== undefined && !(typeof input.userId === 'string' && input.userId.length >= 1 && input.userId.length <= 128)) {
    return { status: 'invalid', field: 'userId', reason: 'invalid' };
  }
  if (input.percentBps !== undefined && !(Number.isInteger(input.percentBps) && input.percentBps >= 1 && input.percentBps <= 10000)) {
    return { status: 'invalid', field: 'percentBps', reason: 'invalid' };
  }
  const record: ZomaReferralCode = {
    code: code.code,
    referrerId,
    payeeName,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.percentBps !== undefined ? { percentBps: input.percentBps } : {}),
    status: 'active',
    createdAt: now().toISOString(),
    createdBy: input.createdBy,
  };
  return (await store.create(record)) ? { status: 'created', record } : { status: 'exists' };
}

export const revokeReferralCode = (code: string, store: ZomaReferralStore = getZomaReferralStore(), now: () => Date = () => new Date()) =>
  store.revoke(code, now().toISOString());

export type ResolvedReferrer =
  | { kind: 'none' }
  | { kind: 'revoked'; record: ZomaReferralCode }
  | { kind: 'active'; record: ZomaReferralCode };

/**
 * Turn a `signupRef` into a referrer. Only a registered ACTIVE code earns commission. A malformed or
 * unregistered ref is `none` (it is just a channel label); a revoked one is reported separately so
 * the accrual slice can log it. Throws when the store is unreachable: the caller must not mistake an
 * outage for "not a referral" and drop a commission (the reconcile job exists for retries).
 */
export async function resolveReferrer(ref: unknown, store: ZomaReferralStore = getZomaReferralStore()): Promise<ResolvedReferrer> {
  const code = validateRef(ref);
  if (!code) return { kind: 'none' };
  const record = await store.get(code);
  // Re-check the rules on read: a channel alias added after the code was created must not leave a
  // signup filed under a marketing channel while the referrer is still paid for it.
  if (!record || !validateReferralCode(record.code).ok) return { kind: 'none' };
  return { kind: record.status === 'active' ? 'active' : 'revoked', record };
}

/**
 * Does this code earn on this invoice? `signupAt` is when the referred user signed up, `paidAt` when the
 * invoice was paid (ISO strings).
 *  - A code only earns for signups at or after it was registered: registering `launch2026` later must not
 *    retroactively pay for everyone who once arrived with that free-form ref.
 *  - Revoking stops FUTURE accrual: an invoice paid before `revokedAt` still earns, so a webhook retry or
 *    reconcile run for an already-paid invoice is not lost. An invoice paid at or after it earns nothing.
 */
export function referralEarns(record: Pick<ZomaReferralCode, 'createdAt' | 'revokedAt'>, when: { signupAt: string; paidAt: string }): boolean {
  const signup = Date.parse(when.signupAt);
  const paid = Date.parse(when.paidAt);
  const created = Date.parse(record.createdAt);
  if (![signup, paid, created].every(Number.isFinite)) return false;
  if (signup < created) return false;
  if (record.revokedAt === undefined) return true;
  const revoked = Date.parse(record.revokedAt);
  return Number.isFinite(revoked) && paid < revoked;
}
