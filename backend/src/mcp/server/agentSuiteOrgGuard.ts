/**
 * ENG-3298: org-bound tool guard for AgentSuite channels.
 *
 * Hue's Emma MCP connection uses one shared identity for every customer channel, and that identity can re-point a call at any client with
 * `client_id`. When a call carries an AgentSuite channel context (the `x-agentsuite-channel` request header, set by the AgentSuite host, never
 * by the model), the call may act only for the org bound to that channel. Any other org is refused with AgentSuiteOrgBindingError before the
 * tool runs. Calls without the header behave exactly as before.
 *
 * Fail closed: a channel with no binding, a target account that cannot be read, or a target with no org is refused.
 *
 * Binding source: until the persistent channel-to-org store exists (database gate, see ENG-3298 AC4), bindings come from the
 * AGENTSUITE_CHANNEL_ORG_BINDINGS env var, a JSON object of channelId -> orgId. The resolver is injectable so the store can replace it.
 */

export const AGENTSUITE_CHANNEL_HEADER = 'x-agentsuite-channel';

export class AgentSuiteOrgBindingError extends Error {
  readonly code = 'AGENTSUITE_ORG_BINDING_DENIED' as const;
  constructor(
    readonly reason: 'unbound_channel' | 'unknown_target' | 'target_has_no_org' | 'org_mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'AgentSuiteOrgBindingError';
  }
}

export type ChannelOrgResolver = (channelId: string) => Promise<string | undefined>;
export interface GuardUser { orgId?: string | null }
export interface GuardUserLookup {
  getUserById(id: string): Promise<GuardUser | null | undefined>;
  getUserByEmail(email: string): Promise<GuardUser | null | undefined>;
}

/** Reads AGENTSUITE_CHANNEL_ORG_BINDINGS on each call so a config change needs no restart. Malformed JSON binds nothing (fail closed). */
export const envChannelOrgResolver: ChannelOrgResolver = async (channelId) => {
  const raw = process.env.AGENTSUITE_CHANNEL_ORG_BINDINGS;
  if (!raw) return undefined;
  try {
    const map = JSON.parse(raw);
    const orgId = map && typeof map === 'object' ? map[channelId] : undefined;
    return typeof orgId === 'string' && orgId.trim() ? orgId.trim() : undefined;
  } catch {
    console.error('[AgentSuiteGuard] AGENTSUITE_CHANNEL_ORG_BINDINGS is not valid JSON; no channel is bound.');
    return undefined;
  }
};

/** Normalize the header value: absent, non-string, or blank means "no AgentSuite context". */
export function readAgentSuiteChannel(headerValue: unknown): string | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const v = headerValue.trim();
  return v || undefined;
}

/** Arguments, other than client_id/clientId, that some tools use to name the account they read or change. */
const OTHER_ACCOUNT_ARGS = ['client_name_or_email', 'user_id'] as const;

const SAME_ACCOUNT_ONLY = 'This AgentSuite channel can only act for its own account, so the call was refused.';
const UNKNOWN_ACCOUNT = 'The account for this call could not be identified, so it was refused.';

/**
 * Throws AgentSuiteOrgBindingError unless every account this call names, and the account it runs as, belongs to the channel's bound org.
 *
 * - `client_id`/`clientId` re-points the call only on tools that declare it (`toolDeclaresClientScope`). On any other tool the argument is
 *   ignored by the tool, so the call runs as the caller, and the caller itself must be in the bound org.
 * - `client_name_or_email` and `user_id` name an account on admin tools. When present they must resolve to the bound org too, so a call
 *   cannot pass with its own `client_id` while reading another account by name. A value that is not an email or user id cannot be resolved
 *   and is refused.
 * - No-op when `channelId` is undefined.
 */
export async function enforceAgentSuiteOrgBinding(params: {
  channelId: string | undefined;
  callerUserId: string | undefined;
  toolArgs: Record<string, unknown> | undefined;
  /** True when the tool's input schema declares client_id or clientId. Defaults to false (the caller must be in the bound org). */
  toolDeclaresClientScope?: boolean;
  resolveChannelOrg?: ChannelOrgResolver;
  users?: GuardUserLookup;
}): Promise<void> {
  const { channelId, callerUserId, toolArgs } = params;
  if (!channelId) return;

  const resolve = params.resolveChannelOrg ?? envChannelOrgResolver;
  const boundOrgId = await resolve(channelId);
  if (!boundOrgId) {
    throw new AgentSuiteOrgBindingError('unbound_channel', 'This AgentSuite channel is not bound to an account, so the call was refused.');
  }

  const users = params.users ?? (await import('../../services/db')).userDb;
  const requireBoundOrg = async (ref: string | undefined): Promise<void> => {
    if (!ref) throw new AgentSuiteOrgBindingError('unknown_target', UNKNOWN_ACCOUNT);
    let target: GuardUser | null | undefined;
    try {
      target = ref.includes('@') ? await users.getUserByEmail(ref) : await users.getUserById(ref);
    } catch (err) {
      console.error('[AgentSuiteGuard] account lookup failed:', (err as Error)?.message);
      target = undefined;
    }
    if (!target) throw new AgentSuiteOrgBindingError('unknown_target', UNKNOWN_ACCOUNT);
    if (!target.orgId) throw new AgentSuiteOrgBindingError('target_has_no_org', SAME_ACCOUNT_ONLY);
    if (target.orgId !== boundOrgId) throw new AgentSuiteOrgBindingError('org_mismatch', SAME_ACCOUNT_ONLY);
  };
  /** undefined = argument absent or blank; a present value of the wrong type is refused rather than ignored. */
  const readRef = (key: string): string | undefined => {
    const value = toolArgs?.[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new AgentSuiteOrgBindingError('unknown_target', UNKNOWN_ACCOUNT);
    return value.trim() || undefined;
  };

  const clientRefs = [readRef('client_id'), readRef('clientId')].filter((r): r is string => !!r);
  const otherRefs = OTHER_ACCOUNT_ARGS.map(readRef).filter((r): r is string => !!r);

  // The account the tool runs as: the named client only when the tool really honours client_id, otherwise the caller.
  if (clientRefs.length === 0 || !params.toolDeclaresClientScope) await requireBoundOrg(callerUserId);
  for (const ref of [...clientRefs, ...otherRefs]) await requireBoundOrg(ref);
}
