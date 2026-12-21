/**
 * ENG-962 — read-only CRM sequence summaries for `list_crm_sequences`.
 *
 * Pure module — no network, no DynamoDB, no service imports. It shapes the
 * existing `/api/crm/sequences` read payloads into the tool's contract:
 *
 * - `is_sending` is true ONLY for `active` sequences, because the drip worker
 *   mails nothing for draft/paused/archived sequences.
 * - `audience` reports the field the drip worker actually reads
 *   (`autoEnrollListIds`), never the aspirational `enrollmentTrigger`.
 *
 * There is deliberately no send surface here — no create/activate/pause.
 * Those live behind the send-safety gate in the sibling ENG-442 work
 * (manage_crm_sequence, ENG-963/964) and must never be added to this module.
 */

import { outreachGateStarted, outreachGateDateText } from "./outreachGateConfig";
import { effectiveSendWindow, sendWindowForTool } from "./dripSendWindowSetting";

export interface SequenceSummaryInput {
  sequenceId?: string;
  name?: string;
  status?: string;
  campaignType?: string;
  steps?: unknown[];
  enrollmentTrigger?: { type?: string; listId?: string; lifecycleStage?: string };
  autoEnrollListIds?: unknown;
  allowUnvalidated?: boolean;
  sendWindow?: unknown;
  createdAt?: string;
  updatedAt?: string;
}

export interface SequenceSummary {
  sequence_id?: string;
  name?: string;
  status?: string;
  campaign_type?: string;
  step_count: number;
  audience: string;
  is_sending: boolean;
  allow_unvalidated: boolean;
  sending_note?: string;
  /** When email steps may go out (null: any hour, unpaced). */
  send_window: Record<string, unknown> | null;
  created_at?: string;
  updated_at?: string;
}

/**
 * Human-readable description of who a sequence actually enrolls.
 * Reads `autoEnrollListIds` first — that is the field the drip worker queries
 * (`getSequencesByAutoEnrollList`). The `enrollmentTrigger` is reported only
 * as secondary context, so an `active` sequence with no auto-enroll lists is
 * never described as reaching leads it cannot mail.
 */
export function describeSequenceAudience(sequence: SequenceSummaryInput): string {
  const parts: string[] = [];
  const autoLists = sequence?.autoEnrollListIds;
  if (Array.isArray(autoLists) && autoLists.length > 0) {
    parts.push(`auto-enrolling new leads from: ${autoLists.join(", ")}`);
  } else {
    parts.push("manual enrollment only — no auto-enroll lists, so no new leads are being added");
  }

  const trigger = sequence?.enrollmentTrigger;
  if (trigger?.type === "list_membership" && trigger.listId) {
    parts.push(`trigger: leads in list ${trigger.listId}`);
  } else if (trigger?.type === "lifecycle_change" && trigger.lifecycleStage) {
    parts.push(`trigger: leads entering lifecycle "${trigger.lifecycleStage}"`);
  }

  return parts.join(", ");
}

export function summarizeSequence(sequence: SequenceSummaryInput): SequenceSummary {
  return {
    sequence_id: sequence?.sequenceId,
    name: sequence?.name,
    status: sequence?.status,
    campaign_type: sequence?.campaignType,
    step_count: Array.isArray(sequence?.steps) ? sequence.steps.length : 0,
    audience: describeSequenceAudience(sequence),
    is_sending: sequence?.status === "active",
    // ENG-3401: active does not mean every lead is being emailed. From the gate date on, email steps of NEWLY enrolled leads whose address has no passing validation are HELD (nothing is
    // sent to them) unless the sequence allows unvalidated leads; leads enrolled earlier, or that came in by a form or webhook WITH an email address a person gave (even if it is later corrected), are not held; a webhook lead that came with only a LinkedIn profile is held until an address passes validation.
    allow_unvalidated: sequence?.allowUnvalidated === true,
    ...(sequence?.status === "active" && sequence?.allowUnvalidated !== true && outreachGateStarted()
      ? { sending_note: `Leads enrolled from ${outreachGateDateText()} on whose address has no passing email validation are held (nothing is sent to them) until validated, or until the sequence is set to allow unvalidated leads. Leads enrolled before that date, or that came in by a form or webhook, are not held and are still being emailed.` }
      : {}),
    send_window: sendWindowForTool(effectiveSendWindow(sequence?.sendWindow).window),
    created_at: sequence?.createdAt,
    updated_at: sequence?.updatedAt,
  };
}
