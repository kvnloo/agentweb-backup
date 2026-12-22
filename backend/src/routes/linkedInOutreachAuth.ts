import express from 'express';
import { authenticateToken } from '../middleware/auth';
import { createAccount } from '../services/connectedAccountsDb';
import { redactAccountSecrets } from '../utils/accountSecretRedaction';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { clearDisconnectFlag } from '../services/linkedInConnectionHealth';
import {
  findOwnUnipileAccount,
  hasCachedUnipileData,
  isSiteWideUnipileAccountId,
  isUnipileAccountHeldByOrgMember,
} from '../services/unipileAccountOwnership';
import { isValidUnipileAccountId } from '../utils/unipileIds';
import { probeIdForAccount } from '../utils/scheduledRunAccountGate';

const router = express.Router();

/**
 * Is this a Unipile-gateway-level blip rather than a real API error?
 *
 * Unipile's SDK (RequestSender.send) throws UnsuccessfulRequestError(body) with NO status
 * code attached at all — only `.body`. A genuine 4xx/validation error from Unipile's own
 * API always comes back as parsed JSON (see LinkedInOutreachService.handleError); a
 * gateway failure (their nginx/proxy in front of the real API, e.g. a 502/503/504) never
 * does, since the request never reached the API at all.
 *
 * Deliberately content-based, not Content-Type-based, beyond the one shape actually
 * observed in prod. Pinning this to a single exact Content-Type already broke once — a
 * charset-suffixed "text/html; charset=utf-8" bypassed a naive strict-equality check — so
 * for anything that isn't that known shape AND isn't Unipile's own JSON error format, we
 * read the body text itself and look for gateway-page language. That keeps working even
 * if Unipile's gateway changes how it labels error pages, or omits a Content-Type
 * entirely, as long as the page text still reads like a gateway error (every popular
 * reverse proxy's default error page does: "Bad Gateway", "nginx", a 50[234] code, etc).
 * Confirmed against real prod incidents twice (ENG-2175, ENG-2180): both were the known
 * text/html shape, so that case stays a fast path with no body read needed.
 */
async function isTransientUnipileError(error: any): Promise<boolean> {
  if (typeof Blob !== 'undefined' && error?.body instanceof Blob) {
    const mimeEssence = (error.body.type || '').split(';')[0].trim().toLowerCase();
    if (mimeEssence === 'text/html') return true;
    if (mimeEssence !== 'application/json') {
      try {
        const text = (await error.body.text()).toLowerCase();
        if (/bad gateway|gateway time-?out|service unavailable|\b50[234]\b|\bnginx\b|\bcloudflare\b/.test(text)) {
          return true;
        }
      } catch {
        // Body unreadable — can't prove this is transient; fall through to network-error checks.
      }
    }
  }
  const code = error?.code || error?.cause?.code;
  return code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'EAI_AGAIN';
}

/**
 * Retries a Unipile hosted-auth-link call through brief provider-side blips.
 *
 * Bounded to a few seconds total since this sits in the synchronous path of a user's
 * button click. ENG-2175 and ENG-2180 both showed Unipile outages lasting minutes, which
 * no bounded retry here can ride out — this only absorbs short blips, not a sustained
 * vendor outage. Non-transient errors (a real validation/auth failure) are never retried.
 */
async function createHostedAuthLinkWithRetry<T>(fn: () => Promise<T>, maxRetries = 3, delayMs = 1000): Promise<T> {
  for (let attempt = 1; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      if (!(await isTransientUnipileError(error))) throw error;
      console.warn(`[LinkedIn Outreach] Transient error generating auth link (attempt ${attempt}/${maxRetries}), retrying:`, error?.message || error);
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
  return fn(); // last attempt — let any error propagate naturally
}

async function authLinkErrorMessage(error: any, fallback: string): Promise<string> {
  return (await isTransientUnipileError(error))
    ? "LinkedIn's connection provider is temporarily unavailable. Please try again in a few minutes."
    : fallback;
}

// ============================================
// Routes
// ============================================

/**
 * GET /init
 * Generates a Unipile Hosted Auth Link for LinkedIn.
 * The frontend opens this URL in a popup window.
 * On success, Unipile redirects to success_redirect_url with ?account_id=xxx
 */
router.get('/init', authenticateToken, async (req: any, res: any) => {
  try {
    const client = await linkedInOutreachService.getClient();
    const frontendUrl = process.env.CUSTOMER_FRONTEND_URL || 'http://localhost:5174';

    // Unipile requires expiresOn as ISO 8601 string: "YYYY-MM-DDTHH:MM:SS.sssZ"
    const expiresOn = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const apiUrl = await linkedInOutreachService.getApiUrl();

    const authLink = await createHostedAuthLinkWithRetry(() => client.account.createHostedAuthLink({
      type: 'create',
      providers: ['LINKEDIN'],
      // The SDK types expect a branded datetime string; cast to bypass the
      // type mismatch since ISO 8601 is what the Unipile API actually requires.
      expiresOn: expiresOn as any,
      success_redirect_url: `${frontendUrl}/oauth/linkedin-outreach/callback`,
      failure_redirect_url: `${frontendUrl}/oauth/linkedin-outreach/callback?error=connection_failed`,
      api_url: apiUrl,
    }));

    console.log(`[LinkedIn Outreach] Hosted auth link generated (type=create) for user ${req.user.userId}`);
    res.json({ success: true, url: authLink.url });

  } catch (error: any) {
    console.error('[LinkedIn Outreach] Error generating auth link:', error);
    res.status(500).json({
      error: await authLinkErrorMessage(error, 'Failed to initialize LinkedIn Outreach connection'),
      details: error.message,
    });
  }
});



interface AccountLookup {
  /** The provider's record: the LinkedIn one once it appears, otherwise the last one seen. */
  record: any | null;
  /** Every attempt answered "no such account", as for one the provider does not show yet. */
  neverFound: boolean;
}

/**
 * Fetch Unipile account details with up to maxRetries attempts, backing off between each.
 * A newly-created Unipile account may not be fully provisioned for a second or two after
 * the hosted-auth callback fires, so we retry rather than failing immediately.
 */
async function fetchAccountWithRetry(
  accountId: string,
  maxRetries = 3,
  delayMs = 1500
): Promise<AccountLookup> {
  const lookup: AccountLookup = { record: null, neverFound: true };
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const account: any = await linkedInOutreachService.getAccount(accountId);
      lookup.record = account;
      lookup.neverFound = false;
      if (account.type === 'LINKEDIN') return lookup;
      console.warn(`[LinkedIn Outreach] getAccount attempt ${attempt}: unexpected type "${account.type}" for ${accountId}`);
    } catch (err: any) {
      if (Number(err?.structuredError?.status ?? err?.status) !== 404) lookup.neverFound = false;
      console.warn(`[LinkedIn Outreach] getAccount attempt ${attempt} failed for ${accountId}: ${err.message}`);
    }
    if (attempt < maxRetries) {
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
    }
  }
  return lookup;
}

// ============================================
// Who may add an account (ENG-2840)
// ============================================

/**
 * How recently the provider must have created an account for a user who does not hold it yet
 * to add it. The hosted-auth link lives 15 minutes and the portal saves the id as soon as the
 * popup returns, so a connection made through it is always well inside this.
 */
const NEW_CONNECTION_WINDOW_MS = 30 * 60 * 1000;

interface Refusal {
  status: number;
  error: string;
}

const NOT_ADDABLE: Refusal = {
  status: 403,
  error: 'This LinkedIn account cannot be added here. Start a new LinkedIn connection and try again.',
};

const NOT_CONFIRMABLE: Refusal = {
  status: 503,
  error: 'We could not confirm this LinkedIn connection with our provider. Please try connecting again in a few minutes.',
};

/** Reasons our own records rule an id out for a user who does not hold it. */
async function refusalFromRecords(userId: string, accountId: string): Promise<Refusal | null> {
  if (await isSiteWideUnipileAccountId(accountId)) return NOT_ADDABLE;
  if (await isUnipileAccountHeldByOrgMember(userId, accountId)) return NOT_ADDABLE;
  // The provider no longer shows a deleted account either, so without this its former holder's
  // cached connections and invitations would pass to whoever saved the id next.
  if (await hasCachedUnipileData(accountId)) return NOT_ADDABLE;
  return null;
}

/**
 * The browser tells us which account it just connected, so the provider has to bear that out:
 * only an account it created moments ago can be new to this user. An account it does not show
 * yet is let through as a placeholder (our records, checked first, show nobody using it); any
 * other failure to get a record proves nothing and is refused.
 */
function refusalFromProvider({ record, neverFound }: AccountLookup): Refusal | null {
  if (!record) return neverFound ? null : NOT_CONFIRMABLE;
  const age = Date.now() - Date.parse(record.created_at);
  return age <= NEW_CONNECTION_WINDOW_MS ? null : NOT_ADDABLE;
}

/**
 * POST /save-account
 * Called by the frontend after the popup callback delivers the Unipile account_id.
 * Fetches account details from Unipile (with retry) and saves the account to the user's
 * profile. If Unipile is still provisioning the account, we fall back to a placeholder
 * name rather than failing — the name updates on the next connected-accounts load.
 *
 * An id the user already holds is saved again as before (reconnect). Any other id has to
 * pass both refusal checks above.
 */
router.post('/save-account', authenticateToken, async (req: any, res: any) => {
  const { unipileAccountId } = req.body;
  const userId = req.user.userId;

  if (!isValidUnipileAccountId(unipileAccountId)) {
    return res.status(400).json({ error: 'Missing or invalid unipileAccountId' });
  }

  const refuse = (refusal: Refusal) => {
    console.warn(`[LinkedIn Outreach] Refused to add account ${unipileAccountId} for user ${userId} (${refusal.status})`);
    return res.status(refusal.status).json({ error: refusal.error });
  };

  try {
    const alreadyHeld = !!(await findOwnUnipileAccount(userId, unipileAccountId));
    if (!alreadyHeld) {
      const refusal = await refusalFromRecords(userId, unipileAccountId);
      if (refusal) return refuse(refusal);
    }

    // Fetch account details with retry — new accounts may not be provisioned immediately.
    const lookup = await fetchAccountWithRetry(unipileAccountId);
    if (!alreadyHeld) {
      const refusal = refusalFromProvider(lookup);
      if (refusal) return refuse(refusal);
    }

    const accountDetails = lookup.record?.type === 'LINKEDIN' ? lookup.record : null;
    const accountName = accountDetails?.name || 'LinkedIn Account';
    const username = accountDetails?.connection_params?.im?.username;

    const accountInput = {
      account_id: unipileAccountId,
      account_name: accountName,
      config: {
        account_type: 'personal' as const,
        unipile_account_id: unipileAccountId,
        username,
        // Sentinel token values — Unipile manages the real credentials internally
        access_token: `unipile:${unipileAccountId}`,
        token_expires_at: Number.MAX_SAFE_INTEGER,
        scopes: [],
      },
    };

    const account = await createAccount(userId, 'unipile', accountInput, {
      providerVerified: accountDetails !== null,
    });

    // Invalidate the cached connectivity status so the next GET /connected-accounts
    // re-checks Unipile rather than returning the stale "disconnected" result.
    //
    // That cache is per-process, and production runs more than one instance, so this
    // alone only convinces whichever instance happened to serve the reconnect. Clear
    // the persisted flag too (ENG-1197) — that is the copy the other instance and the
    // scheduled runner read, and leaving it set is how an account stays "disconnected"
    // in-app after the customer has genuinely reconnected it.
    linkedInOutreachService.clearStatusCache(unipileAccountId);
    await clearDisconnectFlag(userId, unipileAccountId);

    console.log(`[LinkedIn Outreach] Connected account ${unipileAccountId} (name: "${accountName}") for user ${userId}`);
    res.json({ success: true, account: redactAccountSecrets(account) });

  } catch (error: any) {
    console.error('[LinkedIn Outreach] Error saving account:', error);
    res.status(500).json({ error: 'Failed to save LinkedIn Outreach account', details: error.message });
  }
});

/**
 * POST /reconnect
 * Generates a Unipile Hosted Auth Link to reconnect an existing (disconnected) LinkedIn account
 * of the caller's own. The frontend opens this URL in a popup window.
 */
router.post('/reconnect', authenticateToken, async (req: any, res: any) => {
  const { unipileAccountId } = req.body;

  if (!unipileAccountId || typeof unipileAccountId !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid unipileAccountId' });
  }

  try {
    // Whoever completes a reconnect link signs the account in again, so only its owner gets one.
    const own = await findOwnUnipileAccount(req.user.userId, unipileAccountId);
    if (!own) {
      console.warn(`[LinkedIn Outreach] Refused a reconnect link for user ${req.user.userId}: account is not on their record`);
      return res.status(403).json({
        error: 'That LinkedIn account is not connected to your user. Only the person who connected it can reconnect it.',
      });
    }

    const client = await linkedInOutreachService.getClient();
    const frontendUrl = process.env.CUSTOMER_FRONTEND_URL || 'http://localhost:5174';
    const expiresOn = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const apiUrl = await linkedInOutreachService.getApiUrl();

    const authLink = await createHostedAuthLinkWithRetry(() => client.account.createHostedAuthLink({
      type: 'reconnect',
      reconnect_account: probeIdForAccount(own as any),
      expiresOn: expiresOn as any,
      success_redirect_url: `${frontendUrl}/oauth/linkedin-outreach/callback`,
      failure_redirect_url: `${frontendUrl}/oauth/linkedin-outreach/callback?error=connection_failed`,
      api_url: apiUrl,
    } as any));

    console.log(`[LinkedIn Outreach] Hosted auth link generated (type=reconnect, account=${unipileAccountId}) for user ${req.user.userId}`);
    res.json({ success: true, url: authLink.url });
  } catch (error: any) {
    console.error('[LinkedIn Outreach] Error generating reconnect link:', error);
    res.status(500).json({
      error: await authLinkErrorMessage(error, 'Failed to generate reconnect link'),
      details: error.message,
    });
  }
});

/**
 * POST /callback-event
 * ENG-1272: fired by the hosted-auth popup (UnipileLinkedInCallback) the moment it
 * lands, before it postMessages the opener and closes — regardless of whether the
 * connection succeeded or failed. Best-effort and silent by design: a customer
 * dispute about whether they reconnected currently has no trace to check either way,
 * and this is the only point where Unipile's own success/failure verdict ever
 * reaches our backend at all (the popup gets it via redirect query params; nothing
 * about that redirect is otherwise visible to us).
 */
router.post('/callback-event', authenticateToken, async (req: any, res: any) => {
  const { status, unipileAccountId, error } = req.body;
  const userId = req.user.userId;

  if (status !== 'success' && status !== 'failure') {
    return res.status(400).json({ error: 'Missing or invalid status' });
  }

  // This log is meant to be a trustworthy evidence trail for exactly the kind
  // of "did the customer actually reconnect" dispute ENG-1272 raised, so the
  // caller-supplied fields are JSON-encoded rather than interpolated raw —
  // stringifying a string still just prints the string, but it also fixes
  // width, escapes newlines, and defuses a non-string payload, so an
  // authenticated caller can't forge what looks like a second, separate log
  // line or corrupt the format others may grep against.
  console.log(
    `[LinkedIn Outreach] Callback observed: status=${status} user=${userId} `
    + `account=${JSON.stringify(unipileAccountId ?? 'n/a')} error=${JSON.stringify(error ?? 'n/a')}`,
  );
  res.json({ success: true });
});

export default router;
