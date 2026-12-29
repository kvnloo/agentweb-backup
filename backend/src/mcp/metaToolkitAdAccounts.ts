/**
 * ENG-3040 — Zoma read-only `ads_get_ad_accounts` for external agents.
 *
 * Meta's own tool lists "the ad accounts the user has access to (name, status, currency,
 * timezone)". `zoma_status` already names the connected accounts but carries no status or
 * timezone, so this tool adds one Graph read per connected account for those fields.
 *
 * It lists ONLY the Meta ad accounts connected to the caller's Zoma login (their own and
 * those shared with their organization): the gateway passes that list in, and this module
 * never asks Meta which other accounts the Meta user can reach. Each read is the account's
 * own `act_<id>` node with that connection's token. Reads only: no write, no storage.
 */
import { ACCOUNT_STATUS } from './metaToolkitHealth';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { redactMetaToken } from '../utils/metaReadErrorClass';
import { toolkitMetaFetch, withMetaToolkitBackoff } from '../utils/metaToolkitBackoff';

export const AD_ACCOUNTS_TOOL_NAME = 'ads_get_ad_accounts';

export const AD_ACCOUNTS_TOOL_DEFINITION = {
  name: AD_ACCOUNTS_TOOL_NAME,
  description:
    'Read-only list of the Meta ad accounts connected to this Zoma login (your own and any shared with your organization): ' +
    'account_id, name, status (ACTIVE, DISABLED, UNSETTLED and so on), currency and timezone. ' +
    'Works when several accounts are connected: use an account_id from this list on other Meta tools. ' +
    'Ad accounts you can reach on Meta but have not connected to Zoma are not listed; zoma_status gives the connect link.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export const AD_ACCOUNT_LIST_FIELDS = 'id,name,account_status,currency,timezone_name';
export const MAX_AD_ACCOUNTS = 25;

/** A usable Meta connection of the caller, as resolved by the gateway. */
export interface ConnectedAdAccount {
  accountId: string;
  name?: string;
  currency?: string;
  /** That connection's own access token (never returned to the caller). */
  accessToken?: string;
}

export interface MetaAdAccountsDeps {
  /** Read-only Graph GET of the account's own `act_<id>` node with that connection's token. */
  readAccount: (userId: string, accountId: string, fields: string, accessToken?: string) => Promise<any>;
}

const defaultDeps: MetaAdAccountsDeps = {
  readAccount: async (userId, accountId, fields, accessToken) => {
    // Read with the listed connection's own token, like zoma_ads_report, so each account is
    // read with the credential that connected it (not a re-resolved "default" account).
    if (accessToken) {
      const base = `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`;
      const params = new URLSearchParams({ fields, access_token: accessToken });
      // Through the toolkit fetch, not a bare fetch: a Meta rate limit is then retried once by the
      // backoff around this read, like every other read.
      const res = await toolkitMetaFetch(`${base}/act_${accountId}?${params.toString()}`, { timeoutMs: 20000 });
      // An error status may carry no JSON; a 200 must. An unparseable or non-object 200 is a
      // failed read (the per-account catch reports UNREADABLE), never an empty account.
      const body: any = await res.json().catch(() => (res.ok ? undefined : {}));
      if (res.ok && (!body || typeof body !== 'object' || Array.isArray(body))) {
        throw new Error('Meta returned an unreadable response');
      }
      if (!res.ok || body?.error) {
        const err: any = new Error(String(body?.error?.message || `HTTP ${res.status}`));
        err.metaError = body?.error ? { code: body.error.code, message: body.error.message } : null;
        throw err;
      }
      return body;
    }
    const { agentModeService } = await import('../services/agentModeService');
    return agentModeService.readToolkitMetaPagesGraph(userId, accountId, `act_${accountId}`, { fields });
  },
};

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);

export async function runMetaAdAccountsTool(
  userId: string,
  connected: ConnectedAdAccount[],
  args: any,
  deps: MetaAdAccountsDeps = defaultDeps,
  /** Why the caller's one connection is unusable, when connecting again would not fix it. */
  unusableReason?: string,
  /** Connected accounts Zoma can't use right now, so the list never looks complete without them. */
  notUsable: string[] = [],
  /** Waits before the one retry of a rate-limited read; tests replace it. */
  sleep?: (ms: number) => Promise<void>,
) {
  const unknownArgs = Object.keys(args ?? {});
  if (unknownArgs.length) throw new MetaToolkitRefusal(`${AD_ACCOUNTS_TOOL_NAME} takes no arguments (got ${unknownArgs.join(', ')}).`);

  const leftOut = [...new Set(notUsable.filter((id) => !connected.some((a) => a.accountId === id)))];
  const leftOutNote = leftOut.length
    ? `Also connected but not listed, because the Meta login or its ads permission is gone: ${leftOut.join(', ')}. Call zoma_status to see what to do.` : '';
  const seen = new Set<string>();
  const unique = connected.filter((a) => /^\d+$/.test(a.accountId) && !seen.has(a.accountId) && !!seen.add(a.accountId));
  if (unique.length === 0) {
    // The message carries its own next step; pointing to the connect link would contradict it.
    if (unusableReason) return { accounts: [], count: 0, note: unusableReason, next_step: unusableReason };
    return { accounts: [], count: 0, note: `No usable Meta ad account is connected. ${leftOutNote || 'Call zoma_status for the connect link.'}`,
      ...(leftOut.length ? { not_usable: leftOut } : {}),
      // Own next step so the shared generic follow-up (zoma_ads_report, which refuses with no
      // connected account) is not appended to this reply.
      next_step: 'Call zoma_status for the Meta connect link, then call ads_get_ad_accounts again once an account is connected.',
    };
  }

  const listed = unique.slice(0, MAX_AD_ACCOUNTS);
  let firstError = '';
  const limits: unknown[] = [];
  const accounts = await Promise.all(listed.map(async (a) => {
    try {
      // Each read has its own backoff, so a rate limit on one account does not replace the whole list.
      const raw: any = await withMetaToolkitBackoff(false, sleep, () => (a.accessToken
        ? deps.readAccount(userId, a.accountId, AD_ACCOUNT_LIST_FIELDS, a.accessToken)
        : deps.readAccount(userId, a.accountId, AD_ACCOUNT_LIST_FIELDS)));
      if (raw?.rate_limited === true) {
        limits.push(raw);
        throw new Error(raw.message);
      }
      // A reply with no account status (for example `{}`) is a failed read, not an account
      // with an unknown status. A status code Zoma has no name for still lists as UNKNOWN_<code>.
      // Number('') and Number(true) are finite, so the type is checked before converting.
      const status = raw?.account_status;
      const code = typeof status === 'number' ? status
        : typeof status === 'string' && /^\d+$/.test(status.trim()) ? Number(status) : NaN;
      if (!Number.isFinite(code)) {
        throw new Error('Meta returned an unreadable response');
      }
      return {
        account_id: a.accountId,
        name: text(raw?.name) ?? a.name,
        status: ACCOUNT_STATUS[code] ?? `UNKNOWN_${code}`,
        currency: text(raw?.currency) ?? a.currency,
        timezone: text(raw?.timezone_name),
      };
    } catch (error: any) {
      // Meta can repeat the access token in its error text. A partly failed list still counts as a
      // success, so the gateway's stripCredentials (failed results only) would not cut it out.
      const message = redactMetaToken(String(error?.metaError?.message || error?.message || 'Meta request failed'));
      firstError ||= message;
      // Still list the connection (from what Zoma stored) so the caller can see it exists.
      return { account_id: a.accountId, name: a.name, status: 'UNREADABLE', currency: a.currency, read_error: message };
    }
  }));

  // Every read hit the limit: the usual rate-limit answer, with the time to wait (never charged).
  if (limits.length === listed.length) return limits[0];

  // Says so on both replies below when more accounts are connected than are listed.
  const cut = unique.length > listed.length;
  const note = [cut && `Only the first ${MAX_AD_ACCOUNTS} of ${unique.length} connected accounts were read.`, leftOutNote].filter(Boolean).join(' ');
  const truncation = {
    ...(cut ? { truncated: true } : {}), ...(leftOut.length ? { not_usable: leftOut } : {}), ...(note ? { note } : {}),
  };
  if (accounts.every((a) => a.status === 'UNREADABLE')) {
    // Still list the connected rows (a lone connection must not vanish), but as an in-band
    // failure: success:false keeps the call unmetered (isBillableResult) and audited as failed.
    return { success: false, error: `Could not read from Meta: ${firstError}.`, accounts, count: accounts.length, ...truncation };
  }
  return {
    accounts,
    count: accounts.length,
    ...truncation,
  };
}
