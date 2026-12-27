import { writeWithEvaluationGuard } from './evaluationPersistence';
import { isEvaluationUser, requireActiveEvaluation } from './evaluationPolicy';
import { isAccountFrozen } from './frozenAccount';
import AWS from "aws-sdk";
import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import { ApiKeyScopeConflictError, knowledgeScopeConflict } from "../mcp/server/apiKeyScopes";

export { ApiKeyScopeConflictError };

const TABLE_PREFIX = process.env.NODE_ENV === "development" ? "Dev-" : "";

const dynamodb = new AWS.DynamoDB.DocumentClient({
  region: process.env.AWS_REGION || "us-west-2",
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || "",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "",
  },
});

/** The longest that making a key waits for the index to show it (ENG-3850). */
const NEW_KEY_WAIT_MS = 2000;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface AgentApiKey {
  keyId: string;
  keyHash: string;
  maskedKey: string;
  userId: string;
  keyName: string;
  scopes: string[];
  rateLimitPerMin: number;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  status: "active" | "revoked";
  /** ENG-3250: who approved the key: the admin who minted it for a customer, or the owner's own userId when the owner minted it. */
  approvedBy?: string;
  /** ENG-3250: where the customer agreed to the key (e.g. a Slack permalink). Required from an admin, optional from the owner. */
  clientConsentRef?: string;
  /** ENG-3250: the org the key was minted in. A knowledge write is refused when it is missing or the key's user is no longer in it. */
  orgId?: string;
}

/** Provenance stored on a minted key (ENG-3250). */
export interface ApiKeyProvenance {
  approvedBy?: string;
  clientConsentRef?: string;
  orgId?: string;
}

export class AgentApiKeyService {
  private tableName: string;

  constructor() {
    this.tableName = `${TABLE_PREFIX}AW-AgentApiKeys`;
  }

  async generateKey(
    userId: string,
    keyName: string,
    scopes: string[] = ["tools:read", "tools:execute"],
    rateLimitPerMin: number = 60,
    expiresAt?: string,
    provenance: ApiKeyProvenance = {}
  ): Promise<{ rawKey: string; keyRecord: AgentApiKey }> {
    // ENG-3250: a knowledge key must not be able to start an Emma run (tools:execute) or hold any other opt-in scope. Checked here, where
    // every key is minted, so no route can store such a key.
    const conflict = knowledgeScopeConflict(scopes);
    if (conflict !== null) throw new ApiKeyScopeConflictError(conflict);
    if (isEvaluationUser(userId)) await requireActiveEvaluation(userId);
    const keyId = uuidv4();
    const rawKey = `aw_${crypto.randomBytes(32).toString("hex")}`;
    const keyHash = crypto.createHash("sha256").update(rawKey).digest("hex");
    const maskedKey = `aw_...${rawKey.slice(-6)}`;

    const keyRecord: AgentApiKey = {
      keyId,
      keyHash,
      maskedKey,
      userId,
      keyName,
      scopes,
      rateLimitPerMin,
      createdAt: new Date().toISOString(),
      status: "active",
      ...(expiresAt && { expiresAt }),
      ...(provenance.approvedBy && { approvedBy: provenance.approvedBy }),
      ...(provenance.clientConsentRef && { clientConsentRef: provenance.clientConsentRef }),
      ...(provenance.orgId && { orgId: provenance.orgId }),
    };

    await writeWithEvaluationGuard(dynamodb, userId, TABLE_PREFIX, { Put: {
      TableName: this.tableName,
      Item: keyRecord,
    } });

    if (isEvaluationUser(userId)) await requireActiveEvaluation(userId);
    await Promise.race([this.waitForIndex(keyHash), pause(NEW_KEY_WAIT_MS)]);
    return { rawKey, keyRecord };
  }

  /**
   * ENG-3850: validateKey finds a key through KeyHashIndex, which DynamoDB updates a moment after the table. A caller that uses its new key
   * at once was told that the key is not recognized. The key is stored by now, so a failure here is only logged.
   */
  private async waitForIndex(keyHash: string): Promise<void> {
    const deadline = Date.now() + NEW_KEY_WAIT_MS;
    try {
      while (Date.now() < deadline) {
        if ((await this.queryByHash(keyHash)).Items?.length) return;
        await pause(50);
      }
    } catch (error) {
      console.error("Error waiting for the new API key to be indexed:", error);
    }
  }

  private queryByHash(keyHash: string) {
    return dynamodb
      .query({
        TableName: this.tableName,
        IndexName: "KeyHashIndex",
        KeyConditionExpression: "keyHash = :keyHash",
        ExpressionAttributeValues: { ":keyHash": keyHash },
      })
      .promise();
  }

  async validateKey(rawKey: string): Promise<AgentApiKey | null> {
    const keyHash = crypto.createHash("sha256").update(rawKey).digest("hex");

    try {
      const result = await this.queryByHash(keyHash);

      if (!Array.isArray(result.Items) || result.Items.length === 0) {
        return null;
      }

      const key = result.Items[0] as AgentApiKey;
      if (!key || typeof key.userId !== 'string' || !key.userId || typeof key.keyId !== 'string') return null;

      if (key.status !== "active") {
        return null;
      }

      if (key.expiresAt !== undefined && (typeof key.expiresAt !== 'string' || !Number.isFinite(Date.parse(key.expiresAt)) || Date.parse(key.expiresAt) <= Date.now())) {
        return null;
      }

      if (isEvaluationUser(key.userId)) {
        try { await requireActiveEvaluation(key.userId); } catch { return null; }
      }

      if (await isAccountFrozen(key.userId)) return null;

      // Fire-and-forget lastUsedAt update
      this.updateLastUsed(key.keyId, key.userId);

      return key;
    } catch (error) {
      console.error("Error validating API key:", error);
      throw error;
    }
  }

  /**
   * Whether this key, as stored right now, still belongs to this user, would still pass `validateKey` (active, unexpired, a live
   * evaluation, an account that isn't frozen) and holds the scope. For a last-moment check before something that cannot be taken back. A strongly consistent read; a
   * read failure throws.
   */
  async keyStillHoldsScope(keyId: string, userId: string, scope: string): Promise<boolean> {
    const key = await this.getUsableKey(keyId, userId);
    return !!key && Array.isArray(key.scopes) && key.scopes.includes(scope);
  }

  /**
   * The key as stored right now when it still belongs to this user and would still pass `validateKey` (active, unexpired, a live
   * evaluation, an account that isn't frozen), else null. A strongly consistent read; a read failure throws.
   */
  async getUsableKey(keyId: string, userId: string): Promise<AgentApiKey | null> {
    const result = await dynamodb.get({ TableName: this.tableName, Key: { keyId }, ConsistentRead: true }).promise();
    const key = result.Item as AgentApiKey | undefined;
    if (!key || key.userId !== userId || key.status !== "active") return null;
    if (key.expiresAt !== undefined && !(typeof key.expiresAt === "string" && Date.parse(key.expiresAt) > Date.now())) return null;
    if (isEvaluationUser(userId)) {
      try { await requireActiveEvaluation(userId); } catch { return null; }
    }
    if (await isAccountFrozen(userId)) return null;
    return key;
  }

  async getKeysByUserId(userId: string): Promise<AgentApiKey[]> {
    try {
      const result = await dynamodb
        .query({
          TableName: this.tableName,
          IndexName: "UserIdIndex",
          KeyConditionExpression: "userId = :userId",
          ExpressionAttributeValues: { ":userId": userId },
        })
        .promise();

      return (result.Items as AgentApiKey[]) || [];
    } catch (error) {
      console.error("Error getting keys by userId:", error);
      throw error;
    }
  }

  async revokeKey(keyId: string, userId: string): Promise<void> {
    const result = await dynamodb
      .get({
        TableName: this.tableName,
        Key: { keyId },
      })
      .promise();

    if (!result.Item) {
      throw new Error("API key not found");
    }

    if (result.Item.userId !== userId) {
      throw new Error("Unauthorized");
    }

    await writeWithEvaluationGuard(dynamodb, userId, TABLE_PREFIX, { Update: {
      TableName: this.tableName,
      Key: { keyId },
      ConditionExpression: "userId = :owner",
      UpdateExpression: "SET #status = :status, revokedAt = :revokedAt",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":owner": userId,
        ":status": "revoked",
        ":revokedAt": new Date().toISOString(),
      },
    } });
  }

  async updateLastUsed(keyId: string, userId?: string): Promise<void> {
    try {
      // Direct callers must resolve the owner too; a missing row must never be recreated.
      if (userId === undefined) {
        const result = await dynamodb.get({ TableName: this.tableName, Key: { keyId }, ConsistentRead: true }).promise();
        if (typeof result.Item?.userId !== 'string' || !result.Item.userId) return;
        userId = result.Item.userId;
      }
      await writeWithEvaluationGuard(dynamodb, userId, TABLE_PREFIX, { Update: {
        TableName: this.tableName,
        Key: { keyId },
        ConditionExpression: "userId = :owner",
        UpdateExpression: "SET lastUsedAt = :lastUsedAt",
        ExpressionAttributeValues: {
          ":owner": userId,
          ":lastUsedAt": new Date().toISOString(),
        },
      } });
    } catch (error) {
      // Fire-and-forget: log but don't throw
      console.error("Error updating lastUsedAt:", error);
    }
  }
}

export const agentApiKeyService = new AgentApiKeyService();
