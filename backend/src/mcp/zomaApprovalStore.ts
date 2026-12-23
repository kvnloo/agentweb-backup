/**
 * Databricks stage 2, "Approve makes the change": the previewed call a Databricks agent asked for, kept for 15 minutes
 * so that the user's Approve click can make the change itself (no code for the user to carry back to the chat).
 *
 * DATA-PLANE (Harsha approved 2026-12-21): one new item kind in the existing `${prefix}AW-ZomaDeviceAuth` table
 * (zomaDeviceStore.ts), no new table, index or attribute type:
 *   approval#<sha256(preview_token)>  { userId, toolName, args, caller, status, outcome?, expiresAt, ttl }
 * TTL = the preview's own expiry plus a day (so the agent can still read the outcome); reads check expiresAt only
 * for claiming. The preview_token itself is never stored, only its hash. `args` are the previewed tool arguments
 * (ad ids, names, budgets, ad copy); `caller` holds ids only (user, OAuth client, key id), never a token.
 */
import AWS from 'aws-sdk';
import crypto from 'crypto';
import { ZOMA_DEVICE_TABLE } from './zomaDeviceStore';

export type ApprovalStatus = 'pending' | 'executing' | 'done';

/** What the Approve click produced, shown on the page and returned to the agent's later confirm. */
export interface ApprovalOutcome {
  success: boolean;
  /** The change may or may not have been made (the platform's answer was lost, or it has not confirmed it yet). */
  unconfirmed?: boolean;
  message: string;
  /** The tool's own result, trimmed to OUTCOME_MAX_CHARS of JSON. */
  result?: unknown;
}

export interface StoredApproval {
  userId: string;
  toolName: string;
  args: Record<string, unknown>;
  caller: Record<string, unknown>;
  status: ApprovalStatus;
  outcome?: ApprovalOutcome;
  expiresAt: number;
}

export interface ZomaApprovalStore {
  /** Records a preview awaiting approval. Returns false if it could not be kept (too large); the caller falls back to the code flow. */
  putPending(previewToken: string, record: Omit<StoredApproval, 'status' | 'outcome'>): Promise<boolean>;
  get(previewToken: string): Promise<StoredApproval | null>;
  /** pending → executing, once, while the preview is still valid. Returns the record when this call won the claim. */
  claim(previewToken: string, now: number): Promise<StoredApproval | null>;
  finish(previewToken: string, outcome: ApprovalOutcome): Promise<void>;
}

/** Previewed arguments larger than this are not kept (the user then gets the approval code, as before). */
export const ARGS_MAX_CHARS = 100_000;
export const OUTCOME_MAX_CHARS = 20_000;
const OUTCOME_RETENTION_MS = 24 * 60 * 60 * 1000;

export const approvalKey = (previewToken: string) => `approval#${crypto.createHash('sha256').update(previewToken).digest('hex')}`;

function isConditionFailure(error: unknown): boolean {
  return (error as { code?: string })?.code === 'ConditionalCheckFailedException';
}

/** The tool result as kept: whole when it fits, otherwise only its message. */
export function trimOutcomeResult(result: unknown): unknown {
  try {
    const json = JSON.stringify(result);
    if (json !== undefined && json.length <= OUTCOME_MAX_CHARS) return JSON.parse(json);
  } catch {
    /* fall through */
  }
  const r = result as any;
  return typeof r?.message === 'string' ? { success: r.success, message: r.message.slice(0, 2000) } : undefined;
}

export class DynamoZomaApprovalStore implements ZomaApprovalStore {
  constructor(
    private readonly db: AWS.DynamoDB.DocumentClient = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' }),
    private readonly table: string = ZOMA_DEVICE_TABLE,
  ) {}

  async putPending(previewToken: string, record: Omit<StoredApproval, 'status' | 'outcome'>): Promise<boolean> {
    if (JSON.stringify(record.args).length > ARGS_MAX_CHARS) return false;
    await this.db.put({
      TableName: this.table,
      Item: { pk: approvalKey(previewToken), ...record, status: 'pending', ttl: Math.ceil((record.expiresAt + OUTCOME_RETENTION_MS) / 1000) },
      ConditionExpression: 'attribute_not_exists(pk)',
    }).promise().catch((error) => {
      // The same preview_token previewed again (identical call within the same second): keep the first record.
      if (!isConditionFailure(error)) throw error;
    });
    return true;
  }

  async get(previewToken: string): Promise<StoredApproval | null> {
    const r = await this.db.get({ TableName: this.table, Key: { pk: approvalKey(previewToken) }, ConsistentRead: true }).promise();
    if (!r.Item) return null;
    const { pk: _pk, ttl: _ttl, ...rest } = r.Item;
    return rest as StoredApproval;
  }

  async claim(previewToken: string, now: number): Promise<StoredApproval | null> {
    try {
      const r = await this.db.update({
        TableName: this.table,
        Key: { pk: approvalKey(previewToken) },
        UpdateExpression: 'SET #status = :executing',
        ConditionExpression: '#status = :pending AND expiresAt > :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':executing': 'executing', ':pending': 'pending', ':now': now },
        ReturnValues: 'ALL_NEW',
      }).promise();
      const { pk: _pk, ttl: _ttl, ...rest } = r.Attributes ?? {};
      return rest as StoredApproval;
    } catch (error) {
      if (isConditionFailure(error)) return null;
      throw error;
    }
  }

  async finish(previewToken: string, outcome: ApprovalOutcome): Promise<void> {
    await this.db.update({
      TableName: this.table,
      Key: { pk: approvalKey(previewToken) },
      UpdateExpression: 'SET #status = :done, outcome = :outcome',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':done': 'done', ':outcome': outcome },
    }).promise();
  }
}

let defaultStore: ZomaApprovalStore | null = null;
export const defaultZomaApprovalStore = (): ZomaApprovalStore => (defaultStore ??= new DynamoZomaApprovalStore());
