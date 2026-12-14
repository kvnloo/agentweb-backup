import * as gate from "../lemlistApprovalGate";
import { personOnlyApprovalsIn } from "../personOnlyApprovals";

const pushInput = { userId: "u1", sessionId: "s1", listId: "l1", campaignId: "cam_abcd1234", campaignStatus: "draft", fingerprint: "f", cohort: 5, includeUnverified: false, requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false, requiresBlankAcknowledgement: false, warnings: [] as string[] };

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

  it("every field of the push approval digest changes it on its own, so an approval cannot be reused for anything else", () => {
    const d = gate.computePushDigest(pushInput);
    const changes: Array<[string, Partial<typeof pushInput>]> = [
      ["userId", { userId: "u2" }], ["sessionId", { sessionId: "s2" }], ["listId", { listId: "l2" }], ["campaignId", { campaignId: "cam_zzzz9999" }], ["campaignStatus", { campaignStatus: "running" }],
      ["fingerprint", { fingerprint: "g" }], ["cohort", { cohort: 6 }], ["includeUnverified", { includeUnverified: true }], ["requiresActiveConfirmation", { requiresActiveConfirmation: true }],
      ["requiresUnsubscribeAcknowledgement", { requiresUnsubscribeAcknowledgement: true }], ["requiresBlankAcknowledgement", { requiresBlankAcknowledgement: true }], ["warnings", { warnings: ["new"] }],
    ];
    expect(changes.map(c => c[0]).sort()).toEqual(Object.keys(pushInput).sort()); // the table names every field of the input
    for (const [name, change] of changes) expect([name, gate.computePushDigest({ ...pushInput, ...change }) === d]).toEqual([name, false]);
    expect(gate.computePushDigest({ ...pushInput })).toBe(d);
  });

  it("every field of the settings approval digest changes it on its own, and 'not given' differs from false", () => {
    const base = { userId: "u1", sessionId: "s1", accountId: "lemlist-u1", campaignId: "cam_abcd1234", campaignProgress: "stop", disableOutOfOffice: false };
    const d = gate.computeSettingsDigest(base);
    for (const [name, change] of [["userId", { userId: "u2" }], ["sessionId", { sessionId: "s2" }], ["accountId", { accountId: "lemlist-u2" }], ["campaignId", { campaignId: "cam_zzzz9999" }], ["campaignProgress", { campaignProgress: "pause" }], ["disableOutOfOffice", { disableOutOfOffice: true }]] as const) {
      expect([name, gate.computeSettingsDigest({ ...base, ...change }) === d]).toEqual([name, false]);
    }
    expect(gate.computeSettingsDigest({ ...base, disableOutOfOffice: undefined })).not.toBe(d);
    expect(gate.computeSettingsDigest({ ...base, campaignProgress: undefined })).not.toBe(d);
    expect(gate.computeSettingsDigest({ ...base })).toBe(d);
  });

  it("an approval kind carries the action and the digest, so a push approval is not a settings approval", () => {
    const d = gate.computePushDigest(pushInput);
    expect(gate.approvalKindPrefix("push", d)).not.toBe(gate.approvalKindPrefix("settings", d));
    expect(gate.approvalKindPrefix("push", d)).not.toBe(gate.approvalKindPrefix("push", gate.computePushDigest({ ...pushInput, listId: "l2" })));
    expect(gate.newApprovalKind("push", d)).not.toBe(gate.newApprovalKind("push", d)); // a fresh random tail every time
  });

  it("the push card recommends Decline, never offers 'Let Emma decide', and names the risks", () => {
    const q = gate.buildPushQuestion({ kind: "k", listName: "List‮", campaignName: "Q1", campaignStatus: "running", cohort: 5, eligible: 10, listTotal: 12, includeUnverified: true, requiresActiveConfirmation: true, requiresUnsubscribeAcknowledgement: true, connection: { name: "Team", shared: true } });
    expect(q.allowEmmaDecide).toBe(false);
    expect(q.options[0]).toMatchObject({ id: gate.DECLINE_OPTION_ID, recommended: true });
    expect(q.question).toMatch(/ALREADY SENDING/);
    expect(q.question).toMatch(/NO UNSUBSCRIBE LINK/);
    expect(q.question).toMatch(/teammate's shared Lemlist account/);
    expect(q.question).toMatch(/this adds 5 of them/);
    expect(q.question).not.toContain("‮");
  });

  // Seen live 2026-12-14: with auto-launch off, contacts added to a running campaign wait in Lemlist, while the card said they start receiving email.
  it("a running campaign whose contacts wait for a launch in Lemlist is not described as already sending", () => {
    const base = { kind: "k", listName: "List", campaignName: "Q1", campaignStatus: "running", cohort: 2, eligible: 2, listTotal: 2, includeUnverified: false, requiresActiveConfirmation: true, requiresUnsubscribeAcknowledgement: false, connection: { name: "Team", shared: false } };
    const all = gate.buildPushQuestion({ ...base, launchWait: "all" }).question;
    expect(all).toMatch(/auto-launch is off: the contacts you add wait in Lemlist, unsent, until someone launches them there/);
    expect(all).not.toMatch(/ALREADY SENDING|start receiving email/);
    const some = gate.buildPushQuestion({ ...base, launchWait: "some" }).question;
    expect(some).toMatch(/only takes contacts whose email Lemlist has checked: the ones you add may wait, unsent/);
    expect(some).not.toMatch(/ALREADY SENDING/);
    const unknown = gate.buildPushQuestion({ ...base, launchWait: "unknown", requiresUnsubscribeAcknowledgement: true }).question;
    expect(unknown).toMatch(/added contacts may be emailed right away\. If its auto-launch is off in Lemlist, they wait, unsent/);
    expect(unknown).toMatch(/NO UNSUBSCRIBE LINK: recipients get them with no way to opt out/);
    expect(unknown).not.toMatch(/ALREADY SENDING|already sending/);
  });

  it("the push digest changes with what the card says about waiting, so an approval does not survive a change of auto-launch", () => {
    const waiting = gate.computePushDigest({ ...pushInput, launchWait: "all" });
    expect(waiting).not.toBe(gate.computePushDigest(pushInput));
    expect(waiting).not.toBe(gate.computePushDigest({ ...pushInput, launchWait: "unknown" }));
  });

  it("every push card says that contacts already in another Lemlist campaign are skipped", () => {
    const q = gate.buildPushQuestion({ kind: "k", listName: "List", campaignName: "Q1", campaignStatus: "draft", cohort: 5, eligible: 10, listTotal: 12, includeUnverified: false, requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false, connection: { name: "Team", shared: false } });
    expect(q.question).toContain("Any this push finds already in another Lemlist campaign are skipped, and AgentWeb then stops emailing them from this list.");
  });

  it("the push card says how many contacts are left out for a missing variable, and which", () => {
    const base = { kind: "k", listName: "List", campaignName: "Q1", campaignStatus: "draft", cohort: 5, eligible: 10, listTotal: 12, includeUnverified: false, requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false, connection: { name: "Team", shared: false } };
    const q = gate.buildPushQuestion({ ...base, skipped: { missing_firstName: 2, missing_companyName: 1, missing_jobTitle: 0 } });
    expect(q.question).toContain("2 contacts are left out because they have no firstName and the campaign's emails use {{firstName}}");
    expect(q.question).toContain("1 contact is left out because it has no companyName and the campaign's emails use {{companyName}}");
    expect(q.question).not.toMatch(/jobTitle/);
    expect(gate.buildPushQuestion(base).question).not.toMatch(/left out/);
    expect(gate.buildPushQuestion({ ...base, skipped: { [`missing_${"x\ny".repeat(20)}`]: 1, ["odd\nreason"]: 1 } }).question).not.toMatch(/\n/); // names are ours, but never a line break
  });

  it("the push card says every other reason contacts are left out, with its count", () => {
    const base = { kind: "k", listName: "List", campaignName: "Q1", campaignStatus: "draft", cohort: 5, eligible: 10, listTotal: 30, includeUnverified: false, requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false, connection: { name: "Team", shared: false } };
    const q = gate.buildPushQuestion({ ...base, skipped: { no_email: 1, invalid_email: 2, do_not_contact: 3, undeliverable: 4, unverified: 5, already_pushed: 6, duplicate: 7, unsafe_text: 8 } }).question;
    expect(q).toContain("Left out of this list: 1 with no email address, 2 with an email address that is not valid, 3 marked do-not-contact or opted out, 4 with an undeliverable email address, 5 with an email address that is not verified, 6 already added to this campaign, 7 repeating an address already counted, 8 with text in a field that cannot safely go into an email.");
    expect(q).not.toMatch(/do_not_contact|unsafe_text/);
    expect(gate.buildPushQuestion({ ...base, skipped: {} }).question).not.toMatch(/Left out/);
  });

  it("the push card repeats every warning of the preview, and says plainly when approving accepts an empty gap", () => {
    const base = { kind: "k", listName: "List", campaignName: "Q1", campaignStatus: "draft", cohort: 5, eligible: 10, listTotal: 12, includeUnverified: false, requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false, connection: { name: "Team", shared: false } };
    const warnings = ["The campaign's emails use {{icebreaker}}, which AgentWeb does not send: it renders blank for every contact.", "The campaign's emails could not be read, so contacts were NOT checked.\nSecond line"];
    const q = gate.buildPushQuestion({ ...base, warnings, requiresBlankAcknowledgement: true }).question;
    expect(q).toContain("Warning: The campaign's emails use {{icebreaker}}, which AgentWeb does not send");
    expect(q).toContain("Warning: The campaign's emails could not be read, so contacts were NOT checked. Second line");
    expect(q).toContain("Approving accepts that these emails may go out with an EMPTY GAP");
    expect(q).not.toMatch(/\n/);
    expect(gate.buildPushQuestion(base).question).not.toMatch(/Warning:|EMPTY GAP/);
  });

  it("the settings card says what changes", () => {
    const q = gate.buildSettingsQuestion({ kind: "k", campaignName: "Q1", campaignProgress: "stop", disableOutOfOffice: false, current: { campaignProgress: "continue" }, connection: { name: "Lemlist (KeenSight)", shared: false } });
    expect(q.question).toMatch(/stop the contact in this campaign/);
    expect(q.question).toMatch(/now: keep sending/);
    expect(q.question).toMatch(/turn on Lemlist's out-of-office detection/);
  });

  it("the settings card says which Lemlist account is changed, and says so when it is a teammate's shared one", () => {
    const own = gate.buildSettingsQuestion({ kind: "k", campaignName: "Q1", campaignProgress: "stop", current: {}, connection: { name: "Lemlist (KeenSight)", shared: false } });
    expect(own.question).toContain('in your Lemlist account "Lemlist (KeenSight)"');
    expect(own.question).not.toMatch(/teammate/);
    const shared = gate.buildSettingsQuestion({ kind: "k", campaignName: "Q1", campaignProgress: "stop", current: {}, connection: { name: "Team Lemlist", shared: true } });
    expect(shared.question).toContain('in a teammate\'s shared Lemlist account "Team Lemlist"');
    expect(shared.question).not.toContain("your Lemlist account");
  });

  it("the account name on the settings card is made safe like the other card text (no markup, no direction override)", () => {
    const q = gate.buildSettingsQuestion({ kind: "k", campaignName: "Q1\u202e", campaignProgress: "stop", current: {}, connection: { name: "Evil\u202e <b>name</b>\n", shared: false } });
    expect(q.question).not.toMatch(/\u202e|\n/);
  });

  it("only a person may approve a Lemlist card (an agent self-call cannot)", () => {
    const deck = { items: [{ itemId: "i1", kind: gate.newApprovalKind("push", "d") }] } as any;
    expect(personOnlyApprovalsIn(deck, [{ itemId: "i1", verdict: gate.APPROVE_OPTION_ID }])).toEqual([{ itemId: "i1", action: "lemlist" }]);
    expect(personOnlyApprovalsIn(deck, [{ itemId: "i1", verdict: gate.DECLINE_OPTION_ID }])).toEqual([]);
  });
});
