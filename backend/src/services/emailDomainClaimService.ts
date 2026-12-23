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
import { orgDb, userDb } from './db';

/** A Fathom draft account (created by the onboarding automation) that nobody has activated yet. Once activated it is a customer's account like any other. */
export function isInactiveFathomDraft(user: { fathomDraftAccount?: unknown; isActive?: unknown } | null | undefined): boolean {
  return !!user?.fathomDraftAccount && user.isActive !== true;
}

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

/**
 * ENG-3401: a registration the holder row allows takes over a finished claim another account holds (a former member's, say): an unfinished claim of this
 * account, written only if the claim is still that account's and finished. False when it is not.
 */
export async function takeOverEmailDomainClaim(normalizedDomain: string, userId: string, previousOwner: string): Promise<boolean> {
  try {
    await client()
      .put({
        TableName: CONFIGS_TABLE,
        Item: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain), ownerUserId: userId, claimedAt: new Date().toISOString() },
        ConditionExpression: 'ownerUserId = :previousOwner AND confirmed = :confirmed',
        ExpressionAttributeValues: { ':previousOwner': previousOwner, ':confirmed': true },
      })
      .promise();
    return true;
  } catch (err: any) {
    if (err?.code === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/** ENG-3401: an account re-registering a domain whose finished claim it already holds keeps that claim; only its time is renewed. False when it is not theirs. */
export async function refreshEmailDomainClaim(normalizedDomain: string, userId: string): Promise<boolean> {
  try {
    await client()
      .update({
        TableName: CONFIGS_TABLE,
        Key: { userId: CLAIM_PARTITION, configId: claimConfigId(normalizedDomain) },
        UpdateExpression: 'SET claimedAt = :now',
        ConditionExpression: 'ownerUserId = :userId',
        ExpressionAttributeValues: { ':now': new Date().toISOString(), ':userId': userId },
      })
      .promise();
    return true;
  } catch (err: any) {
    if (err?.code === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * ENG-3401: whose a sending domain is. Once this row exists it is the only owner of the domain: an organization (`orgId`, the registering account's
 * organization when it registered), or else one account. It is written when a domain is registered, taken up or assigned by staff, and it never changes
 * because somebody joins or leaves an organization. A domain given up keeps its row, marked `released`: nobody may use it until it is registered or assigned
 * again (without the row, the accounts that still have it on their records would decide again).
 */
export interface EmailDomainHolder { holderUserId: string; orgId?: string; released?: true }
type Account = { userId: string; orgId?: string | null };

const holderKey = (normalizedDomain: string) => ({ userId: CLAIM_PARTITION, configId: `emailDomainHolder:${normalizedDomain}` });

async function holderRow(normalizedDomain: string): Promise<AWS.DynamoDB.DocumentClient.AttributeMap | null> {
  return (await client().get({ TableName: CONFIGS_TABLE, Key: holderKey(normalizedDomain), ConsistentRead: true }).promise())?.Item ?? null;
}

function asHolder(item: AWS.DynamoDB.DocumentClient.AttributeMap | null): EmailDomainHolder | null {
  const holderUserId = item?.holderUserId;
  if (typeof holderUserId !== 'string' || !holderUserId) return null;
  return { holderUserId, ...(typeof item!.orgId === 'string' && item!.orgId ? { orgId: item!.orgId } : {}), ...(item!.released === true ? { released: true as const } : {}) };
}

export async function emailDomainHolder(normalizedDomain: string): Promise<EmailDomainHolder | null> {
  return asHolder(await holderRow(normalizedDomain));
}

/** Which holder row a decision was made from: its writeId, `null` when there was no row, `''` for a row written without one. */
export type EmailDomainHolderVersion = string | null;
const versionOf = (item: AWS.DynamoDB.DocumentClient.AttributeMap | null): EmailDomainHolderVersion => (item ? (typeof item.writeId === 'string' ? item.writeId : '') : null);

/** The holder row and its version, so that a write based on it can be made only if the row is still the one read. */
export async function readEmailDomainHolder(normalizedDomain: string): Promise<{ holder: EmailDomainHolder | null; version: EmailDomainHolderVersion }> {
  const item = await holderRow(normalizedDomain);
  return { holder: asHolder(item), version: versionOf(item) };
}

/** The holder row changed between the decision and the write (another registration, removal or assignment): nothing was written. */
export class EmailDomainHolderChangedError extends Error {
  constructor(readonly normalizedDomain: string) {
    super(`The holder record of ${normalizedDomain} changed since it was read`);
    this.name = 'EmailDomainHolderChangedError';
  }
}

/**
 * May this account send from (and take up) a domain with this holder row? An organization's domain: its current members. One account's: that account, and
 * the current members of the organization that account is in now (looked up, so leaving ends it without a write). An organization that no longer exists:
 * read as the account's alone. A domain given up: nobody. A row naming a Fathom draft account (created by the onboarding automation) not yet activated: nobody. A failed read
 * throws.
 */
export async function mayUseHeldDomain(holder: EmailDomainHolder, account: { userId?: string; orgId?: string | null }): Promise<boolean> {
  if (holder.released) return false;
  const holderAccount = await userDb.getUserById(holder.holderUserId);
  if (isInactiveFathomDraft(holderAccount as { fathomDraftAccount?: unknown; isActive?: unknown } | undefined)) return false;
  if (holder.orgId) {
    if (account.orgId === holder.orgId) return true;
    if (await orgDb.getOrgById(holder.orgId)) return false;
    // The organization no longer exists: the row is read as the account's alone.
  }
  if (account.userId && holder.holderUserId === account.userId) return true;
  if (!account.orgId) return false;
  return !!holderAccount?.orgId && holderAccount.orgId === account.orgId;
}

/**
 * May this account register again a domain that was given up? A row naming an organization that still exists: its current members. Otherwise (no
 * organization, or one that no longer exists) only the account the row names, not its teammates.
 */
export async function mayRegisterGivenUpDomain(holder: EmailDomainHolder, account: { userId?: string; orgId?: string | null }): Promise<boolean> {
  if (holder.orgId && (await orgDb.getOrgById(holder.orgId))) return account.orgId === holder.orgId;
  return !!account.userId && holder.holderUserId === account.userId;
}

/**
 * Before a registration that keeps the holder row finishes: the row is still the one the decision was read from and was not given up meanwhile. Checked with a
 * conditional write that changes nothing the rules read (a release does not change writeId, so the release itself is checked). Throws
 * EmailDomainHolderChangedError when it changed.
 */
export async function confirmEmailDomainHolderUnchanged(normalizedDomain: string, expected: EmailDomainHolderVersion): Promise<void> {
  if (expected === null) return; // no row was kept
  const condition = expected === ''
    ? { ConditionExpression: 'attribute_exists(configId) AND attribute_not_exists(writeId) AND attribute_not_exists(released)' }
    : { ConditionExpression: 'writeId = :writeId AND attribute_not_exists(released)', ExpressionAttributeValues: { ':writeId': expected } };
  try {
    await client()
      .update({ TableName: CONFIGS_TABLE, Key: holderKey(normalizedDomain), UpdateExpression: 'SET checkedAt = :now', ...condition, ExpressionAttributeValues: { ...(condition.ExpressionAttributeValues ?? {}), ':now': new Date().toISOString() } })
      .promise();
  } catch (err: any) {
    if (err?.code === 'ConditionalCheckFailedException') throw new EmailDomainHolderChangedError(normalizedDomain);
    throw err;
  }
}

/** What recordEmailDomainHolder replaced, so that a registration that fails afterwards can put it back. */
export interface EmailDomainHolderWrite { previous: AWS.DynamoDB.DocumentClient.AttributeMap | null; writeId: string }

/**
 * Writes the holder row for this account: its organization if it is in one (unless `alone`), else the account alone. Only over the row the decision was made
 * from (`expected`, from readEmailDomainHolder); when it has changed since, nothing is written and EmailDomainHolderChangedError is thrown. A failed read or
 * write throws.
 */
export async function recordEmailDomainHolder(normalizedDomain: string, account: Account, expected: EmailDomainHolderVersion, opts: { alone?: boolean } = {}): Promise<EmailDomainHolderWrite> {
  const previous = await holderRow(normalizedDomain);
  if (versionOf(previous) !== expected) throw new EmailDomainHolderChangedError(normalizedDomain);
  const writeId = randomUUID();
  const unchanged = expected === null
    ? { ConditionExpression: 'attribute_not_exists(configId)' }
    : expected === ''
      ? { ConditionExpression: 'attribute_exists(configId) AND attribute_not_exists(writeId)' }
      : { ConditionExpression: 'writeId = :writeId', ExpressionAttributeValues: { ':writeId': expected } };
  try {
    await client()
      .put({ TableName: CONFIGS_TABLE, Item: { ...holderKey(normalizedDomain), holderUserId: account.userId, ...(account.orgId && !opts.alone ? { orgId: account.orgId } : {}), recordedAt: new Date().toISOString(), writeId }, ...unchanged })
      .promise();
  } catch (err: any) {
    if (err?.code === 'ConditionalCheckFailedException') throw new EmailDomainHolderChangedError(normalizedDomain);
    throw err;
  }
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

/** Marks the domain given up, only if the row still names this holder (a row written since by somebody else stays as it is). */
export async function releaseEmailDomainHolder(normalizedDomain: string, holder: EmailDomainHolder): Promise<void> {
  try {
    await client()
      .update({
        TableName: CONFIGS_TABLE,
        Key: holderKey(normalizedDomain),
        UpdateExpression: 'SET released = :released, releasedAt = :now',
        ConditionExpression: holder.orgId ? 'holderUserId = :h AND orgId = :o' : 'holderUserId = :h AND attribute_not_exists(orgId)',
        ExpressionAttributeValues: { ':released': true, ':now': new Date().toISOString(), ':h': holder.holderUserId, ...(holder.orgId ? { ':o': holder.orgId } : {}) },
      })
      .promise();
  } catch (err: any) {
    if (err?.code !== 'ConditionalCheckFailedException') throw err;
  }
}
