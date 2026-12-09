import { LemlistEventService, type LemlistEventDeps } from "../lemlistEventService";
import type { LemlistEvent } from "../lemlistEvents";

const ACC = "lemlist-u1";
const marker = (accountId = ACC) => ({ pushedAt: "2026-12-01T00:00:00.000Z", accountId, email: "ann@x.com", state: "pushed" });

function setup(leads: any[], over: Partial<LemlistEventDeps> = {}) {
  const store = new Map<string, any>(leads.map(l => [`${l.listId}/${l.leadId}`, { engagements: [], updatedAt: "t0", ...l }]));
  const deps: jest.Mocked<LemlistEventDeps> = {
    findLeadsByEmail: jest.fn(async () => [...store.values()].map(l => ({ ...l }))),
    getList: jest.fn(async listId => ({ listId, name: "List" })),
    readLeadConsistent: jest.fn(async (listId, leadId) => ({ ...store.get(`${listId}/${leadId}`) })),
    addEngagement: jest.fn(async (listId, leadId, e) => { const l = store.get(`${listId}/${leadId}`); l.engagements = [...l.engagements, e]; l.updatedAt = `t${l.engagements.length}`; }),
    setContactStatus: jest.fn(async (listId, leadId, f) => { Object.assign(store.get(`${listId}/${leadId}`), f); }),
    notify: jest.fn(async () => undefined),
    stopOtherCampaigns: jest.fn(async () => ({ stopped: [{ campaignId: "cam_other001", how: "ended" as const }], unchanged: [], failed: [] })),
    now: () => new Date("2026-12-09T12:00:00.000Z"),
    log: jest.fn(),
    ...over,
  } as any;
  return { deps, store, svc: new LemlistEventService(deps) };
}

const ev = (kind: LemlistEvent["kind"], extra: Partial<LemlistEvent> = {}): LemlistEvent => ({ kind, eventKey: `act_${kind}0001`, type: "x", email: "ann@x.com", campaignId: "cam_abcd1234", occurredAt: "2026-12-09T11:00:00.000Z", ...extra });
const pushedLead = (extra: any = {}) => ({ listId: "l1", leadId: "d1", email: "ann@x.com", system: { lemlist_cam_abcd1234: marker() }, ...extra });

describe("LemlistEventService", () => {
  it("records a real reply on the pushed contact, alerts the list owner with the reply text, and stops the lead in the other campaigns", async () => {
    const { svc, deps, store } = setup([pushedLead()]);
    const out = await svc.handle({ accountId: ACC }, ev("reply", { subject: "Re: hi", replyText: "yes please", campaignName: "Q1" }));
    expect(deps.stopOtherCampaigns).toHaveBeenCalledWith(ACC, "ann@x.com", "cam_abcd1234");
    expect(out).toEqual({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 1, stopFailures: 0 });
    const stored = store.get("l1/d1").engagements[0];
    expect(stored).toMatchObject({ eventType: "email.received", eventData: { source: "lemlist", lemlistEventKey: "act_reply0001", campaignId: "cam_abcd1234", subject: "Re: hi" } });
    expect(JSON.stringify(stored)).not.toContain("yes please");
    expect(deps.notify.mock.calls[0][3]).toMatchObject({ replyText: "yes please" });
  });

  it("stops the lead elsewhere even when no CRM contact matches (the URL proves the connection)", async () => {
    const { svc, deps } = setup([]);
    const out = await svc.handle({ accountId: ACC }, ev("reply"));
    expect(deps.stopOtherCampaigns).toHaveBeenCalled();
    expect(out.matched).toBe(0);
  });

  it("a replayed event changes nothing (the activity id dedupes webhook and poll)", async () => {
    const { svc, deps } = setup([pushedLead()]);
    await svc.handle({ accountId: ACC }, ev("reply"));
    const again = await svc.handle({ accountId: ACC }, ev("reply", { polled: true }));
    expect(again).toMatchObject({ changed: 0, duplicates: 1 });
    expect(deps.notify).toHaveBeenCalledTimes(1);
  });

  it("only trusts a contact pushed through THIS connection, for THIS campaign", async () => {
    const { svc, deps } = setup([
      pushedLead({ leadId: "other-account", system: { lemlist_cam_abcd1234: marker("lemlist-u2") } }),
      pushedLead({ leadId: "other-campaign", system: { lemlist_cam_zzzz9999: marker() } }),
      pushedLead({ leadId: "never-pushed", system: {} }),
    ]);
    const out = await svc.handle({ accountId: ACC }, ev("bounce"));
    expect(out.matched).toBe(0);
    expect(deps.setContactStatus).not.toHaveBeenCalled();
  });

  it("a hard bounce blocks the contact, then records the engagement", async () => {
    const { svc, store, deps } = setup([pushedLead()]);
    const out = await svc.handle({ accountId: ACC }, ev("bounce"));
    expect(out).toMatchObject({ matched: 1, changed: 2 });
    expect(store.get("l1/d1")).toMatchObject({ contactStatus: "do-not-contact", contactStatusReason: "bounced", unsubscribedFromGroupEmail: true });
    expect(deps.stopOtherCampaigns).not.toHaveBeenCalled();
  });

  it("an account-wide unsubscribe (no campaign) matches any contact pushed through this connection and marks it unsubscribed", async () => {
    const { svc, store } = setup([pushedLead({ system: { lemlist_cam_other001: marker() } })]);
    await svc.handle({ accountId: ACC }, ev("unsubscribe", { campaignId: undefined }));
    expect(store.get("l1/d1")).toMatchObject({ contactStatus: "unsubscribed", contactStatusReason: "opted-out" });
  });

  it("never overwrites an admin's existing block, and a replay after a Resubscribe does not re-block", async () => {
    const { svc, store, deps } = setup([pushedLead({ contactStatus: "do-not-contact", contactStatusReason: "admin" })]);
    await svc.handle({ accountId: ACC }, ev("unsubscribe"));
    expect(deps.setContactStatus).not.toHaveBeenCalled();
    expect(store.get("l1/d1").contactStatusReason).toBe("admin");
    // the user resubscribes; the same opt-out arrives again
    Object.assign(store.get("l1/d1"), { contactStatus: undefined, unsubscribedFromGroupEmail: false });
    await svc.handle({ accountId: ACC }, ev("unsubscribe"));
    expect(deps.setContactStatus).not.toHaveBeenCalled();
  });

  it("finishes a block whose status write landed but whose engagement did not", async () => {
    const { svc, deps, store } = setup([pushedLead()]);
    deps.addEngagement.mockRejectedValueOnce(new Error("throttled"));
    await expect(svc.handle({ accountId: ACC }, ev("bounce"))).rejects.toThrow("throttled");
    expect(store.get("l1/d1").contactStatus).toBe("do-not-contact");
    const retry = await svc.handle({ accountId: ACC }, ev("bounce"));
    expect(retry.changed).toBe(1);
    expect(store.get("l1/d1").engagements).toHaveLength(1);
  });

  it("records interested / not interested without blocking anyone", async () => {
    const { svc, store, deps } = setup([pushedLead()]);
    await svc.handle({ accountId: ACC }, ev("interested"));
    await svc.handle({ accountId: ACC }, ev("not_interested"));
    expect(store.get("l1/d1").engagements.map((e: any) => e.eventType)).toEqual(["lemlist.interested", "lemlist.not_interested"]);
    expect(deps.setContactStatus).not.toHaveBeenCalled();
  });

  it("retries once after a concurrent write, and a stop-on-reply failure never blocks the CRM update", async () => {
    const { svc, deps, store } = setup([pushedLead()], { stopOtherCampaigns: jest.fn().mockRejectedValue(new Error("lemlist down")) });
    deps.addEngagement.mockRejectedValueOnce(Object.assign(new Error("race"), { preconditionFailed: true }));
    const out = await svc.handle({ accountId: ACC }, ev("reply"));
    expect(out).toMatchObject({ changed: 1, stopFailures: 1 });
    expect(store.get("l1/d1").engagements).toHaveLength(1);
  });

  it("never dates an event later than our own clock", async () => {
    const { svc, store } = setup([pushedLead()]);
    await svc.handle({ accountId: ACC }, ev("interested", { occurredAt: "2030-01-01T00:00:00.000Z" }));
    expect(store.get("l1/d1").engagements[0].createdAt).toBe("2026-12-09T12:00:00.000Z");
  });
});
