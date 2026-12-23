import { buildLemlistLead, LemlistPushService, MAX_COHORT, OTHER_CAMPAIGN_NOTE, type LemlistPushDeps } from "../lemlistPush";
import { LemlistApiError } from "../lemlistService";
import { buildLemlistMarker, verifyLemlistMarker, isMarkedForLemlistCampaign, isPushedToLemlist, LEMLIST_ELSEWHERE_KEY } from "../lemlistMarkers";
import { createHmac } from "crypto";

// Markers are signed with a key derived from the server secret: give the whole file one, and put the environment back afterwards.
const savedSecrets = { webhook: process.env.LEMLIST_WEBHOOK_SECRET, jwt: process.env.JWT_SECRET };
beforeEach(() => { process.env.LEMLIST_WEBHOOK_SECRET = "push-test-secret"; });
afterAll(() => {
  for (const [key, v] of [["LEMLIST_WEBHOOK_SECRET", savedSecrets.webhook], ["JWT_SECRET", savedSecrets.jwt]] as const) { if (v === undefined) delete process.env[key]; else process.env[key] = v; }
});

const ACC = "lemlist-u1";
const CAMPAIGN = { id: "cam_abcd1234", name: "Q1 outbound", status: "draft", hasError: false };
const deliverable = { email_validation: { status: "deliverable" } };
const lead = (n: number, extra: any = {}) => ({ listId: "l1", leadId: `d${n}`, email: `p${n}@acme.com`, firstName: `P${n}`, company: "Acme", website: "https://www.acme.com/x", customFields: deliverable, ...extra });

function setup(leads: any[], over: Partial<LemlistPushDeps> = {}, lemlist: Partial<LemlistPushDeps["lemlist"]> = {}) {
  const store = new Map<string, any>(leads.map(l => [l.leadId, { ...l }]));
  let enabled = true;
  const deps: jest.Mocked<LemlistPushDeps> = {
    getList: jest.fn(async () => ({ listId: "l1", name: "KeenSight targets", userId: "u1" })),
    canEdit: jest.fn(async () => true),
    resolveKey: jest.fn(async () => ({ ok: true as const, apiKey: "k", ownerUserId: "u1", accountId: ACC, accountName: "Lemlist (KeenSight)" })),
    reportFailure: jest.fn(async () => "not_an_auth_error" as const),
    readLeads: jest.fn(async () => [...store.values()].map(l => ({ ...l }))),
    readLeadConsistent: jest.fn(async (_l, id) => (store.has(id) ? { ...store.get(id) } : null)),
    writeMarker: jest.fn(async (_l, id, key, marker) => { const l = store.get(id); l.system = { ...(l.system ?? {}), [key]: marker }; }),
    lemlist: {
      listCampaigns: jest.fn(async () => [CAMPAIGN]),
      getReplySettings: jest.fn(async () => ({ campaignProgress: "stop" as const, disableOutOfOffice: false, addUnsubscribeLink: true })),
      getSequences: jest.fn(async () => [{ sequenceId: "seq_abcd1234", index: 0, type: "email", delayDays: 0, subject: "Hello", message: "<p>Hello</p>" }] as any[]),
      addLead: jest.fn(async (_k, _c, input) => ({ result: "added" as const, leadId: `lea_${input.email.replace(/\W/g, "").slice(0, 10)}` })),
      ...lemlist,
    },
    secret: "test-secret",
    enabled: jest.fn(() => enabled),
    outreachPaused: jest.fn(async () => null),
    now: () => new Date("2026-12-09T12:00:00.000Z"),
    ...over,
  } as any;
  return { deps, store, svc: new LemlistPushService(deps), setEnabled: (v: boolean) => { enabled = v; } };
}
const ACK = { lawfulBasis: true };

describe("buildLemlistLead", () => {
  it("maps CRM fields to Lemlist's and derives the company domain", () => {
    expect(buildLemlistLead(lead(1, { lastName: "Lee", title: "CFO", phone: "+1 555", linkedin: "https://www.linkedin.com/in/p1" }))).toEqual({ ok: true, input: {
      email: "p1@acme.com", firstName: "P1", lastName: "Lee", companyName: "Acme", jobTitle: "CFO", phone: "+1 555", linkedinUrl: "https://www.linkedin.com/in/p1", companyDomain: "acme.com",
    } });
  });
  it("refuses template syntax or markup in a value rather than sending it into the customer's email", () => {
    expect(buildLemlistLead(lead(1, { firstName: "{{evil}}" }))).toEqual({ ok: false, reason: "unsafe_text" });
    expect(buildLemlistLead(lead(1, { company: "<a href=x>" }))).toEqual({ ok: false, reason: "unsafe_text" });
    expect(buildLemlistLead(lead(1, { email: "not-an-email" }))).toEqual({ ok: false, reason: "invalid_email" });
    expect(buildLemlistLead(lead(1, { linkedin: "javascript:alert(1)" }))).toMatchObject({ ok: true, input: expect.not.objectContaining({ linkedinUrl: expect.anything() }) });
  });
});

describe("LemlistPushService.preview", () => {
  it("counts who can be added and why others are skipped, and caps the cohort", async () => {
    const { svc } = setup([
      lead(1), lead(2), lead(3, { contactStatus: "unsubscribed" }), lead(4, { customFields: {} }), lead(5, { customFields: { email_validation: { status: "undeliverable" } } }),
      lead(6, { email: "p1@acme.com" }), lead(7, { system: { lemlist_cam_abcd1234: buildLemlistMarker({ campaignId: "cam_abcd1234", accountId: ACC, email: "p7@acme.com" }) } }), lead(8, { email: "p3@acme.com" }),
    ]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id, cohort: 1 });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list).toMatchObject({ total: 8, eligible: 2, skipped: { do_not_contact: 2, unverified: 1, undeliverable: 1, duplicate: 1, already_pushed: 1 } });
    expect(r.preview.cohort).toEqual({ chosen: 1, max: MAX_COHORT });
    expect(r.preview.canStart).toBe(true);
    expect(typeof r.preview.token).toBe("string");
  });

  it("a marker with no valid signature does not make a contact 'already pushed' (anyone who edits a list can write one), a signed one does", async () => {
    const unsigned = { pushedAt: "2026-12-01T00:00:00.000Z", accountId: ACC, email: "p1@acme.com", state: "pushed" };
    const tampered = { ...buildLemlistMarker({ campaignId: "cam_abcd1234", accountId: ACC, email: "p2@acme.com" }), email: "p9@acme.com" };
    const otherCampaignsMarker = buildLemlistMarker({ campaignId: "cam_zzzz9999", accountId: ACC, email: "p3@acme.com" });
    const { svc } = setup([
      lead(1, { system: { lemlist_cam_abcd1234: unsigned } }),
      lead(2, { system: { lemlist_cam_abcd1234: tampered } }),
      lead(3, { system: { lemlist_cam_abcd1234: otherCampaignsMarker } }), // a real marker copied under this campaign's key
      lead(4, { system: { lemlist_cam_abcd1234: buildLemlistMarker({ campaignId: "cam_abcd1234", accountId: ACC, email: "p4@acme.com" }) } }),
    ]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list).toMatchObject({ total: 4, eligible: 3 });
    expect(r.preview.list.skipped).toEqual({ already_pushed: 1 });
  });

  it("a valid marker copied onto ANOTHER lead of the list does not make that lead 'already pushed' (it is for another address), the right lead stays pushed", async () => {
    const annsMarker = buildLemlistMarker({ campaignId: "cam_abcd1234", accountId: ACC, email: "p1@acme.com" });
    const { svc } = setup([
      lead(1, { system: { lemlist_cam_abcd1234: annsMarker } }),
      lead(2, { system: { lemlist_cam_abcd1234: annsMarker } }), // p1's marker copied onto p2
      lead(3),
    ]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list.skipped).toEqual({ already_pushed: 1 });
    expect(r.preview.list.eligible).toBe(2);
  });

  it("refuses to preview when the server cannot sign its push records (fail closed)", async () => {
    const { svc } = setup([lead(1)]);
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    delete process.env.JWT_SECRET;
    expect(await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id })).toMatchObject({ ok: false, status: 503, code: "secret_unavailable" });
  });

  it("every preview says that contacts already in another Lemlist campaign are skipped", async () => {
    const { svc } = setup([lead(1)]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.notes).toEqual([OTHER_CAMPAIGN_NOTE]);
    expect(OTHER_CAMPAIGN_NOTE).toMatch(/already in another Lemlist campaign are skipped/);
  });

  it("warns when replies do not stop the campaign or out-of-office detection is off, and asks for confirmation for a running campaign with no unsubscribe link", async () => {
    const { svc } = setup([lead(1)], {}, {
      listCampaigns: jest.fn(async () => [{ ...CAMPAIGN, status: "running" }]),
      getReplySettings: jest.fn(async () => ({ campaignProgress: "continue" as const, disableOutOfOffice: true, addUnsubscribeLink: false })),
    });
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.requiresActiveConfirmation).toBe(true);
    expect(r.preview.requiresUnsubscribeAcknowledgement).toBe(true);
    expect(r.preview.warnings.join(" ")).toMatch(/continue.*rather than stop/);
    expect(r.preview.warnings.join(" ")).toMatch(/out-of-office detection is off/);
  });

  it("blocks an archived campaign, refuses an unknown one, and refuses someone who cannot edit the list", async () => {
    const archived = setup([lead(1)], {}, { listCampaigns: jest.fn(async () => [{ ...CAMPAIGN, status: "archived" }]) });
    const r = await archived.svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    expect(r.ok && r.preview.canStart).toBe(false);
    expect(await setup([lead(1)]).svc.preview("u1", { listId: "l1", campaignId: "cam_zzzz9999" })).toMatchObject({ ok: false, status: 404, code: "campaign_not_found" });
    expect(await setup([lead(1)], { canEdit: jest.fn(async () => false) }).svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id })).toMatchObject({ ok: false, status: 403 });
  });

  it("still previews when the reply settings cannot be read (plan below Email Pro)", async () => {
    const { svc } = setup([lead(1)], {}, { getReplySettings: jest.fn().mockRejectedValue(new LemlistApiError("402", 402)) });
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    expect(r.ok && r.preview.warnings.join(" ")).toMatch(/could not be read/);
  });

  it("asks which connection when several are available", async () => {
    const { svc } = setup([lead(1)], { resolveKey: jest.fn(async () => ({ ok: false as const, reason: "choose" as const, message: "choose", candidates: [{ accountId: "lemlist-u2", ownerUserId: "u2", accountName: "Team" }] })) });
    expect(await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id })).toMatchObject({ ok: false, status: 409, code: "choose_connection", details: [{ accountId: "lemlist-u2", shared: true }] });
  });
});

describe("LemlistPushService: a contact without a value for a variable the emails use is left out (B4)", () => {
  const step = (subject: string, message = "") => ({ sequenceId: "seq_abcd1234", index: 0, type: "email", delayDays: 0, subject, message });
  const withSequence = (steps: any[], leads: any[]) => setup(leads, {}, { getSequences: jest.fn(async () => steps) });
  async function previewToken(svc: LemlistPushService) {
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    return r.preview.token;
  }

  it("excludes a contact with an empty first name when step 1 uses {{firstName}}, counts it as missing_firstName, and lets the others through", async () => {
    const { svc } = withSequence([step("Hi {{firstName}}", "<p>Hello {{firstName}}</p>")], [lead(1), lead(2, { firstName: "" }), lead(3, { firstName: undefined }), lead(4)]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list).toMatchObject({ total: 4, eligible: 2, skipped: { missing_firstName: 2 } });
    expect(r.preview.sequence).toEqual({ variables: ["firstName"], required: ["firstName"], unchecked: [] });
    expect(r.preview.cohort.chosen).toBe(2);
  });

  it("checks every field the emails use, reports each contact once under the first field it lacks, and passes a contact that has them all", async () => {
    const { svc } = withSequence([step("{{firstName}} at {{companyName}}", "<p>{{jobTitle}}, {{lastName}}</p>")], [
      lead(1, { lastName: "Lee", title: "CFO" }),
      lead(2, { firstName: "", company: "", lastName: "Lee", title: "CFO" }), // two fields missing: counted once, under the first
      lead(3, { company: "", lastName: "Lee", title: "CFO" }),
      lead(4, { lastName: "Lee" }), // no job title
      lead(5, { lastName: "Lee", title: "CFO" }),
    ]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list.skipped).toEqual({ missing_firstName: 1, missing_companyName: 1, missing_jobTitle: 1 });
    expect(r.preview.list.eligible).toBe(2);
  });

  it("does not exclude anyone for a field the emails do not use, or that has a fallback", async () => {
    const noUse = withSequence([step("Hello", "<p>No variables here.</p>")], [lead(1, { firstName: "" }), lead(2, { company: "" })]);
    const a = await noUse.svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!a.ok) throw new Error(a.message);
    expect(a.preview.list).toMatchObject({ eligible: 2, skipped: {} });
    const fallback = withSequence([step("Hi {{firstName|there}}")], [lead(1, { firstName: "" })]);
    const b = await fallback.svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!b.ok) throw new Error(b.message);
    expect(b.preview.list.eligible).toBe(1);
    expect(b.preview.sequence).toMatchObject({ required: [], variables: ["firstName"] });
  });

  it("a value that was refused (a LinkedIn address that is not one) counts as missing when the emails use it", async () => {
    const { svc } = withSequence([step("{{linkedinUrl}}")], [lead(1, { linkedin: "javascript:alert(1)" }), lead(2, { linkedin: "https://www.linkedin.com/in/p2" })]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list).toMatchObject({ eligible: 1, skipped: { missing_linkedinUrl: 1 } });
  });

  it("warns about variables it cannot check, blocks a probable misspelling as the Smartlead push does, and excludes nobody for either", async () => {
    const { svc } = withSequence([step("{{icebreaker}} {{firstname}}", "<p>{{firstName}}</p>")], [lead(1)]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.warnings.join("\n")).toMatch(/\{\{icebreaker\}\}, which AgentWeb does not send: it renders blank for every contact/);
    expect(r.preview.blocks.join("\n")).toMatch(/\{\{firstname\}\}, which is spelled differently from the field AgentWeb sends \(firstName\)/);
    expect(r.preview.canStart).toBe(false);
    expect(r.preview.list.eligible).toBe(1);
    expect(r.preview.sequence?.unchecked).toEqual(["icebreaker"]);
  });

  describe("an email that could render blank for every contact is not started without its own acknowledgement", () => {
    const BLANK = { lawfulBasis: true, blankFieldsAccepted: true };
    const preview = async (svc: LemlistPushService) => {
      const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
      if (!r.ok) throw new Error(r.message);
      return r.preview;
    };

    it.each([
      ["a variable AgentWeb sends no value for", async () => [step("Hi", "<p>{{icebreaker}}</p>")]],
      ["emails that cannot be read", async () => { throw new LemlistApiError("boom", 500); }],
      ["steps with no text at all", async () => [step("", "")]],
      ["no steps", async () => []],
    ])("%s: needs it, and refuses without it", async (_what, getSequences) => {
      const { svc, deps } = setup([lead(1)], {}, { getSequences: jest.fn(getSequences as any) });
      const p = await preview(svc);
      expect(p.requiresBlankAcknowledgement).toBe(true);
      expect(p.canStart).toBe(true);
      expect(await svc.start("u1", { token: p.token, acknowledgements: ACK })).toMatchObject({ ok: false, status: 400, code: "acknowledgement_required" });
      expect(deps.lemlist.addLead).not.toHaveBeenCalled();
      expect(await svc.start("u1", { token: p.token, acknowledgements: BLANK })).toMatchObject({ ok: true, added: 1 });
    });

    it("steps with no text are said to be unchecked", async () => {
      const p = await preview(setup([lead(1)], {}, { getSequences: jest.fn(async () => []) }).svc);
      expect(p.warnings.join("\n")).toMatch(/No email text was found.*NOT checked/);
      expect(p.sequence).toBeUndefined();
    });

    it("a fallback, a guard, {{email}} and fields that are checked per contact need none", async () => {
      const { svc } = withSequence([step("{{firstName}} {{email}}", "{{icebreaker|hello}} {% if ps %}{{ps}}{% endif %}")], [lead(1)]);
      const p = await preview(svc);
      expect(p.requiresBlankAcknowledgement).toBe(false);
      expect(p.warnings).toEqual([]);
      expect(await svc.start("u1", { token: p.token, acknowledgements: ACK })).toMatchObject({ ok: true, added: 1 });
    });

    it("names at most ten variables and counts the rest", async () => {
      const message = Array.from({ length: 13 }, (_, i) => `{{custom${i}}}`).join(" ");
      const p = await preview(withSequence([step("x", message)], [lead(1)]).svc);
      expect(p.warnings[0]).toContain("{{custom9}} and 3 more");
      expect(p.warnings[0]).not.toContain("{{custom10}}");
    });

    it.each([
      ["a new variable with no value", [step("Hi {{icebreaker}} {{ps}}")], /now use \{\{icebreaker\}\}, \{\{ps\}\}, which AgentWeb does not send/],
      ["a misspelled field", [step("Hi {{icebreaker}} {{firstname}}")], /spelled differently/],
    ])("start refuses when the emails were edited since the preview to use %s", async (_what, edited, message) => {
      const state = { steps: [step("Hi {{icebreaker}}")] as any[] };
      const { svc, deps } = setup([lead(1)], {}, { getSequences: jest.fn(async () => state.steps) });
      const p = await preview(svc);
      state.steps = edited;
      const r = await svc.start("u1", { token: p.token, acknowledgements: BLANK });
      expect(r).toMatchObject({ ok: false, status: 409, code: "campaign_changed" });
      expect((r as any).message).toMatch(message);
      expect(deps.lemlist.addLead).not.toHaveBeenCalled();
    });

    it("start refuses when the emails had text at the preview and have none now, and proceeds when unchanged", async () => {
      const state = { steps: [step("Hello")] as any[] };
      const { svc, deps } = setup([lead(1)], {}, { getSequences: jest.fn(async () => state.steps) });
      const p = await preview(svc);
      state.steps = [];
      expect(await svc.start("u1", { token: p.token, acknowledgements: ACK })).toMatchObject({ ok: false, code: "campaign_changed" });
      expect(deps.lemlist.addLead).not.toHaveBeenCalled();
      state.steps = [step("Hello")];
      expect(await svc.start("u1", { token: p.token, acknowledgements: ACK })).toMatchObject({ ok: true });
    });

    it("a correctly signed token without the two fields is not valid", async () => {
      const { svc } = withSequence([step("Hello")], [lead(1)]);
      const [body] = (await preview(svc)).token.split(".");
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      for (const bad of [{ requiresBlankAcknowledgement: undefined }, { requiresBlankAcknowledgement: "no" }, { blankHash: undefined }]) {
        const forged = Buffer.from(JSON.stringify({ ...payload, ...bad })).toString("base64url");
        const sig = createHmac("sha256", "test-secret").update(`lemlist-push:v1:${forged}`).digest("base64url");
        expect(await svc.start("u1", { token: `${forged}.${sig}`, acknowledgements: ACK })).toMatchObject({ ok: false, code: "invalid_token" });
      }
    });
  });

  it("when the emails cannot be read, nobody is excluded for it and the preview says the contacts were not checked", async () => {
    const { svc } = setup([lead(1, { firstName: "" })], {}, { getSequences: jest.fn().mockRejectedValue(new LemlistApiError("boom", 500)) });
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list.eligible).toBe(1);
    expect(r.preview.sequence).toBeUndefined();
    expect(r.preview.warnings.join("\n")).toMatch(/NOT checked for the variables/);
  });

  it("start leaves out a contact whose value was removed since the preview, and the push adds only the others", async () => {
    const { svc, store, deps } = withSequence([step("Hi {{firstName}}")], [lead(1), lead(2)]);
    const token = await previewToken(svc);
    store.get("d1").firstName = "";
    const r = await svc.start("u1", { token, acknowledgements: ACK });
    expect(r).toMatchObject({ ok: true, added: 1, skipped: { missing_firstName: 1 } });
    expect((deps.lemlist.addLead as jest.Mock).mock.calls.map((c: any[]) => c[2].email)).toEqual(["p2@acme.com"]);
  });

  it("start refuses, asking for a new preview, when the emails were edited to use a field the contacts were not checked for", async () => {
    const state = { steps: [step("Hi {{firstName}}")] as any[] };
    const { svc, deps } = setup([lead(1)], {}, { getSequences: jest.fn(async () => state.steps) });
    const token = await previewToken(svc);
    state.steps = [step("Hi {{firstName}}, about {{companyName}}")];
    const r = await svc.start("u1", { token, acknowledgements: ACK });
    expect(r).toMatchObject({ ok: false, status: 409, code: "campaign_changed" });
    expect((r as any).message).toMatch(/now use \{\{companyName\}\}/);
    expect(deps.lemlist.addLead).not.toHaveBeenCalled();
    // emails edited to use FEWER fields, or an unreadable sequence at start, do not block
    state.steps = [step("Hello")];
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: true });
  });

  it("a token whose list of required fields was altered is not valid (its signature no longer matches), and neither is a correctly signed one with a malformed list", async () => {
    const { svc } = withSequence([step("Hi {{firstName}}")], [lead(1)]);
    const token = await previewToken(svc);
    const [body, sig] = token.split(".");
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    expect(payload.requiredFields).toEqual(["firstName"]);
    const sign = (b: string) => createHmac("sha256", "test-secret").update(`lemlist-push:v1:${b}`).digest("base64url");
    for (const bad of [undefined, "firstName", ["email"], [5], ["firstName", "nope"]]) {
      const forged = Buffer.from(JSON.stringify({ ...payload, requiredFields: bad })).toString("base64url");
      expect(await svc.start("u1", { token: `${forged}.${sig}`, acknowledgements: ACK })).toMatchObject({ ok: false, code: "invalid_token" }); // altered after signing
      expect(await svc.start("u1", { token: `${forged}.${sign(forged)}`, acknowledgements: ACK })).toMatchObject({ ok: false, code: "invalid_token" }); // signed, but not a list of fields
    }
    const good = Buffer.from(JSON.stringify({ ...payload, requiredFields: ["firstName"] })).toString("base64url");
    expect(await svc.start("u1", { token: `${good}.${sign(good)}`, acknowledgements: ACK })).toMatchObject({ ok: true }); // sanity: the helper signs the way the service verifies
  });
});

describe("LemlistPushService: somebody who replied to the customer's outreach (ENG-3401)", () => {
  const replied = (who: string[]) => jest.fn(async (_u: string[], emails: string[]) => new Set(emails.map(e => e.trim().toLowerCase()).filter(e => who.includes(e))));

  it("preview leaves them out and counts them as \"replied\"; nobody given, exactly as before", async () => {
    const outreachStopped = replied(["p2@acme.com", "p3@acme.com"]);
    const { svc } = setup([lead(1), lead(2, { email: "P2@Acme.com" }), lead(3, { contactStatus: "unsubscribed" })], { outreachStopped });
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list).toMatchObject({ total: 3, eligible: 1, skipped: { replied: 1, do_not_contact: 1 } });
    expect(outreachStopped).toHaveBeenCalledWith(["u1"], ["p1@acme.com", "P2@Acme.com", "p3@acme.com"]);
  });

  it("a teammate's push reads stops in their own scopes and the list owner's, at preview and again before each contact", async () => {
    const outreachStopped = replied([]);
    const { svc } = setup([lead(1)], { outreachStopped, getList: jest.fn(async () => ({ listId: "l1", name: "KeenSight targets", userId: "owner" })) as any });
    const r = await svc.preview("mate", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    await svc.start("mate", { token: r.preview.token, acknowledgements: ACK });
    expect(outreachStopped.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of outreachStopped.mock.calls) expect(call[0]).toEqual(["mate", "owner"]);
  });

  it("preview: when who replied cannot be checked, nothing is previewed and the customer is told why", async () => {
    const { svc } = setup([lead(1)], { outreachStopped: jest.fn(async () => { throw new Error("down"); }) });
    expect(await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id })).toEqual({ ok: false, status: 503, code: "replied_unverified", message: "Could not check who has replied to your earlier outreach, so nothing was previewed. Try again in a minute." });
  });

  it("start checks each contact again right before adding it: a reply since the preview wins; a check that fails stops the push", async () => {
    const who: string[] = [];
    const outreachStopped = jest.fn(async (_u: string[], emails: string[]) => new Set(emails.filter(e => who.includes(e))));
    const { svc, deps } = setup([lead(1), lead(2), lead(3)], { outreachStopped });
    const r1 = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r1.ok) throw new Error(r1.message);
    who.push("p2@acme.com");
    expect(await svc.start("u1", { token: r1.preview.token, acknowledgements: ACK })).toMatchObject({ ok: true, added: 2, skipped: { replied: 1 } });
    expect((deps.lemlist.addLead as jest.Mock).mock.calls.map((c: any[]) => c[2].email)).toEqual(["p1@acme.com", "p3@acme.com"]);

    const second = setup([lead(4)], { outreachStopped: jest.fn().mockResolvedValueOnce(new Set()).mockRejectedValueOnce(new Error("down")) });
    const r2 = await second.svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r2.ok) throw new Error(r2.message);
    expect(await second.svc.start("u1", { token: r2.preview.token, acknowledgements: ACK })).toMatchObject({ ok: true, added: 0, stopped: "read_failed" });
    expect(second.deps.lemlist.addLead).not.toHaveBeenCalled();
  });
});

describe("LemlistPushService.start", () => {
  async function previewToken(svc: LemlistPushService, extra: any = {}) {
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id, ...extra });
    if (!r.ok) throw new Error(r.message);
    return r.preview.token;
  }

  it("refuses to start, and adds nobody, when the server cannot sign its push records (fail closed, checked before any contact reaches Lemlist)", async () => {
    const { svc, deps } = setup([lead(1)]);
    const token = await previewToken(svc);
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    delete process.env.JWT_SECRET;
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: false, status: 503, code: "secret_unavailable" });
    expect(deps.lemlist.addLead).not.toHaveBeenCalled();
    expect(deps.writeMarker).not.toHaveBeenCalled();
  });

  it("writes a SIGNED marker for each contact it adds, bound to the connection, the campaign and the address", async () => {
    const { svc, store } = setup([lead(1)]);
    await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    const marker = store.get("d1").system.lemlist_cam_abcd1234;
    expect(marker).toMatchObject({ accountId: ACC, email: "p1@acme.com", state: "pushed", lemlistLeadId: expect.stringMatching(/^lea_/) });
    expect(marker.sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyLemlistMarker("cam_abcd1234", marker)).toBe(true);
    expect(verifyLemlistMarker("cam_zzzz9999", marker)).toBe(false);
  });

  it("adds exactly the previewed contacts and marks each one", async () => {
    const { svc, deps, store } = setup([lead(1), lead(2), lead(3)]);
    const token = await previewToken(svc, { cohort: 2 });
    const r = await svc.start("u1", { token, acknowledgements: ACK });
    expect(r).toMatchObject({ ok: true, added: 2, alreadyInCampaign: 0, failed: 0 });
    expect(deps.lemlist.addLead).toHaveBeenCalledTimes(2);
    const marked = [...store.values()].filter(l => l.system?.lemlist_cam_abcd1234);
    expect(marked).toHaveLength(2);
    expect(marked[0].system.lemlist_cam_abcd1234).toMatchObject({ accountId: ACC, state: "pushed" });
  });

  it("is idempotent: replaying the same approval adds nobody new", async () => {
    const { svc, deps } = setup([lead(1), lead(2)]);
    const token = await previewToken(svc);
    await svc.start("u1", { token, acknowledgements: ACK });
    (deps.lemlist.addLead as jest.Mock).mockClear();
    const again = await svc.start("u1", { token, acknowledgements: ACK });
    expect(deps.lemlist.addLead).not.toHaveBeenCalled();
    expect(again).toMatchObject({ ok: true, added: 0, skipped: { already_pushed: 2 } });
  });

  it("records a contact Lemlist already has in the campaign as pushed (dedupe by email), not as a failure", async () => {
    const { svc, store } = setup([lead(1)], {}, { addLead: jest.fn(async () => ({ result: "already_in_campaign" as const })) });
    const r = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(r).toMatchObject({ ok: true, added: 0, alreadyInCampaign: 1 });
    expect(store.get("d1").system.lemlist_cam_abcd1234).toMatchObject({ preexisting: true });
  });

  it("skips a contact Lemlist says is already in ANOTHER campaign: counted, no marker, not a failure, and the rest of the cohort is still added", async () => {
    const addLead = jest.fn()
      .mockResolvedValueOnce({ result: "already_in_other_campaign" as const })
      .mockResolvedValueOnce({ result: "added" as const, leadId: "lea_p2xxxxxx" })
      .mockResolvedValueOnce({ result: "already_in_campaign" as const });
    const { svc, store } = setup([lead(1), lead(2), lead(3)], {}, { addLead });
    const r = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(r).toMatchObject({ ok: true, added: 1, alreadyInCampaign: 1, alreadyInOtherCampaign: 1, failed: 0 });
    expect((r as any).stopped).toBeUndefined();
    // Not marked as pushed (a later push may add them once they have left the other campaign), but Lemlist is emailing them, so AgentWeb's senders must not.
    expect(Object.keys(store.get("d1").system)).toEqual([LEMLIST_ELSEWHERE_KEY]);
    expect(isMarkedForLemlistCampaign(store.get("d1"), "cam_abcd1234")).toBe(false);
    expect(isPushedToLemlist(store.get("d1"))).toBe(true);
    expect(store.get("d2").system.lemlist_cam_abcd1234).toMatchObject({ state: "pushed", lemlistLeadId: "lea_p2xxxxxx" });
    expect(store.get("d3").system.lemlist_cam_abcd1234).toMatchObject({ preexisting: true });
  });

  it("the record of a contact held by another campaign counts only for that address and only when the server signed it", async () => {
    const addLead = jest.fn().mockResolvedValueOnce({ result: "already_in_other_campaign" as const });
    const { svc, store } = setup([lead(1)], {}, { addLead });
    await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    const saved = store.get("d1");
    expect(isPushedToLemlist({ ...saved, email: "someone.else@example.com" })).toBe(false);
    expect(isPushedToLemlist({ ...saved, system: { [LEMLIST_ELSEWHERE_KEY]: { ...saved.system[LEMLIST_ELSEWHERE_KEY], sig: "0".repeat(64) } } })).toBe(false);
    expect(isPushedToLemlist({ ...saved, system: { [LEMLIST_ELSEWHERE_KEY]: { email: saved.email, accountId: "x", seenAt: "2026-12-14T00:00:00.000Z" } } })).toBe(false);
  });

  it("a record that cannot be written does not stop the push: nothing was added for that contact", async () => {
    const addLead = jest.fn().mockResolvedValueOnce({ result: "already_in_other_campaign" as const }).mockResolvedValueOnce({ result: "added" as const, leadId: "lea_p2xxxxxx" });
    const { svc, deps } = setup([lead(1), lead(2)], {}, { addLead });
    deps.writeMarker.mockRejectedValueOnce(new Error("db down"));
    const r = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(r).toMatchObject({ ok: true, added: 1, alreadyInOtherCampaign: 1, failed: 0 });
    expect((r as any).stopped).toBeUndefined();
  });

  it.each([
    ["off", { autoReview: false }, "all"],
    ["on but only for checked contacts", { autoReview: true, autoReviewConditions: ["deliverable"] }, "some"],
    ["on and taking unchecked contacts", { autoReview: true, autoReviewConditions: ["unverified"] }, undefined],
    ["not reported", {}, "unknown"],
  ])("running campaign, auto-launch %s: the preview says whether added contacts wait in Lemlist", async (_n, auto, expected) => {
    const running = { ...CAMPAIGN, status: "running" };
    const { svc } = setup([lead(1)], {}, { listCampaigns: jest.fn(async () => [running]), getReplySettings: jest.fn(async () => ({ campaignProgress: "stop" as const, addUnsubscribeLink: true, ...(auto as object) })) });
    const r = await svc.preview("u1", { listId: "l1", campaignId: running.id });
    expect((r as any).preview.requiresActiveConfirmation).toBe(true);
    expect((r as any).preview.launchWait).toBe(expected);
  });

  it("refuses to start when the auto-launch setting moved since the preview, so the card never says one thing and Lemlist does another", async () => {
    const getReplySettings = jest.fn()
      .mockResolvedValueOnce({ campaignProgress: "stop" as const, addUnsubscribeLink: true, autoReview: false })
      .mockResolvedValue({ campaignProgress: "stop" as const, addUnsubscribeLink: true, autoReview: true });
    const addLead = jest.fn();
    const { svc } = setup([lead(1)], {}, { listCampaigns: jest.fn(async () => [{ ...CAMPAIGN, status: "running" }]), getReplySettings, addLead });
    const r = await svc.start("u1", { token: await previewToken(svc), acknowledgements: { ...ACK, activeConfirmed: true } });
    expect(r).toMatchObject({ ok: false, status: 409, code: "campaign_changed" });
    expect(addLead).not.toHaveBeenCalled();
  });

  it("contacts held by another campaign go to the end of the cohort, so they never keep new ones out of it", async () => {
    const addLead = jest.fn().mockResolvedValueOnce({ result: "already_in_other_campaign" as const }).mockResolvedValue({ result: "added" as const, leadId: "lea_nxxxxxxx" });
    const { svc } = setup([lead(1), lead(2)], {}, { addLead });
    const first = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id, cohort: 1 });
    await svc.start("u1", { token: (first as any).preview.token, acknowledgements: ACK });
    const second = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id, cohort: 1 });
    await svc.start("u1", { token: (second as any).preview.token, acknowledgements: ACK });
    expect(addLead.mock.calls.map(c => c[2].email)).toEqual([lead(1).email, lead(2).email]);
  });

  it("a contact skipped for being in another campaign is tried again by the next push, once it is free", async () => {
    const addLead = jest.fn().mockResolvedValueOnce({ result: "already_in_other_campaign" as const }).mockResolvedValueOnce({ result: "added" as const, leadId: "lea_p1xxxxxx" });
    const { svc, store } = setup([lead(1)], {}, { addLead });
    const first = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(first).toMatchObject({ added: 0, alreadyInOtherCampaign: 1 });
    const second = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(second).toMatchObject({ added: 1, alreadyInOtherCampaign: 0 });
    expect(store.get("d1").system.lemlist_cam_abcd1234).toBeDefined();
  });

  describe("start looks at the campaign again (the token is valid for 30 minutes)", () => {
    // a campaign whose state a test can change between the preview and the start
    function withCampaign(initial: Record<string, unknown>, settings: Record<string, unknown> = { campaignProgress: "stop", disableOutOfOffice: false, addUnsubscribeLink: true }) {
      const state = { campaign: { ...CAMPAIGN, ...initial } as any, settings: settings as any, settingsFail: false, listFail: undefined as unknown };
      const made = setup([lead(1), lead(2)], {}, {
        listCampaigns: jest.fn(async () => { if (state.listFail) throw state.listFail; return state.campaign ? [state.campaign] : []; }),
        getReplySettings: jest.fn(async () => { if (state.settingsFail) throw new LemlistApiError("402", 402); return state.settings; }),
      });
      return { ...made, state };
    }

    it("preview while the campaign is paused, it becomes running, start is refused with campaign_changed and adds nobody", async () => {
      const { svc, deps, state } = withCampaign({ status: "paused" });
      const token = await previewToken(svc);
      state.campaign = { ...state.campaign, status: "running" };
      const r = await svc.start("u1", { token, acknowledgements: ACK });
      expect(r).toMatchObject({ ok: false, status: 409, code: "campaign_changed", details: { was: "paused", now: "running" } });
      expect((r as any).message).toMatch(/was paused, it is running/);
      expect((r as any).message).toMatch(/Preview again/);
      expect(deps.lemlist.addLead).not.toHaveBeenCalled();
      expect(deps.writeMarker).not.toHaveBeenCalled();
    });

    it("refuses any change of status, in either direction, and a campaign that has since been archived or has ended", async () => {
      for (const [from, to] of [["draft", "running"], ["running", "paused"], ["paused", "draft"], ["draft", "archived"], ["running", "ended"], ["draft", "errors"]] as const) {
        const { svc, deps, state } = withCampaign({ status: from });
        const acknowledgements = from === "running" ? { lawfulBasis: true, activeConfirmed: true } : ACK;
        const token = await previewToken(svc);
        state.campaign = { ...state.campaign, status: to };
        expect(await svc.start("u1", { token, acknowledgements })).toMatchObject({ ok: false, code: "campaign_changed", details: { was: from, now: to } });
        expect(deps.lemlist.addLead).not.toHaveBeenCalled();
      }
    });

    it("a requirement the approval did not cover is refused even when the status is the same: the emails lost their unsubscribe link while the campaign was running", async () => {
      const { svc, deps, state } = withCampaign({ status: "running" });
      const token = await previewToken(svc); // running, with an unsubscribe link: only the 'already sending' confirmation was needed
      state.settings = { ...state.settings, addUnsubscribeLink: false };
      const r = await svc.start("u1", { token, acknowledgements: { lawfulBasis: true, activeConfirmed: true, noUnsubscribeAccepted: true } });
      expect(r).toMatchObject({ ok: false, status: 409, code: "campaign_changed", details: { was: "running", now: "running" } });
      expect((r as any).message).toMatch(/no unsubscribe link/);
      expect(deps.lemlist.addLead).not.toHaveBeenCalled();
    });

    it("an unchanged campaign proceeds (also for a running one whose requirements were covered, and when the settings cannot be read)", async () => {
      const draft = withCampaign({ status: "draft" });
      expect(await draft.svc.start("u1", { token: await previewToken(draft.svc), acknowledgements: ACK })).toMatchObject({ ok: true, added: 2 });
      const running = withCampaign({ status: "running" }, { campaignProgress: "stop", disableOutOfOffice: false, addUnsubscribeLink: false });
      const r = await running.svc.start("u1", { token: await previewToken(running.svc), acknowledgements: { lawfulBasis: true, activeConfirmed: true, noUnsubscribeAccepted: true } });
      expect(r).toMatchObject({ ok: true, added: 2 });
      const blind = withCampaign({ status: "draft" });
      const token = await previewToken(blind.svc);
      blind.state.settingsFail = true;
      expect(await blind.svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: true, added: 2 });
    });

    it("reads the campaign and its reply settings on every start, before the first contact", async () => {
      const { svc, deps } = withCampaign({ status: "draft" });
      const token = await previewToken(svc);
      (deps.lemlist.listCampaigns as jest.Mock).mockClear();
      (deps.lemlist.getReplySettings as jest.Mock).mockClear();
      await svc.start("u1", { token, acknowledgements: ACK });
      expect(deps.lemlist.listCampaigns).toHaveBeenCalledTimes(1);
      expect(deps.lemlist.getReplySettings).toHaveBeenCalledWith("k", CAMPAIGN.id);
      expect((deps.lemlist.listCampaigns as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((deps.lemlist.addLead as jest.Mock).mock.invocationCallOrder[0]);
    });

    it("a campaign that is gone is a 404, and a Lemlist failure while looking is reported (and a rejected key flagged) without adding anyone", async () => {
      const gone = withCampaign({ status: "draft" });
      const token = await previewToken(gone.svc);
      gone.state.campaign = undefined;
      expect(await gone.svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: false, status: 404, code: "campaign_not_found" });
      expect(gone.deps.lemlist.addLead).not.toHaveBeenCalled();
      const down = withCampaign({ status: "draft" });
      const token2 = await previewToken(down.svc);
      down.state.listFail = new LemlistApiError("boom", 500);
      expect(await down.svc.start("u1", { token: token2, acknowledgements: ACK })).toMatchObject({ ok: false, status: 502, code: "lemlist_error" });
      expect(down.deps.reportFailure).toHaveBeenCalled();
      expect(down.deps.lemlist.addLead).not.toHaveBeenCalled();
    });
  });

  it("honours the kill switch before starting and between contacts", async () => {
    const { svc, deps, setEnabled } = setup([lead(1), lead(2)]);
    const token = await previewToken(svc);
    setEnabled(false);
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: false, status: 503, code: "push_disabled" });
    setEnabled(true);
    (deps.lemlist.addLead as jest.Mock).mockImplementationOnce(async () => { setEnabled(false); return { result: "added" as const }; });
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: true, added: 1, stopped: "kill_switch" });
  });

  it("requires the acknowledgements the preview called for", async () => {
    const { svc } = setup([lead(1)], {}, { listCampaigns: jest.fn(async () => [{ ...CAMPAIGN, status: "running" }]) });
    const token = await previewToken(svc);
    expect(await svc.start("u1", { token, acknowledgements: {} })).toMatchObject({ ok: false, code: "acknowledgement_required" });
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: false, code: "acknowledgement_required" });
    expect(await svc.start("u1", { token, acknowledgements: { lawfulBasis: true, activeConfirmed: true } })).toMatchObject({ ok: true, added: 1 });
  });

  it("refuses when the connection resolved at start is not the one the preview used, and adds nobody", async () => {
    const mine = { ok: true as const, apiKey: "k", ownerUserId: "u1", accountId: ACC, accountName: "Lemlist" };
    const resolveKey = jest.fn().mockResolvedValueOnce(mine).mockResolvedValue({ ...mine, apiKey: "other-key", ownerUserId: "u2", accountId: "lemlist-u2" });
    const { svc, deps } = setup([lead(1)], { resolveKey });
    const token = await previewToken(svc);
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: false, status: 409, code: "connection_changed" });
    expect(resolveKey).toHaveBeenLastCalledWith("u1", ACC); // asked for the previewed connection by its id
    expect(deps.lemlist.addLead).not.toHaveBeenCalled();
    expect(deps.writeMarker).not.toHaveBeenCalled();
  });

  it("refuses a forged, expired or someone else's token", async () => {
    const { svc } = setup([lead(1)]);
    const token = await previewToken(svc);
    expect(await svc.start("u2", { token, acknowledgements: ACK })).toMatchObject({ ok: false, code: "invalid_token" });
    expect(await svc.start("u1", { token: `${token}x`, acknowledgements: ACK })).toMatchObject({ ok: false, code: "invalid_token" });
    const later = setup([lead(1)], { now: () => new Date("2026-12-09T13:00:00.000Z") });
    expect(await later.svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({ ok: false, code: "invalid_token" });
  });

  it("re-checks each contact: one who opted out after the preview is not pushed", async () => {
    const { svc, store, deps } = setup([lead(1), lead(2)]);
    const token = await previewToken(svc);
    store.get("d1").contactStatus = "unsubscribed";
    const r = await svc.start("u1", { token, acknowledgements: ACK });
    expect(r).toMatchObject({ added: 1, skipped: { do_not_contact: 1 } });
    expect((deps.lemlist.addLead as jest.Mock).mock.calls.map((c: any[]) => c[2].email)).toEqual(["p2@acme.com"]);
  });

  it("stops without marking when Lemlist's answer was lost (it may or may not have the contact)", async () => {
    const { svc, store } = setup([lead(1), lead(2)], {}, { addLead: jest.fn().mockRejectedValue(new LemlistApiError("timeout", undefined, true)) });
    const r = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(r).toMatchObject({ ok: true, failed: 1, stopped: "outcome_unknown" });
    expect([...store.values()].some(l => l.system)).toBe(false);
  });

  it("stops on a rejected key or a rate limit, and counts other refusals as failed", async () => {
    const auth = setup([lead(1)], { reportFailure: jest.fn(async () => "key_rejected" as const) }, { addLead: jest.fn().mockRejectedValue(new LemlistApiError("401", 401)) });
    expect(await auth.svc.start("u1", { token: await previewToken(auth.svc), acknowledgements: ACK })).toMatchObject({ stopped: "key_rejected" });
    const limited = setup([lead(1)], {}, { addLead: jest.fn().mockRejectedValue(new LemlistApiError("429", 429)) });
    expect(await limited.svc.start("u1", { token: await previewToken(limited.svc), acknowledgements: ACK })).toMatchObject({ stopped: "rate_limited" });
    const refused = setup([lead(1), lead(2)], {}, { addLead: jest.fn().mockRejectedValueOnce(new LemlistApiError("400", 400)).mockResolvedValueOnce({ result: "added" }) });
    expect(await refused.svc.start("u1", { token: await previewToken(refused.svc), acknowledgements: ACK })).toMatchObject({ added: 1, failed: 1 });
  });
});

describe("LemlistPushService.start: AgentWeb's own database fails part-way through", () => {
  async function previewToken(svc: LemlistPushService) {
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!r.ok) throw new Error(r.message);
    return r.preview.token;
  }
  const NOT_RECORDED =
    "1 contact is in the Lemlist campaign but could not be recorded in AgentWeb. AgentWeb's own senders are NOT blocked for that contact, so they could also get AgentWeb email, and their replies, bounces and unsubscribes will not show in the CRM.";
  const AGAIN = " To record that contact, preview and add this list to the same campaign again (Lemlist does not add a contact twice).";

  beforeEach(() => { jest.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { jest.restoreAllMocks(); });

  const failSecondWrite = (store: Map<string, any>) => jest.fn(async (_l: string, id: string, key: string, marker: any) => {
    if (id === "d2") throw new Error("ProvisionedThroughputExceeded for p2@acme.com");
    const l = store.get(id);
    l.system = { ...(l.system ?? {}), [key]: marker };
  });

  it("a record that cannot be written stops the push and is answered with honest counts, not an error", async () => {
    const { svc, deps, store } = setup([lead(1), lead(2), lead(3)]);
    deps.writeMarker.mockImplementation(failSecondWrite(store));
    const r = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(r).toEqual({
      ok: true, added: 2, alreadyInCampaign: 0, alreadyInOtherCampaign: 0, skipped: {}, failed: 0, notRecorded: 1, stopped: "not_recorded",
      warning: `${NOT_RECORDED} The push stopped there and the contacts after it were not added.${AGAIN}`,
    });
    expect(deps.lemlist.addLead).toHaveBeenCalledTimes(2); // nobody else is added unprotected
    expect(store.get("d1").system.lemlist_cam_abcd1234).toBeDefined();
    const logged = (console.error as jest.Mock).mock.calls.flat().join(" ");
    expect(logged).toContain("l1/d2");
    expect(logged).not.toContain("p2@acme.com");
  });

  it("also when it was the last contact, and when Lemlist already had it", async () => {
    const { svc, deps } = setup([lead(1)], {}, { addLead: jest.fn(async () => ({ result: "already_in_campaign" as const })) });
    deps.writeMarker.mockRejectedValue(new Error("db down"));
    expect(await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK })).toMatchObject({
      ok: true, added: 0, alreadyInCampaign: 1, notRecorded: 1, stopped: "not_recorded", warning: `${NOT_RECORDED}${AGAIN}`,
    });
  });

  it("doing what the warning says records it", async () => {
    const addLead = jest.fn()
      .mockResolvedValueOnce({ result: "added" as const, leadId: "lea_p1xxxxxx" })
      .mockResolvedValueOnce({ result: "already_in_campaign" as const });
    const { svc, deps, store } = setup([lead(1)], {}, { addLead });
    deps.writeMarker.mockRejectedValueOnce(new Error("db down"));
    await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    const second = await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK });
    expect(second).toMatchObject({ ok: true, added: 0, alreadyInCampaign: 1 });
    expect((second as any).notRecorded).toBeUndefined();
    expect(store.get("d1").system.lemlist_cam_abcd1234).toMatchObject({ preexisting: true });
  });

  it("a contact that cannot be read stops the push and reports what had reached Lemlist", async () => {
    const { svc, deps, store } = setup([lead(1), lead(2), lead(3)]);
    const token = await previewToken(svc);
    deps.readLeadConsistent.mockImplementation(async (_l, id) => {
      if (id === "d2") throw new Error("db down");
      return { ...store.get(id) };
    });
    expect(await svc.start("u1", { token, acknowledgements: ACK })).toMatchObject({
      ok: true, added: 1, stopped: "read_failed",
      warning: "AgentWeb could not read a contact from the list, so the push stopped part-way. The counts show what reached Lemlist; the other contacts were not added. Preview and add the list again to add them.",
    });
  });

  it("a failure while flagging a refused key does not lose the counts either", async () => {
    const addLead = jest.fn().mockResolvedValueOnce({ result: "added" as const }).mockRejectedValueOnce(new LemlistApiError("400", 400)).mockResolvedValueOnce({ result: "added" as const });
    const { svc } = setup([lead(1), lead(2), lead(3)], { reportFailure: jest.fn(async () => { throw new Error("db down"); }) }, { addLead });
    expect(await svc.start("u1", { token: await previewToken(svc), acknowledgements: ACK })).toMatchObject({ ok: true, added: 2, failed: 1 });
  });
});

describe("the account-level outreach pause (ENG-3401)", () => {
  const start = async (codes: Array<string | null>) => {
    const { svc, deps } = setup([lead(1), lead(2), lead(3)]);
    const p = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id });
    if (!p.ok) throw new Error(p.message);
    for (const c of codes) deps.outreachPaused.mockResolvedValueOnce(c as any);
    return { deps, r: await svc.start("u1", { token: p.preview.token, acknowledgements: ACK }) };
  };
  it("a paused account adds nobody", async () => {
    const { deps, r } = await start(["outreach_paused"]);
    expect(r).toMatchObject({ ok: false, status: 423, code: "outreach_paused" });
    expect(deps.lemlist.addLead).not.toHaveBeenCalled();
  });
  it("a pause that cannot be checked adds nobody", async () => {
    const { deps, r } = await start(["outreach_pause_unverified"]);
    expect(r).toMatchObject({ ok: false, status: 503, code: "outreach_pause_unverified" });
    expect(deps.lemlist.addLead).not.toHaveBeenCalled();
  });
  it("a pause part-way stops before the next contact and says so", async () => {
    const { deps, r } = await start([null, "outreach_paused"]);
    expect(r).toMatchObject({ ok: true, added: 1, stopped: "outreach_paused", warning: expect.stringMatching(/paused/i) });
    expect(deps.lemlist.addLead).toHaveBeenCalledTimes(1);
  });
  it("a pause that cannot be checked part-way stops before the next contact and says it could not check, not that outreach was paused", async () => {
    const { deps, r } = await start([null, "outreach_pause_unverified"]);
    expect(r).toMatchObject({ ok: true, added: 1, stopped: "outreach_pause_unverified", warning: expect.stringMatching(/could not check/i) });
    expect((r as any).warning).not.toMatch(/was paused/i);
    expect(deps.lemlist.addLead).toHaveBeenCalledTimes(1);
  });
});
