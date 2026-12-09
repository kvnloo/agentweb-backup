import { classifyProposedMutation, ProposedMutation } from "../services/adsActionRiskPolicy";

const m = (over: Partial<ProposedMutation>): ProposedMutation => ({
  kind: "pause",
  objectType: "ad",
  objectIds: ["ad-1"],
  payload: {},
  reversible: true,
  ...over,
});

describe("ENG-3274 risk-policy classifier", () => {
  it.each([
    "budget_increase",
    "conversion_definition_change",
    "targeting_change",
    "activate",
    "account_wide_change",
  ])("AC1: %s without authorization is staged, never auto", (kind) => {
    expect(classifyProposedMutation(m({ kind, objectType: "campaign" })).tier).toBe("stage_for_approval");
  });

  it("AC1: reversible delete without authorization is staged; non-reversible delete is forbidden", () => {
    expect(classifyProposedMutation(m({ kind: "delete" })).tier).toBe("stage_for_approval");
    const auth = { approvedManifest: [{ kind: "delete", objectIds: ["ad-1"], payload: {} }] };
    expect(classifyProposedMutation(m({ kind: "delete", reversible: false }), auth).tier).toBe("forbidden");
  });

  it("AC1: high-risk kinds stay staged even with exact manifest coverage", () => {
    const auth = { approvedManifest: [{ kind: "budget_increase", objectIds: ["c-1"], payload: {} }] };
    expect(classifyProposedMutation(m({ kind: "budget_increase", objectType: "campaign", objectIds: ["c-1"] }), auth).tier).toBe("stage_for_approval");
  });

  it("AC1: account-level writes are never auto", () => {
    expect(classifyProposedMutation(m({ objectType: "account" })).tier).toBe("stage_for_approval");
  });

  it("AC2: exact manifest coverage is auto only when reversible; key order is irrelevant", () => {
    const payload = { a: 1, b: { c: 2 } };
    const auth = { approvedManifest: [{ kind: "pause", objectIds: ["c-1"], payload: { b: { c: 2 }, a: 1 } }] };
    const mut = m({ kind: "pause", objectType: "campaign", objectIds: ["c-1"], payload });
    expect(classifyProposedMutation(mut, auth).tier).toBe("auto");
    expect(classifyProposedMutation({ ...mut, reversible: false }, auth).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation({ ...mut, payload: { a: 2, b: { c: 2 } } }, auth).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation({ ...mut, objectIds: ["c-2"] }, auth).tier).toBe("stage_for_approval");
  });

  it("AC3: single ad/adset pause is auto; multi-object or campaign pause is staged", () => {
    expect(classifyProposedMutation(m({})).tier).toBe("auto");
    expect(classifyProposedMutation(m({ objectType: "adset" })).tier).toBe("auto");
    expect(classifyProposedMutation(m({ objectIds: ["a", "b"] })).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation(m({ objectType: "campaign" })).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation(m({ reversible: false })).tier).toBe("stage_for_approval");
  });

  it("AC3: budget decrease is auto only within an approved budget", () => {
    const dec = m({ kind: "budget_decrease", objectType: "adset", payload: { newBudget: 40 } });
    expect(classifyProposedMutation(dec, { approvedBudgetCeiling: 50 }).tier).toBe("auto");
    expect(classifyProposedMutation(dec, { approvedBudgetCeiling: 30 }).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation(dec).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation({ ...dec, payload: { newBudget: "x" } }, { approvedBudgetCeiling: 50 }).tier).toBe(
      "stage_for_approval",
    );
  });

  it("AC4: unknown kinds fail closed", () => {
    expect(classifyProposedMutation(m({ kind: "rename_creative" })).tier).toBe("stage_for_approval");
  });

  it("AC5: every verdict has a reason", () => {
    for (const kind of ["pause", "delete", "budget_increase", "budget_decrease", "weird"]) {
      expect(classifyProposedMutation(m({ kind })).reasons.length).toBeGreaterThan(0);
    }
  });

  it("unknown kinds stay staged even when manifest-covered", () => {
    const mut = m({ kind: "new_operation", payload: { x: 1 } });
    const auth = { approvedManifest: [{ kind: "new_operation", objectIds: ["ad-1"], payload: { x: 1 } }] };
    expect(classifyProposedMutation(mut, auth).tier).toBe("stage_for_approval");
  });

  it("budget_decrease with non-numeric newBudget is staged; numeric 0 is auto", () => {
    const auth = { approvedBudgetCeiling: 100 };
    expect(classifyProposedMutation(m({ kind: "budget_decrease", payload: { newBudget: null } }), auth).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation(m({ kind: "budget_decrease", payload: { newBudget: "50" } }), auth).tier).toBe("stage_for_approval");
    expect(classifyProposedMutation(m({ kind: "budget_decrease", payload: { newBudget: 0 } }), auth).tier).toBe("auto");
  });
});
