/**
 * Atomic cross-user claim on a sending domain (ENG-265).
 *
 * `POST /email-domains`'s pre-existing ownership check was a DB scan
 * (getUsersByEmailDomain) followed by a per-user conditional write — that
 * only protects the CALLING user's own `emailDomains` array, not
 * cross-user uniqueness. Two different users can both pass the scan (it's
 * eventually consistent, and a scan-then-write has an inherent TOCTOU gap)
 * and both end up with the same domain registered.
 *
 * This gives every domain a single global lock: all claims share one fixed
 * DynamoDB partition (`CLAIM_PARTITION`), so the (userId, configId) primary
 * key alone makes "first writer wins" atomic per domain — no new table,
 * reusing the existing AW-Configs table the same way
 * senderUsageTrackerFactory.ts reuses it for daily-send counters.
 */

import AWS from 'aws-sdk';
import { randomUUID } from 'crypto';
import { orgDb } from './db';

const TABLE_PREFIX = process.env.NODE_ENV === 'production' ? '' : 'Dev-';
const CONFIGS_TABLE = `${TABLE_PREFIX}AW-Configs`;
const CLAIM_PARTITION = '__system__:emailDomainClaims';

// An abandoned claim (process dies between this write and the caller's later
// emailDomains[] persistence) must not block the domain forever — a fresh
// claim attempt is allowed to override one older than this window instead of
// requiring manual intervention. Comfortably longer than the Resend
// create/get-domain round trip the registration route makes right after
// claiming.
const CLAIM_STALE_MS = 10 * 60 * 1000;

function claimConfigId(normalizedDomain: string): string {
  return `emailDomainClaim:${normalizedDomain}`;
}

export class EmailDomainAlreadyClaimedError extends Error {
  constructor(public domain: string, public claimedByUserId: string, public confirmed = false) {
    super(`Domain "${domain}" is already registered on another account.`);
    this.name = 'EmailDomainAlreadyClaimedError';
  }
}

let cachedClient: AWS.DynamoDB.DocumentClient | null = null;
function client(): AWS.DynamoDB.DocumentClient {
  if (!cachedClient) cachedClient = new AWS.DynamoDB.DocumentClient();
  return cachedClient;
}

/**
 * Atomically claim a domain for userId. Throws EmailDomainAlreadyClaimedError if already
 * claimed. The claim starts UNCONFIRMED — call confirmEmailDomainClaim once the caller's
 * later emailDomains[] write actually succeeds. Only an unconfirmed claim can be taken over
 * by the staleness window below; a confirmed claim is a real, completed registration and
 * must never expire, or two accounts could end up owning the same domain.
 */
export async function claimEmailDomain(userId: string, normalizedDomain: string): Promise<void> {
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
  try {
    await client()
      .put({
        TableName: CONFIGS_TABLE,
        Item: {
          userId: CLAIM_PARTITION,
          configId: claimConfigId(normalizedDomain),
          ownerUserId: userId,
          claimedAt: new Date().toISOString(),
        },
        ConditionExpression:
          'attribute_not_exists(configId) OR (attribute_not_exists(confirmed) AND claimedAt < :staleBefore)',
        ExpressionAttributeValues: { ':staleBefore': staleBefore },
      })
      .promise();
  } catch (err: any) {
    if (err?.code !== 'ConditionalCheckFailedException') throw err;
    // Strongly consistent: the put above just lost a race (or hit a live claim), and an
    // eventually-consistent read here could still return stale/missing data and misreport
    // claimedByUserId.
    const existing = await client()
      .get({
        TableName: CONFIGS_TABLE,
        Key: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain) },
        ConsistentRead: true,
      })
      .promise();
    throw new EmailDomainAlreadyClaimedError(normalizedDomain, existing.Item?.ownerUserId ?? 'another account', existing.Item?.confirmed === true);
  }
}

/**
 * Promote a claim to confirmed once the caller's emailDomains[] write has actually landed, so
 * the abandoned-claim staleness window in claimEmailDomain no longer applies to it. Conditioned
 * on the caller still being the current owner (mirrors releaseEmailDomainClaim) — a failed
 * condition means this claim was already superseded (extremely unlikely: confirmation runs
 * synchronously right after the claim, seconds at most into a 10-minute staleness window), so
 * it's still a no-op, not an error, and isn't retried.
 *
 * Retries transient AWS errors a couple of times before giving up — this call sits between two
 * otherwise-independent writes (the caller's emailDomains[] update and this one), and the
 * caller has no way to make them atomic without materially heavier infrastructure (a lease/
 * fencing token, or a cross-item transaction) for what is, given the retry, a very rare residual
 * failure mode. Callers must still treat a thrown error here as informational, not fatal to the
 * registration that already succeeded — see crm.ts's call site.
 */
export async function confirmEmailDomainClaim(normalizedDomain: string, ownerUserId: string): Promise<void> {
  const CONFIRM_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      await client()
        .update({
          TableName: CONFIGS_TABLE,
          Key: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain) },
          UpdateExpression: 'SET confirmed = :true, confirmedAt = :now',
          ConditionExpression: 'ownerUserId = :ownerUserId',
          ExpressionAttributeValues: {
            ':true': true,
            ':now': new Date().toISOString(),
            ':ownerUserId': ownerUserId,
          },
        })
        .promise();
      return;
    } catch (err: any) {
      if (err?.code === 'ConditionalCheckFailedException') return;
      if (attempt >= CONFIRM_ATTEMPTS) throw err;
    }
  }
}

/**
 * Release a claim (e.g. on removal, or to unwind a claim after a later step in registration
 * failed). Conditioned on the caller still being the current owner, so a delayed or duplicate
 * release call can't delete a different user's newer claim on the same domain (which would let
 * two users end up "owning" it at once — e.g. a stale retry racing a stale-claim override by a
 * different user). A failed condition means someone else already holds this domain's claim slot,
 * which is exactly the state the caller wanted, so it's a successful no-op, not an error.
 */
export async function releaseEmailDomainClaim(normalizedDomain: string, ownerUserId: string): Promise<void> {
  try {
    await client()
      .delete({
        TableName: CONFIGS_TABLE,
        Key: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain) },
        ConditionExpression: 'ownerUserId = :ownerUserId',
        ExpressionAttributeValues: { ':ownerUserId': ownerUserId },
      })
      .promise();
  } catch (err: any) {
    if (err?.code !== 'ConditionalCheckFailedException') throw err;
  }
}

/** ENG-3401: the account holding the claim on a domain, or null. */
export async function emailDomainClaimOwner(normalizedDomain: string): Promise<string | null> {
  const row = await client().get({ TableName: CONFIGS_TABLE, Key: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain) }, ConsistentRead: true }).promise();
  return typeof row?.Item?.ownerUserId === 'string' ? row.Item.ownerUserId : null;
}

/** ENG-3401: staff give a domain to an account: a confirmed claim, written only if the claim is free, already theirs, or still `previousOwner`'s. */
export async function moveEmailDomainClaim(normalizedDomain: string, userId: string, previousOwner: string | null): Promise<void> {
  const now = new Date().toISOString();
  await client()
    .put({
      TableName: CONFIGS_TABLE,
      Item: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain), ownerUserId: userId, claimedAt: now, confirmed: true, confirmedAt: now },
      ConditionExpression: 'attribute_not_exists(configId) OR ownerUserId = :userId OR ownerUserId = :previousOwner',
      ExpressionAttributeValues: { ':userId': userId, ':previousOwner': previousOwner ?? userId },
    })
    .promise();
}

/** The account a domain is (or was last) registered to, and the organization that account belonged to then. */
export interface EmailDomainHolder { holderUserId: string; orgId?: string }
type Account = { userId: string; orgId?: string | null };

const holderKey = (normalizedDomain: string) => ({ userId: CLAIM_PARTITION, configId: `emailDomainHolder:${normalizedDomain}` });

async function holderRow(normalizedDomain: string): Promise<AWS.DynamoDB.DocumentClient.AttributeMap | null> {
  return (await client().get({ TableName: CONFIGS_TABLE, Key: holderKey(normalizedDomain), ConsistentRead: true }).promise())?.Item ?? null;
}

function asHolder(item: AWS.DynamoDB.DocumentClient.AttributeMap | null): EmailDomainHolder | null {
  const holderUserId = item?.holderUserId;
  if (typeof holderUserId !== 'string' || !holderUserId) return null;
  return { holderUserId, ...(typeof item!.orgId === 'string' && item!.orgId ? { orgId: item!.orgId } : {}) };
}

export async function emailDomainHolder(normalizedDomain: string): Promise<EmailDomainHolder | null> {
  return asHolder(await holderRow(normalizedDomain));
}

/** What recordEmailDomainHolder replaced, so that a registration that fails afterwards can put it back. */
export interface EmailDomainHolderWrite { previous: AWS.DynamoDB.DocumentClient.AttributeMap | null; writeId: string }

/**
 * ENG-3401: remember which account, and which organization, a domain is registered to. A domain taken off an account stays in Resend and its claim row is
 * deleted, so this row is what says whose it is afterwards; it is never deleted. A failed read or write throws: the caller stops before changing anything.
 *
 * An organization keeps its domain: while that organization exists, the account that registered the domain in it does not take the organization off the row
 * by leaving, joining another one, or removing the domain. `reassign` (staff moving the domain) starts afresh.
 */
export async function recordEmailDomainHolder(normalizedDomain: string, account: Account, opts: { reassign?: boolean } = {}): Promise<EmailDomainHolderWrite> {
  const previous = await holderRow(normalizedDomain);
  const before = opts.reassign ? null : asHolder(previous);
  let orgId = account.orgId || undefined;
  if (before?.holderUserId === account.userId && before.orgId && before.orgId !== orgId && (await orgDb.getOrgById(before.orgId))) orgId = before.orgId;
  const writeId = randomUUID();
  await client()
    .put({ TableName: CONFIGS_TABLE, Item: { ...holderKey(normalizedDomain), holderUserId: account.userId, ...(orgId ? { orgId } : {}), recordedAt: new Date().toISOString(), writeId } })
    .promise();
  return { previous, writeId };
}

/** Undoes recordEmailDomainHolder after a registration failed: the row it replaced comes back exactly (or none), unless the row has changed since. */
export async function putBackEmailDomainHolder(normalizedDomain: string, write: EmailDomainHolderWrite): Promise<void> {
  const unchanged = { ConditionExpression: 'writeId = :writeId', ExpressionAttributeValues: { ':writeId': write.writeId } };
  try {
    if (write.previous) await client().put({ TableName: CONFIGS_TABLE, Item: write.previous, ...unchanged }).promise();
    else await client().delete({ TableName: CONFIGS_TABLE, Key: holderKey(normalizedDomain), ...unchanged }).promise();
  } catch (err: any) {
    if (err?.code !== 'ConditionalCheckFailedException') throw err;
  }
}

/**
 * The same, for an account that is letting a domain go or leaving its organization: fills in a domain registered before this row existed, or before the
 * account joined. A row that names another account is the later registration and is left alone.
 */
export async function keepEmailDomainHolder(normalizedDomain: string, account: Account): Promise<void> {
  const before = await emailDomainHolder(normalizedDomain);
  if (!before || before.holderUserId === account.userId) await recordEmailDomainHolder(normalizedDomain, account);
}

/** May this account take up a domain that is in our Resend account and that no account holds now? Only the one it was last registered to, or its organization. */
export async function mayTakeUpEmailDomain(normalizedDomain: string, account: Account): Promise<boolean> {
  const holder = await emailDomainHolder(normalizedDomain);
  return !!holder && (holder.holderUserId === account.userId || (!!holder.orgId && holder.orgId === account.orgId));
}
