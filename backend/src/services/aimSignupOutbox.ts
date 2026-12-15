/**
 * The outbox for Zoma sign-up records (ENG-3386).
 *
 * The C-suite kit writes each record to a log on the server's own disk, and a deploy replaces the server. So a sign-up is written
 * here first, and marked sent only once C-suite has accepted it; a recovery job (csuiteSignup.ts) sends what is still pending.
 * The kit gives every sign-up a fixed event id, so a record sent twice is stored once on the platform.
 *
 * One item per account, kept three days (the `ttl` attribute). No secret is stored: only the account id, when it signed up, and the
 * shape-checked tracking code it arrived with.
 */

import AWS from "aws-sdk";

const TABLE_PREFIX = process.env.NODE_ENV === "development" ? "Dev-" : "";
export const AIM_SIGNUP_OUTBOX_TABLE = `${TABLE_PREFIX}AW-AimSignupOutbox`;
export const AIM_SIGNUP_OUTBOX_TTL_ATTRIBUTE = "ttl";
const KEEP_SECONDS = 3 * 24 * 3600;
/** The kit refuses a sign-up older than 24 hours, so a record still pending at this age is given up, not retried. */
export const AIM_SIGNUP_MAX_AGE_MS = 23 * 3600 * 1000;
/** Pages of at most this many items are read when looking for pending records; the table holds a few items a day. */
const SCAN_PAGES_MAX = 5;

/**
 * Created at boot by ensureCriticalTables, like AW-SmartleadPushRuns. scripts/create-tables.ts must stay identical.
 * TTL is a separate call CreateTable cannot make; ensureCriticalTables applies it.
 */
export const AIM_SIGNUP_OUTBOX_TABLE_SPEC: AWS.DynamoDB.CreateTableInput = {
  TableName: AIM_SIGNUP_OUTBOX_TABLE,
  AttributeDefinitions: [{ AttributeName: "accountId", AttributeType: "S" }],
  KeySchema: [{ AttributeName: "accountId", KeyType: "HASH" }],
  BillingMode: "PAY_PER_REQUEST",
};

export interface OutboxItem {
  accountId: string;
  /** ISO time the account was created. */
  createdAt: string;
  /** The tracking code the visitor arrived with, already shape-checked; absent when there was none. */
  code?: string;
}

/** What the orchestrator needs from the store; the fakes in tests implement the same. */
export interface SignupOutbox {
  enqueue(item: OutboxItem): Promise<boolean>;
  due(): Promise<OutboxItem[]>;
  claim(accountId: string, leaseMs: number): Promise<boolean>;
  markSent(accountIds: string[]): Promise<void>;
  markExpired(accountId: string): Promise<void>;
}

const isConditionFailure = (e: unknown): boolean => (e as { code?: string } | undefined)?.code === "ConditionalCheckFailedException";

export class AimSignupOutbox implements SignupOutbox {
  constructor(
    private readonly db: AWS.DynamoDB.DocumentClient = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || "us-west-2" }),
    private readonly table: string = AIM_SIGNUP_OUTBOX_TABLE,
    private readonly now: () => number = Date.now,
  ) {}

  /** Writes the item as pending. False when the account is already there (a second call for the same sign-up). */
  async enqueue(item: OutboxItem): Promise<boolean> {
    try {
      await this.db
        .put({
          TableName: this.table,
          Item: {
            accountId: item.accountId,
            createdAt: item.createdAt,
            ...(item.code ? { code: item.code } : {}),
            status: "pending",
            tries: 0,
            [AIM_SIGNUP_OUTBOX_TTL_ATTRIBUTE]: Math.floor(this.now() / 1000) + KEEP_SECONDS,
          },
          ConditionExpression: "attribute_not_exists(accountId)",
        })
        .promise();
      return true;
    } catch (e) {
      if (isConditionFailure(e)) return false;
      throw e;
    }
  }

  /** Pending items nobody holds a lease on, oldest first. A few items a day: a scan of a tiny table. */
  async due(): Promise<OutboxItem[]> {
    const found: OutboxItem[] = [];
    let start: AWS.DynamoDB.DocumentClient.Key | undefined;
    for (let page = 0; page < SCAN_PAGES_MAX; page++) {
      const out = await this.db
        .scan({
          TableName: this.table,
          FilterExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":pending": "pending", ":now": this.now() },
          ExclusiveStartKey: start,
        })
        .promise();
      for (const row of out.Items ?? []) {
        if (typeof row.accountId === "string" && typeof row.createdAt === "string") {
          found.push({ accountId: row.accountId, createdAt: row.createdAt, ...(typeof row.code === "string" && row.code ? { code: row.code } : {}) });
        }
      }
      start = out.LastEvaluatedKey;
      if (!start) break;
    }
    return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Takes a lease on a pending item. False when another server holds one or the item is no longer pending. */
  async claim(accountId: string, leaseMs: number): Promise<boolean> {
    try {
      await this.db
        .update({
          TableName: this.table,
          Key: { accountId },
          UpdateExpression: "SET claimedUntil = :until, tries = if_not_exists(tries, :zero) + :one",
          ConditionExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":until": this.now() + leaseMs, ":now": this.now(), ":pending": "pending", ":zero": 0, ":one": 1 },
        })
        .promise();
      return true;
    } catch (e) {
      if (isConditionFailure(e)) return false;
      throw e;
    }
  }

  async markSent(accountIds: string[]): Promise<void> {
    for (const accountId of accountIds) await this.finish(accountId, "sent", "sentAt");
  }

  async markExpired(accountId: string): Promise<void> {
    await this.finish(accountId, "expired", "expiredAt");
  }

  private async finish(accountId: string, status: "sent" | "expired", stamp: "sentAt" | "expiredAt"): Promise<void> {
    try {
      await this.db
        .update({
          TableName: this.table,
          Key: { accountId },
          UpdateExpression: `SET #s = :status, ${stamp} = :at REMOVE claimedUntil`,
          ConditionExpression: "#s = :pending",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":status": status, ":at": new Date(this.now()).toISOString(), ":pending": "pending" },
        })
        .promise();
    } catch (e) {
      if (!isConditionFailure(e)) throw e; // already finished by another server: nothing to do
    }
  }
}
