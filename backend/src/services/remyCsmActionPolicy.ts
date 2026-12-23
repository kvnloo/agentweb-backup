/**
 * ENG-3318 (ENG-3166.1): pure policy evaluator for Remy's proactive CSM
 * actions after a tenant has granted post-approval permissions.
 *
 * Fail-closed by construction: no network/DB access, and anything not
 * explicitly allowed by the pilot config needs human approval or is denied.
 */

/** Action classes Remy may run proactively once post-approval is granted. */
export const REMY_PROACTIVE_ACTION_CLASSES = [
  'status_check_in',
  'weekly_digest',
  'follow_up_reminder',
] as const;

export type RemyProactiveActionClass = (typeof REMY_PROACTIVE_ACTION_CLASSES)[number];

/** Action classes that are never executable by Remy, approval or not. */
export const REMY_ALWAYS_DENIED_ACTION_CLASSES = [
  'destructive',
  'delete_data',
  'billing_change',
  'refund',
  'external_spend',
  'budget_change',
] as const;

export interface RemyCsmPilotConfig {
  /** Tenant/org the pilot belongs to. */
  tenantId: string;
  /** Master switch for the pilot; false means every action needs approval. */
  pilotEnabled: boolean;
  /** Channel IDs explicitly enrolled in the pilot. Anything else is fail-closed. */
  pilotChannelIds: readonly string[];
  /** Set once the tenant has granted post-approval (proactive) permissions. */
  postApprovalGranted: boolean;
  /** Optional narrowing of proactive classes; defaults to all proactive classes. */
  enabledActionClasses?: readonly string[];
}

export interface RemyCsmActionRequest {
  tenantId: string;
  channelId: string;
  actionClass: string;
}

export interface RemyCsmActionDecision {
  allowed: boolean;
  reason: string;
  requiresApproval: boolean;
}

const proactive = new Set<string>(REMY_PROACTIVE_ACTION_CLASSES);
const alwaysDenied = new Set<string>(REMY_ALWAYS_DENIED_ACTION_CLASSES);

function needsApproval(reason: string): RemyCsmActionDecision {
  return { allowed: false, reason, requiresApproval: true };
}

export function evaluateRemyCsmAction(
  config: RemyCsmPilotConfig | null | undefined,
  request: RemyCsmActionRequest,
): RemyCsmActionDecision {
  const actionClass = (request.actionClass ?? '').trim();

  if (alwaysDenied.has(actionClass)) {
    return { allowed: false, reason: `action_class_always_denied:${actionClass}`, requiresApproval: false };
  }
  if (!config) return needsApproval('no_pilot_config');
  if (!config.tenantId || config.tenantId !== request.tenantId) {
    return needsApproval('tenant_mismatch');
  }
  if (!config.pilotEnabled) return needsApproval('pilot_disabled');
  if (!request.channelId || !config.pilotChannelIds.includes(request.channelId)) {
    return needsApproval('channel_not_in_pilot');
  }
  if (!proactive.has(actionClass)) {
    return needsApproval(`action_class_not_proactive:${actionClass || 'empty'}`);
  }
  if (config.enabledActionClasses && !config.enabledActionClasses.includes(actionClass)) {
    return needsApproval(`action_class_not_enabled:${actionClass}`);
  }
  if (!config.postApprovalGranted) return needsApproval('post_approval_not_granted');

  return { allowed: true, reason: `proactive_allowed:${actionClass}`, requiresApproval: false };
}
