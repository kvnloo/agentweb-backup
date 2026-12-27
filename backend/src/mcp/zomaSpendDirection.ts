/**
 * Which way a previewed change moves spend, for the Databricks approval check (zomaDatabricksApproval.ts). No imports
 * beyond types, so every provider can use it.
 */

/**
 * Field names that can change what an existing item spends: budgets, bids, costs, spend caps, amounts and schedules.
 * Matched on any key of an UPDATE, case-insensitively, so a field added later needs an approval rather than slipping
 * through. From the arguments alone a cut cannot be told from a raise, so both need one; a tool that read the current
 * amount can prove a cut (spendCannotRise below).
 */
export const SPEND_FIELD = /budget|bid|cost|spend|amount|micro|cap|start_time|end_time|schedule/i;

/**
 * Change kinds (campaignChangeRiskPolicy) that cannot raise spend. A budget decrease is one only when the provider
 * read the current amount (an unreadable one is classified as an increase); bids are never here because a bid
 * adjustment does not say which way it goes.
 */
const CANNOT_RAISE_KINDS: ReadonlySet<string> = new Set(['budget_decrease', 'pause', 'creative_copy_edit', 'targeting']);
/** Of the spend-bearing request fields, only budgets and spend limits can be a proven cut; bids, costs and schedules cannot. */
const BUDGET_KEY = /budget|spend_cap|^amount$/i;

/**
 * True when a previewed change provably cannot raise spend: it lowers a budget or spend limit, and anything else in it
 * is spend-neutral. Decided at preview time from the provider's classification (which compared the proposed amount
 * with the amount it read) and the request's own field names. The preview_token binds both the proposed values and
 * the state they were compared with, so a confirm that differs gets a new preview instead.
 * Such a change needs no browser approval on Databricks (Harsha's condition covers increases and activation).
 */
export function spendCannotRise(changes: ReadonlyArray<{ kind: string }>, requestKeys: readonly string[]): boolean {
  if (!changes.length || !changes.some((c) => c.kind === 'budget_decrease')) return false;
  if (!changes.every((c) => CANNOT_RAISE_KINDS.has(c.kind))) return false;
  return requestKeys.filter((k) => SPEND_FIELD.test(k)).every((k) => BUDGET_KEY.test(k));
}
