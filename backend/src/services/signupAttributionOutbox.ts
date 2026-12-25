/**
 * The outbox for sign-up attribution records (ENG-3386).
 *
 * A sign-up is reported to an outside measurement service. That service keeps unsent records wherever it likes (one keeps a log on the
 * server's own disk, and a deploy replaces the server), so we keep our own copy here: a record is written first and marked sent only
 * once the service has accepted it, and a recovery job (signupAttribution.ts) sends what is still pending. Nothing here knows which
 * service it is: that is the job of a sink (signupAttribution.ts), and swapping the service means writing another sink.
 *
 * One item per account under one partition key: a few items a day, read with a Query (which filters on status), never a Scan. A pending
 * item is kept three days; a sent one is marked to expire an hour later (DynamoDB removes expired items lazily, so a sent item may stay a
 * while longer; the filter ignores it). No secret is stored: only the account id, when it signed up, and the shape-checked
 * tracking code it arrived with.
 */

import AWS from "aws-sdk";

const TABLE_PREFIX = process.env.NODE_ENV === "development" ? "Dev-" : "";
export const SIGNUP_ATTRIBUTION_OUTBOX_TABLE = `${TABLE_PREFIX}AW-SignupAttributionOutbox`;
export const SIGNUP_ATTRIBUTION_OUTBOX_TTL_ATTRIBUTE = "ttl";
const PARTITION = "signups";
const KEEP_SECONDS = 3 * 24 * 3600;
const KEEP_SENT_SECONDS = 3600;
/** Pages read when looking for pending records (1 MB each); the table holds a few items a day. */
const QUERY_PAGES_MAX = 20;

/**
 * Created at boot by ensureCriticalTables, like AW-SmartleadPushRuns. scripts/create-tables.ts must stay identical
 * (signupAttributionOutboxTable.test.ts fails if they differ). TTL is a separate call CreateTable cannot make; ensureCriticalTables applies it.
 */
export const SIGNUP_ATTRIBUTION_OUTBOX_TABLE_SPEC: AWS.DynamoDB.CreateTableInput = {
  TableName: SIGNUP_ATTRIBUTION_OUTBOX_TABLE,
  AttributeDefinitions: [
    { AttributeName: "pk", AttributeType: "S" },
    { AttributeName: "accountId", AttributeType: "S" },
  ],
  KeySchema: [
    { AttributeName: "pk", KeyType: "HASH" },
    { AttributeName: "accountId", KeyType: "RANGE" },
  ],
  BillingMode: "PAY_PER_REQUEST",
};

/** How the person signed up: on a website, or by connecting an MCP client. A record without one is "web". */
export type SignupPath = "web" | "mcp";

export interface OutboxItem {
  accountId: string;
  /** ISO time the account was created. */
  createdAt: string;
  /** The tracking code the visitor arrived with, already shape-checked; absent when there was none. */
  code?: string;
  /** How the person signed up; absent means "web" (records queued before this existed). */
  path?: SignupPath;
  /** The AI product that sent the visitor to the website, such as "chatgpt"; absent when none did. */
  aiSource?: string;
  /** Who picked the product, as the agent said it (safeChoice); absent when nobody said. */
  choice?: string;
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

export class SignupAttributionOutbox implements SignupOutbox {
  constructor(
    private readonly db: AWS.DynamoDB.DocumentClient = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || "us-west-2" }),
    private readonly table: string = SIGNUP_ATTRIBUTION_OUTBOX_TABLE,
    private readonly now: () => number = Date.now,
    private readonly warn: (line: string) => void = (line) => console.warn(line),
  ) {}

  /** Writes the item as pending. False when the account is already there (a second call for the same sign-up). */
  async enqueue(item: OutboxItem): Promise<boolean> {
    try {
      await this.db
        .put({
          TableName: this.table,
          Item: {
            pk: PARTITION,
            accountId: item.accountId,
            createdAt: item.createdAt,
            ...(item.code ? { code: item.code } : {}),
            ...(item.path === "mcp" ? { signupPath: item.path } : {}),
            ...(item.aiSource ? { aiSource: item.aiSource } : {}),
            ...(item.choice ? { choice: item.choice } : {}),
            status: "pending",
            tries: 0,
            [SIGNUP_ATTRIBUTION_OUTBOX_TTL_ATTRIBUTE]: Math.floor(this.now() / 1000) + KEEP_SECONDS,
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

  /** Pending items nobody holds a lease on, oldest first. */
  async due(): Promise<OutboxItem[]> {
    const found: OutboxItem[] = [];
    let start: AWS.DynamoDB.DocumentClient.Key | undefined;
    for (let page = 0; page < QUERY_PAGES_MAX; page++) {
      const out = await this.db
        .query({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          FilterExpression: "#s = :pending AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":pk": PARTITION, ":pending": "pending", ":now": this.now() },
          ExclusiveStartKey: start,
        })
        .promise();
      for (const row of out.Items ?? []) {
        if (typeof row.accountId === "string" && typeof row.createdAt === "string") {
          found.push({ accountId: row.accountId, createdAt: row.createdAt, ...(typeof row.code === "string" && row.code ? { code: row.code } : {}), ...(row.signupPath === "mcp" ? { path: "mcp" as const } : {}), ...(typeof row.aiSource === "string" && row.aiSource ? { aiSource: row.aiSource } : {}), ...(typeof row.choice === "string" && row.choice ? { choice: row.choice } : {}) });
        }
      }
      start = out.LastEvaluatedKey;
      if (!start) break;
    }
    if (start) this.warn("[signup-attribution] the outbox has more records than one pass reads; the rest are read at the next pass");
    return found.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Takes a lease on a pending item. False when another server holds one or the item is no longer pending. */
  async claim(accountId: string, leaseMs: number): Promise<boolean> {
    try {
      await this.db
        .update({
          TableName: this.table,
          Key: { pk: PARTITION, accountId },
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

  /** A sent item is marked to expire an hour on; the Query ignores it from the moment it is sent. */
  async markSent(accountIds: string[]): Promise<void> {
    for (const accountId of accountIds) await this.finish(accountId, "sent", "sentAt", KEEP_SENT_SECONDS);
  }

  /** An expired item is kept the full three days, so a given-up record can still be looked at. */
  async markExpired(accountId: string): Promise<void> {
    await this.finish(accountId, "expired", "expiredAt");
  }

  private async finish(accountId: string, status: "sent" | "expired", stamp: "sentAt" | "expiredAt", keepSeconds?: number): Promise<void> {
    try {
      await this.db
        .update({
          TableName: this.table,
          Key: { pk: PARTITION, accountId },
          UpdateExpression: `SET #s = :status, ${stamp} = :at${keepSeconds ? ", #t = :ttl" : ""} REMOVE claimedUntil`,
          ConditionExpression: "#s = :pending",
          ExpressionAttributeNames: { "#s": "status", ...(keepSeconds ? { "#t": SIGNUP_ATTRIBUTION_OUTBOX_TTL_ATTRIBUTE } : {}) },
          ExpressionAttributeValues: {
            ":status": status,
            ":at": new Date(this.now()).toISOString(),
            ":pending": "pending",
            ...(keepSeconds ? { ":ttl": Math.floor(this.now() / 1000) + keepSeconds } : {}),
          },
        })
        .promise();
    } catch (e) {
      if (!isConditionFailure(e)) throw e; // already finished by another server: nothing to do
    }
  }
}
