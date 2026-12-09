import * as gate from "../lemlistApprovalGate";
import { personOnlyApprovalsIn } from "../personOnlyApprovals";

const pushInput = { userId: "u1", sessionId: "s1", listId: "l1", campaignId: "cam_abcd1234", campaignStatus: "draft", fingerprint: "f", cohort: 5, includeUnverified: false, requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false };

describe("lemlistApprovalGate", () => {
  it("binds an approval to exactly what the card showed", () => {
    const d = gate.computePushDigest(pushInput);
    expect(gate.computePushDigest({ ...pushInput })).toBe(d);
    for (const change of [{ cohort: 6 }, { fingerprint: "g" }, { campaignStatus: "running" }, { sessionId: "s2" }, { includeUnverified: true }]) {
      expect(gate.computePushDigest({ ...pushInput, ...change })).not.toBe(d);
    }
    const s = gate.computeSettingsDigest({ userId: "u1", sessionId: "s1", accountId: "a", campaignId: "cam_abcd1234", campaignProgress: "stop" });
    expect(gate.computeSettingsDigest({ userId: "u1", sessionId: "s1", accountId: "a", campaignId: "cam_abcd1234", campaignProgress: "pause" })).not.toBe(s);
    expect(gate.newApprovalKind("push", d).startsWith(gate.approvalKindPrefix("push", d))).toBe(true);
  });

  it("the push card recommends Decline, never offers 'Let Emma decide', and names the risks", () => {
    const q = gate.buildPushQuestion({ kind: "k", listName: "List‮", campaignName: "Q1", campaignStatus: "running", cohort: 5, eligible: 10, listTotal: 12, includeUnverified: true, requiresActiveConfirmation: true, requiresUnsubscribeAcknowledgement: true, connection: { name: "Team", shared: true } });
    expect(q.allowEmmaDecide).toBe(false);
    expect(q.options[0]).toMatchObject({ id: gate.DECLINE_OPTION_ID, recommended: true });
    expect(q.question).toMatch(/ALREADY SENDING/);
    expect(q.question).toMatch(/NO UNSUBSCRIBE LINK/);
    expect(q.question).toMatch(/teammate's shared Lemlist account/);
    expect(q.question).toMatch(/first 5/);
    expect(q.question).not.toContain("‮");
  });

  it("the settings card says what changes", () => {
    const q = gate.buildSettingsQuestion({ kind: "k", campaignName: "Q1", campaignProgress: "stop", disableOutOfOffice: false, current: { campaignProgress: "continue" } });
    expect(q.question).toMatch(/stop the contact in this campaign/);
    expect(q.question).toMatch(/now: keep sending/);
    expect(q.question).toMatch(/turn on Lemlist's out-of-office detection/);
  });

  it("only a person may approve a Lemlist card (an agent self-call cannot)", () => {
    const deck = { items: [{ itemId: "i1", kind: gate.newApprovalKind("push", "d") }] } as any;
    expect(personOnlyApprovalsIn(deck, [{ itemId: "i1", verdict: gate.APPROVE_OPTION_ID }])).toEqual([{ itemId: "i1", action: "lemlist" }]);
    expect(personOnlyApprovalsIn(deck, [{ itemId: "i1", verdict: gate.DECLINE_OPTION_ID }])).toEqual([]);
  });
});
