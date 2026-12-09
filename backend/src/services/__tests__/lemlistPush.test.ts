import { buildLemlistLead, LemlistPushService, MAX_COHORT, type LemlistPushDeps } from "../lemlistPush";
import { LemlistApiError } from "../lemlistService";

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
      addLead: jest.fn(async (_k, _c, input) => ({ result: "added" as const, leadId: `lea_${input.email.replace(/\W/g, "").slice(0, 10)}` })),
      ...lemlist,
    },
    secret: "test-secret",
    enabled: jest.fn(() => enabled),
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
      lead(6, { email: "p1@acme.com" }), lead(7, { system: { lemlist_cam_abcd1234: { state: "pushed", accountId: ACC } } }), lead(8, { email: "p3@acme.com" }),
    ]);
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id, cohort: 1 });
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.list).toMatchObject({ total: 8, eligible: 2, skipped: { do_not_contact: 2, unverified: 1, undeliverable: 1, duplicate: 1, already_pushed: 1 } });
    expect(r.preview.cohort).toEqual({ chosen: 1, max: MAX_COHORT });
    expect(r.preview.canStart).toBe(true);
    expect(typeof r.preview.token).toBe("string");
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

describe("LemlistPushService.start", () => {
  async function previewToken(svc: LemlistPushService, extra: any = {}) {
    const r = await svc.preview("u1", { listId: "l1", campaignId: CAMPAIGN.id, ...extra });
    if (!r.ok) throw new Error(r.message);
    return r.preview.token;
  }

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
