/**
 * ENG-3274 (child of ENG-1970): deterministic risk-policy classifier for proposed
 * campaign mutations. Pure function, shadow-only: it decides nothing on its own and
 * has no persistence or provider side effects. Unknown kinds fail closed.
 */

export type MutationKind =
  | 'pause'
  | 'budget_decrease'
  | 'budget_increase'
  | 'conversion_definition_change'
  | 'targeting_change'
  | 'activate'
  | 'delete'
  | 'account_wide_change';

export type RiskTier = 'auto' | 'stage_for_approval' | 'forbidden';

export interface ProposedMutation {
  kind: MutationKind | string;
  objectType: 'campaign' | 'adset' | 'ad' | 'account' | string;
  objectIds: string[];
  payload: Record<string, unknown>;
  reversible: boolean;
}

export interface StandingAuthorization {
  /** Exact approved manifest entries (ENG-1642): same object ids + same payload. */
  approvedManifest?: Array<{ kind: string; objectIds: string[]; payload: Record<string, unknown> }>;
  /** Remaining headroom inside an already-approved budget, if any. */
  approvedBudgetCeiling?: number;
}

export interface RiskVerdict {
  tier: RiskTier;
  reasons: string[];
}

const HIGH_RISK_KINDS = new Set<string>([
  'budget_increase',
  'conversion_definition_change',
  'targeting_change',
  'activate',
  'delete',
  'account_wide_change',
]);

const KNOWN_KINDS = new Set<string>(['pause', 'budget_decrease', ...HIGH_RISK_KINDS]);

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

export function isCoveredByManifest(m: ProposedMutation, auth: StandingAuthorization): boolean {
  return (auth.approvedManifest ?? []).some(
    (e) => e.kind === m.kind && sameIds(e.objectIds, m.objectIds) && stableStringify(e.payload) === stableStringify(m.payload),
  );
}

export function classifyProposedMutation(m: ProposedMutation, auth: StandingAuthorization = {}): RiskVerdict {
  if (m.kind === 'delete' && !m.reversible) {
    return { tier: 'forbidden', reasons: ['Deleting a non-reversible object is never executed by the engine.'] };
  }

  const covered = isCoveredByManifest(m, auth);
  if (covered) {
    if (HIGH_RISK_KINDS.has(m.kind) || m.objectType === 'account') {
      return { tier: 'stage_for_approval', reasons: [`'${m.kind}' is high-risk and is never automatic, even when covered by a manifest.`] };
    }
    if (!KNOWN_KINDS.has(m.kind)) {
      return { tier: 'stage_for_approval', reasons: [`Unknown mutation kind '${m.kind}' fails closed.`] };
    }
    if (m.reversible) return { tier: 'auto', reasons: ['Exactly covered by an approved manifest and reversible.'] };
    return { tier: 'stage_for_approval', reasons: ['Covered by an approved manifest but not reversible.'] };
  }

  if (HIGH_RISK_KINDS.has(m.kind) || m.objectType === 'account') {
    return {
      tier: 'stage_for_approval',
      reasons: [`'${m.kind}' on ${m.objectType} is high-risk and has no exact standing authorization.`],
    };
  }

  if (!m.reversible) {
    return { tier: 'stage_for_approval', reasons: [`'${m.kind}' is not reversible.`] };
  }

  if (m.kind === 'pause') {
    if ((m.objectType === 'ad' || m.objectType === 'adset') && m.objectIds.length === 1) {
      return { tier: 'auto', reasons: ['Reversible pause of a single ad or ad set.'] };
    }
    return { tier: 'stage_for_approval', reasons: ['Pause is only automatic for a single ad or ad set.'] };
  }

  if (m.kind === 'budget_decrease') {
    const raw = m.payload?.newBudget;
    const newBudget = typeof raw === 'number' ? raw : NaN;
    const ceiling = auth.approvedBudgetCeiling;
    if (ceiling !== undefined && Number.isFinite(newBudget) && newBudget >= 0 && newBudget <= ceiling) {
      return { tier: 'auto', reasons: ['Reversible budget decrease within an existing approved budget.'] };
    }
    return { tier: 'stage_for_approval', reasons: ['Budget decrease is not inside an existing approved budget.'] };
  }

  return { tier: 'stage_for_approval', reasons: [`Unknown mutation kind '${m.kind}' fails closed.`] };
}
