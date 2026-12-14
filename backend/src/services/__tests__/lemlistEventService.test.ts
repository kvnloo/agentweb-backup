import { LemlistEventService, DONE_MAX, DONE_TTL_MS, OOO_WINDOW_MS, outOfOfficeNear, type LemlistEventDeps, type ReplyGuard } from "../lemlistEventService";
import type { LemlistEvent } from "../lemlistEvents";
import type { ReplyStopOutcome } from "../lemlistReplyStop";
import type { LemlistInboxMessage } from "../lemlistService";
import { buildLemlistMarker } from "../lemlistMarkers";
import { mergeSettled, type SettledEntry } from "../lemlistSettledEvents";

// Markers only count when signed with a key derived from the server secret: give the whole file one, and put the environment back afterwards.
const savedSecrets = { webhook: process.env.LEMLIST_WEBHOOK_SECRET, jwt: process.env.JWT_SECRET };
beforeEach(() => { process.env.LEMLIST_WEBHOOK_SECRET = "event-test-secret"; });
afterAll(() => {
  for (const [key, v] of [["LEMLIST_WEBHOOK_SECRET", savedSecrets.webhook], ["JWT_SECRET", savedSecrets.jwt]] as const) { if (v === undefined) delete process.env[key]; else process.env[key] = v; }
});

const ACC = "lemlist-u1";
/** A marker as the server writes it: signed for one connection and one campaign. */
const marker = (accountId = ACC, campaignId = "cam_abcd1234") => buildLemlistMarker({ campaignId, accountId, email: "ann@x.com", now: new Date("2026-12-01T00:00:00.000Z") });
const NOW = new Date("2026-12-09T12:00:00.000Z");

const stopped = (campaignId = "cam_other001"): ReplyStopOutcome => ({ placements: 2, stopped: [{ campaignId, how: "paused" }], unchanged: [], failed: [], suspicious404: [] });

function setup(leads: any[], over: Partial<LemlistEventDeps> = {}) {
  const store = new Map<string, any>(leads.map(l => [`${l.listId}/${l.leadId}`, { engagements: [], updatedAt: "t0", ...l }]));
  let clock = NOW.getTime();
  const api = {
    outOfOfficeActivities: jest.fn(async (_leadId: string, _minDate: Date, _maxDate: Date) => [] as Record<string, unknown>[]),
    stopOtherCampaigns: jest.fn(async (_email: string, _source: string) => stopped()),
    inboxMessages: jest.fn(async (_contactId: string) => [] as LemlistInboxMessage[]),
  };
  const guard: ReplyGuard = { status: "ok", api };
  const deps: jest.Mocked<LemlistEventDeps> = {
    findLeadsByEmail: jest.fn(async () => [...store.values()].map(l => ({ ...l }))),
    getList: jest.fn(async listId => ({ listId, name: "List", userId: "u1" })),
    connectionOwner: jest.fn((accountId: string) => accountId.replace(/^lemlist-/, "")),
    readLeadConsistent: jest.fn(async (listId, leadId) => ({ ...store.get(`${listId}/${leadId}`) })),
    addEngagement: jest.fn(async (listId, leadId, e) => { const l = store.get(`${listId}/${leadId}`); l.engagements = [...l.engagements, e]; l.updatedAt = `t${l.engagements.length}`; }),
    setContactStatus: jest.fn(async (listId, leadId, f) => { Object.assign(store.get(`${listId}/${leadId}`), f); }),
    notify: jest.fn(async () => undefined),
    connectionKnown: jest.fn(async () => true),
    replyGuard: jest.fn(async () => guard),
    now: () => new Date(clock),
    log: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn(),
    ...over,
  } as any;
  return { deps, store, api, svc: new LemlistEventService(deps), advance: (ms: number) => { clock += ms; } };
}

const ev = (kind: LemlistEvent["kind"], extra: Partial<LemlistEvent> = {}): LemlistEvent => ({ kind, eventKey: `act_${kind}0001`, type: "x", email: "ann@x.com", campaignId: "cam_abcd1234", occurredAt: "2026-12-09T11:00:00.000Z", ...extra });
const pushedLead = (extra: any = {}) => ({ listId: "l1", leadId: "d1", email: "ann@x.com", system: { lemlist_cam_abcd1234: marker() }, ...extra });

describe("LemlistEventService", () => {
  it("records a real reply on the pushed contact, alerts the list owner with the reply text, and stops the lead in the other campaigns", async () => {
    const { svc, deps, store, api } = setup([pushedLead()]);
    const out = await svc.handle({ accountId: ACC }, ev("reply", { subject: "Re: hi", replyText: "yes please", campaignName: "Q1" }));
    expect(deps.replyGuard).toHaveBeenCalledWith(ACC);
    expect(api.stopOtherCampaigns).toHaveBeenCalledWith("ann@x.com", "cam_abcd1234");
    expect(out).toEqual({ matched: 1, changed: 1, duplicates: 0, stoppedElsewhere: 1, stopFailures: 0, stopDetail: { placements: 2, paused: ["cam_other001"], unchanged: [], failed: [], suspicious404: [] } });
    const stored = store.get("l1/d1").engagements[0];
    expect(stored).toMatchObject({ eventType: "email.received", eventData: { source: "lemlist", lemlistEventKey: "act_reply0001", campaignId: "cam_abcd1234", subject: "Re: hi" } });
    expect(JSON.stringify(stored)).not.toContain("yes please");
    expect(deps.notify.mock.calls[0][3]).toMatchObject({ replyText: "yes please" });
  });

  it("an event for a connection that no longer exists is acknowledged and nothing at all is done", async () => {
    const { svc, deps, store } = setup([pushedLead()], { connectionKnown: jest.fn(async () => false) });
    for (const kind of ["reply", "bounce", "unsubscribe", "interested"] as const) {
      expect(await svc.handle({ accountId: ACC }, ev(kind))).toEqual({ matched: 0, changed: 0, duplicates: 0, ignored: "unknown_connection" });
    }
    expect(deps.connectionKnown).toHaveBeenCalledWith(ACC);
    for (const f of [deps.replyGuard, deps.findLeadsByEmail, deps.addEngagement, deps.setContactStatus, deps.notify]) expect(f).not.toHaveBeenCalled();
    expect(store.get("l1/d1").engagements).toHaveLength(0);
  });

  it("stops the lead elsewhere even when no CRM contact matches (the URL proves the connection)", async () => {
    const { svc, api } = setup([]);
    const out = await svc.handle({ accountId: ACC }, ev("reply"));
    expect(api.stopOtherCampaigns).toHaveBeenCalled();
    expect(out.matched).toBe(0);
  });

  it("a replayed event changes nothing (the activity id dedupes webhook and poll)", async () => {
    const { svc, deps } = setup([pushedLead()]);
    await svc.handle({ accountId: ACC }, ev("reply"));
    const again = await svc.handle({ accountId: ACC }, ev("reply", { polled: true }));
    expect(again).toMatchObject({ changed: 0, duplicates: 1 });
    expect(deps.notify).toHaveBeenCalledTimes(1);
  });

  it("only trusts a contact pushed through THIS connection (a validly signed marker naming it): another connection's, or none, is not touched", async () => {
    const { svc, deps } = setup([
      pushedLead({ leadId: "other-account", system: { lemlist_cam_abcd1234: marker("lemlist-u2") } }),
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
    expect(deps.replyGuard).not.toHaveBeenCalled();
  });

  it("an account-wide unsubscribe (no campaign) matches any contact pushed through this connection and marks it unsubscribed", async () => {
    const { svc, store } = setup([pushedLead({ system: { lemlist_cam_other001: marker(ACC, "cam_other001") } })]);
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
    const { svc, deps, store, api } = setup([pushedLead()]);
    api.stopOtherCampaigns.mockRejectedValue(new Error("lemlist down"));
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

describe("LemlistEventService: the stop on reply", () => {
  const reply = (extra: Partial<LemlistEvent> = {}) => ev("reply", { leadId: "lea_abcd1234", ...extra });

  describe("out-of-office cross-check (customer requirement 2)", () => {
    it("asks Lemlist ONCE for an out-of-office of this lead from five minutes before to five minutes after the reply, before any stop", async () => {
      const { svc, api } = setup([pushedLead()]);
      const order: string[] = [];
      api.outOfOfficeActivities.mockImplementation(async () => { order.push("ooo"); return []; });
      api.stopOtherCampaigns.mockImplementation(async () => { order.push("stop"); return stopped(); });
      await svc.handle({ accountId: ACC }, reply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(api.outOfOfficeActivities).toHaveBeenCalledTimes(1);
      const [leadId, minDate, maxDate] = api.outOfOfficeActivities.mock.calls[0];
      expect(leadId).toBe("lea_abcd1234");
      expect(minDate.toISOString()).toBe("2026-12-09T10:55:00.000Z");
      expect(maxDate.toISOString()).toBe("2026-12-09T11:05:00.000Z");
      expect(OOO_WINDOW_MS).toBe(5 * 60 * 1000);
      expect(order).toEqual(["ooo", "stop"]);
    });

    it("a reply with no timestamp is not cross-checked (there is nothing to compare the activity with), and is stopped as a reply", async () => {
      const { svc, api } = setup([pushedLead()]);
      const out = await svc.handle({ accountId: ACC }, reply({ occurredAt: undefined }));
      expect(api.outOfOfficeActivities).not.toHaveBeenCalled();
      expect(out).toMatchObject({ changed: 1, stoppedElsewhere: 1 });
    });

    it("only an out-of-office dated within five minutes of the reply drops it: one five minutes and a second away, either side, does not", async () => {
      const at = Date.parse("2026-12-09T11:00:00.000Z");
      const row = (offsetMs: number) => ({ _id: "act_ooo00001", type: "outOfOffice", createdAt: new Date(at + offsetMs).toISOString() });
      for (const offset of [-(OOO_WINDOW_MS + 1000), OOO_WINDOW_MS + 1000, -3 * 24 * 3_600_000, 3_600_000]) {
        const { svc, api, deps } = setup([pushedLead()]);
        api.outOfOfficeActivities.mockResolvedValue([row(offset)]);
        const out = await svc.handle({ accountId: ACC }, reply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
        expect(out).toMatchObject({ changed: 1, stoppedElsewhere: 1 });
        expect(out.ignored).toBeUndefined();
        expect(deps.addEngagement).toHaveBeenCalledTimes(1);
      }
      for (const offset of [0, -OOO_WINDOW_MS, OOO_WINDOW_MS, -60_000, 90_000]) {
        const { svc, api } = setup([pushedLead()]);
        api.outOfOfficeActivities.mockResolvedValue([row(offset)]);
        expect((await svc.handle({ accountId: ACC }, reply({ occurredAt: "2026-12-09T11:00:00.000Z" }))).ignored).toBe("lemlist_out_of_office");
      }
    });

    it("the rows' own dates are compared (the server's filter is not trusted): a row outside the window is ignored whatever the server returned, one inside among others counts", async () => {
      const at = Date.parse("2026-12-09T11:00:00.000Z");
      expect(outOfOfficeNear([], at)).toBe(false);
      expect(outOfOfficeNear([{ createdAt: "2026-12-01T11:00:00.000Z" }], at)).toBe(false);
      expect(outOfOfficeNear([{ createdAt: "2026-12-01T11:00:00.000Z" }, { createdAt: "2026-12-09T11:02:00.000Z" }], at)).toBe(true);
      expect(outOfOfficeNear([{ createdAt: at }], at)).toBe(true); // a number is a time too
    });

    it("a row with no usable date is not trusted to match", () => {
      const at = Date.parse("2026-12-09T11:00:00.000Z");
      for (const createdAt of [undefined, null, "", "not a date", {}, []]) expect(outOfOfficeNear([{ _id: "act_x", createdAt }], at)).toBe(false);
    });

    it("an out-of-office found: the reply is ignored entirely (no stop, no CRM engagement, no alert) and logged as ignored=lemlist_out_of_office", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.outOfOfficeActivities.mockResolvedValue([{ createdAt: "2026-12-09T11:00:00.000Z" }]);
      const out = await svc.handle({ accountId: ACC }, reply());
      expect(out).toEqual({ matched: 0, changed: 0, duplicates: 0, ignored: "lemlist_out_of_office" });
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
      expect(deps.findLeadsByEmail).not.toHaveBeenCalled();
      expect(deps.addEngagement).not.toHaveBeenCalled();
      expect(deps.notify).not.toHaveBeenCalled();
      expect(store.get("l1/d1").engagements).toHaveLength(0);
      expect((deps.log as jest.Mock).mock.calls.map(c => c[0]).join("\n")).toContain("ignored=lemlist_out_of_office");
    });

    it("an event with no lead id is not cross-checked (one call needs the lead), and is stopped as a reply", async () => {
      const { svc, api } = setup([pushedLead()]);
      await svc.handle({ accountId: ACC }, ev("reply"));
      expect(api.outOfOfficeActivities).not.toHaveBeenCalled();
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
    });

    it("when the check itself fails the stop goes ahead (a pause is reversible) and a warning is logged without the address", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.outOfOfficeActivities.mockRejectedValue(new Error("Lemlist GET /activities failed (500) for ann@x.com"));
      const out = await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({ stoppedElsewhere: 1, stopFailures: 0, changed: 1 });
      const warned = (deps.logWarn as jest.Mock).mock.calls.map(c => c[0]).join("\n");
      expect(warned).toMatch(/could not check Lemlist for an out-of-office, stopping the lead anyway/);
      expect(warned).not.toContain("ann@x.com");
    });

    it("an out-of-office is only looked for on a reply", async () => {
      const { svc, api } = setup([pushedLead()]);
      for (const kind of ["bounce", "unsubscribe", "interested", "not_interested"] as const) await svc.handle({ accountId: ACC }, ev(kind, { leadId: "lea_abcd1234" }));
      expect(api.outOfOfficeActivities).not.toHaveBeenCalled();
    });
  });

  describe("idempotency: a reply whose stop completed is not stopped again", () => {
    it("a replay of a finished reply (webhook retry, or the poll) asks Lemlist nothing, and the CRM is not written twice", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      const first = await svc.handle({ accountId: ACC }, reply());
      const second = await svc.handle({ accountId: ACC }, reply({ polled: true }));
      const third = await svc.handle({ accountId: ACC }, reply({ polled: true }));
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
      expect(api.outOfOfficeActivities).toHaveBeenCalledTimes(1);
      expect(deps.replyGuard).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({ changed: 1, duplicates: 0, stoppedElsewhere: 1 });
      expect(second).toMatchObject({ changed: 0, duplicates: 1 });
      expect(third).toMatchObject({ changed: 0, duplicates: 1 });
      expect(deps.notify).toHaveBeenCalledTimes(1);
    });

    it("a reply whose stop FAILED is not remembered: the next delivery stops again, and only a clean pass is remembered", async () => {
      const { svc, api } = setup([pushedLead()]);
      api.stopOtherCampaigns
        .mockResolvedValueOnce({ placements: 1, stopped: [], unchanged: [], suspicious404: [], failed: [{ campaignId: "cam_other001", error: "Lemlist POST failed (500)" }] })
        .mockResolvedValueOnce(stopped());
      await svc.handle({ accountId: ACC }, reply());
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(2); // now remembered
    });

    it("a stop that threw, or a key that was unavailable, is not remembered either", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.stopOtherCampaigns.mockRejectedValueOnce(new Error("boom"));
      await svc.handle({ accountId: ACC }, reply());
      deps.replyGuard.mockResolvedValueOnce({ status: "unavailable", reason: "key_rejected" });
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
    });

    it("keeps no duplicate-check dependency on the CRM: a reply already recorded there but never stopped is still stopped", async () => {
      const { svc, api, store } = setup([pushedLead({ engagements: [{ eventType: "email.received", eventData: { lemlistEventKey: "act_reply0001" }, createdAt: "t" }] })]);
      const out = await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({ duplicates: 1, changed: 0, stoppedElsewhere: 1 });
      expect(store.get("l1/d1").engagements).toHaveLength(1);
    });

    it("is per connection: the same activity id on another connection is a different reply", async () => {
      const { svc, api } = setup([]);
      await svc.handle({ accountId: ACC }, reply());
      await svc.handle({ accountId: "lemlist-u2" }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
    });

    it("forgets a reply after three hours", async () => {
      const { svc, api, advance } = setup([]);
      await svc.handle({ accountId: ACC }, reply());
      advance(DONE_TTL_MS - 1000);
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
      advance(2000);
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
      expect(DONE_TTL_MS).toBe(3 * 60 * 60 * 1000);
    });

    it("remembers at most 5000 replies, forgetting the oldest first", async () => {
      expect(DONE_MAX).toBe(5000);
      const { svc, api } = setup([]);
      for (let i = 0; i < DONE_MAX + 1; i++) await svc.handle({ accountId: ACC }, reply({ eventKey: `act_n${String(i).padStart(7, "0")}` }));
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(DONE_MAX + 1);
      await svc.handle({ accountId: ACC }, reply({ eventKey: `act_n${String(DONE_MAX).padStart(7, "0")}` })); // the newest is still remembered
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(DONE_MAX + 1);
      await svc.handle({ accountId: ACC }, reply({ eventKey: "act_n0000000" })); // the oldest was evicted
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(DONE_MAX + 2);
    }, 60_000);
  });

  describe("failures are not swallowed", () => {
    it("failed campaigns are returned and logged at error level with the campaign ids, never the address; the CRM is still written once", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.stopOtherCampaigns.mockResolvedValue({ placements: 3, suspicious404: [], stopped: [{ campaignId: "cam_other001", how: "paused" }], unchanged: [], failed: [{ campaignId: "cam_other002", error: "Lemlist POST /leads/pause/lea_other002 failed (500) for ann@x.com" }] });
      const out = await svc.handle({ accountId: ACC }, reply());
      expect(out).toMatchObject({ stoppedElsewhere: 1, stopFailures: 1, changed: 1 });
      const errors = (deps.logError as jest.Mock).mock.calls.map(c => c[0]).join("\n");
      expect(errors).toContain("cam_other002");
      expect(errors).toContain("FAILED");
      expect(errors).not.toMatch(/ann@x\.com|ann%40x\.com/);
      expect(store.get("l1/d1").engagements).toHaveLength(1);
      expect(deps.notify).toHaveBeenCalledTimes(1);
    });

    it("a redelivery after a failed stop records the CRM side exactly once, however many times it is retried", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.stopOtherCampaigns.mockResolvedValue({ placements: 1, stopped: [], unchanged: [], suspicious404: [], failed: [{ campaignId: "cam_other002", error: "500" }] });
      for (let i = 0; i < 3; i++) await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(3);
      expect(store.get("l1/d1").engagements).toHaveLength(1);
      expect(deps.notify).toHaveBeenCalledTimes(1);
    });

    it("the outcome says what the stop read and did, by campaign id: placements, paused, unchanged, failed, suspicious 404", async () => {
      const { svc, api } = setup([pushedLead()]);
      api.stopOtherCampaigns.mockResolvedValue({
        placements: 5,
        stopped: [{ campaignId: "cam_paused01", how: "paused" }],
        unchanged: ["cam_done0001", "cam_gone0001"],
        failed: [{ campaignId: "cam_failed01", error: "Lemlist POST /leads/pause/lea_x failed (402)" }],
        suspicious404: [{ campaignId: "cam_gone0001", leadId: "lea_gone0001" }],
      });
      const out = await svc.handle({ accountId: ACC }, ev("reply", { leadId: "lea_abcd1234" }));
      expect(out.stopDetail).toEqual({ placements: 5, paused: ["cam_paused01"], unchanged: ["cam_done0001", "cam_gone0001"], failed: ["cam_failed01"], suspicious404: ["cam_gone0001"] });
      expect(out).toMatchObject({ stoppedElsewhere: 1, stopFailures: 1 });
      expect(JSON.stringify(out.stopDetail)).not.toMatch(/lea_gone0001|@/);
    });

    it("a stop that throws (the lead's campaigns could not be read) is a counted, logged failure without the address, and the CRM is still written", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.stopOtherCampaigns.mockRejectedValue(new Error("Lemlist GET /leads/ann%40x.com failed (500)"));
      const out = await svc.handle({ accountId: ACC }, reply());
      expect(out).toMatchObject({ stopFailures: 1, changed: 1 });
      const errors = (deps.logError as jest.Mock).mock.calls.map(c => c[0]).join("\n");
      expect(errors).toContain("stop-on-reply FAILED");
      expect(errors).toContain("cam_abcd1234");
      expect(errors).not.toMatch(/ann@x\.com|ann%40x\.com/);
      expect(store.get("l1/d1").engagements).toHaveLength(1);
    });

    it("an unavailable key (removed, rejected, unreadable) is reported as keyUnavailable and logged at error level with the reason and no key; the CRM is still written once", async () => {
      const { svc, deps, store, api } = setup([pushedLead()], { replyGuard: jest.fn(async () => ({ status: "unavailable", reason: "key_rejected" }) as ReplyGuard) });
      const out = await svc.handle({ accountId: ACC }, reply());
      expect(out).toMatchObject({ keyUnavailable: true, changed: 1, matched: 1 });
      expect(out.stopFailures).toBeUndefined();
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
      const errors = (deps.logError as jest.Mock).mock.calls.map(c => c[0]).join("\n");
      expect(errors).toContain("key is unavailable (key_rejected)");
      expect(errors).toContain("cam_abcd1234");
      await svc.handle({ accountId: ACC }, reply());
      expect(store.get("l1/d1").engagements).toHaveLength(1);
    });

    it("errors fall back to the plain log when no error logger is given", async () => {
      const { svc, deps, api } = setup([pushedLead()], { logError: undefined, logWarn: undefined });
      api.stopOtherCampaigns.mockRejectedValue(new Error("x"));
      api.outOfOfficeActivities.mockRejectedValue(new Error("y"));
      await svc.handle({ accountId: ACC }, reply());
      const logged = (deps.log as jest.Mock).mock.calls.map(c => c[0]).join("\n");
      expect(logged).toContain("stop-on-reply FAILED");
      expect(logged).toContain("could not check Lemlist for an out-of-office");
    });
  });

  describe("replies that cannot stop anything", () => {
    it("a reply with no campaign stops nothing and writes nothing (one info line)", async () => {
      const { svc, deps, api } = setup([pushedLead()]);
      const out = await svc.handle({ accountId: ACC }, ev("reply", { campaignId: undefined }));
      expect(out).toEqual({ matched: 0, changed: 0, duplicates: 0, ignored: "no_campaign" });
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
      expect(deps.replyGuard).not.toHaveBeenCalled();
      expect(deps.addEngagement).not.toHaveBeenCalled();
      expect((deps.log as jest.Mock).mock.calls).toHaveLength(1);
    });
  });
});

describe("LemlistEventService: markers are proof, so a forged one finds nothing", () => {
  const unsigned = (accountId = ACC) => ({ pushedAt: "2026-12-01T00:00:00.000Z", accountId, email: "ann@x.com", state: "pushed" });
  const kinds = ["reply", "bounce", "unsubscribe", "interested", "not_interested"] as const;

  it.each(kinds)("a lead with a forged marker (valid shape, no signature) is not touched by a %s", async kind => {
    const { svc, deps, store } = setup([pushedLead({ system: { lemlist_cam_abcd1234: unsigned() } })]);
    const out = await svc.handle({ accountId: ACC }, ev(kind));
    expect(out.matched).toBe(0);
    for (const f of [deps.addEngagement, deps.setContactStatus, deps.notify]) expect(f).not.toHaveBeenCalled();
    expect(store.get("l1/d1").engagements).toHaveLength(0);
    expect(store.get("l1/d1").contactStatus).toBeUndefined();
  });

  it.each([
    ["accountId", { accountId: "lemlist-u2" }],
    ["email", { email: "bob@y.com" }],
    ["state", { state: "released" }],
    ["pushedAt", { pushedAt: "2026-12-05T00:00:00.000Z" }],
    ["lemlistLeadId", { lemlistLeadId: "lea_zzzz9999" }],
  ])("a signed marker with its %s changed finds nothing", async (_name, change) => {
    const forged = { ...marker(), ...change };
    const { svc, deps } = setup([pushedLead({ system: { lemlist_cam_abcd1234: forged } })]);
    const out = await svc.handle({ accountId: (change as any).accountId ?? ACC }, ev("bounce"));
    expect(out.matched).toBe(0);
    expect(deps.setContactStatus).not.toHaveBeenCalled();
  });

  it("a signed marker moved to another campaign's key finds nothing", async () => {
    const { svc } = setup([pushedLead({ system: { lemlist_cam_zzzz9999: marker() } })]);
    expect((await svc.handle({ accountId: ACC }, ev("bounce", { campaignId: "cam_zzzz9999" }))).matched).toBe(0);
  });

  it("a validly signed marker is accepted", async () => {
    const { svc } = setup([pushedLead()]);
    expect((await svc.handle({ accountId: ACC }, ev("bounce"))).matched).toBe(1);
  });

  it("the cross-tenant attack: tenant A's lead with a forged marker naming tenant B's connection receives nothing of B's reply", async () => {
    const TENANT_B = "lemlist-tenantB";
    const attackersLead = { listId: "listA", leadId: "leadA", email: "ann@x.com", userId: "tenantA", system: { lemlist_cam_abcd1234: unsigned(TENANT_B) } };
    const victimsLead = { listId: "listB", leadId: "leadB", email: "ann@x.com", userId: "tenantB", system: { lemlist_cam_abcd1234: marker(TENANT_B) } };
    const { svc, deps, store } = setup([attackersLead, victimsLead]);
    const out = await svc.handle({ accountId: TENANT_B }, ev("reply", { subject: "Re: pricing", replyText: "CONFIDENTIAL: our budget is 40k" }));
    expect(out.matched).toBe(1);
    expect(store.get("listA/leadA").engagements).toEqual([]);
    expect(store.get("listB/leadB").engagements).toHaveLength(1);
    // the alert (which carries the reply text) went to tenant B's list only
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect((deps.notify as jest.Mock).mock.calls[0][0]).toMatchObject({ listId: "listB" });
    expect(JSON.stringify((deps.addEngagement as jest.Mock).mock.calls)).not.toContain("CONFIDENTIAL");
    // and an opt-out or bounce of B's contact cannot be redirected onto A's lead either
    await svc.handle({ accountId: TENANT_B }, ev("bounce", { eventKey: "act_bounce0001" }));
    expect(store.get("listA/leadA").contactStatus).toBeUndefined();
    expect(store.get("listB/leadB").contactStatus).toBe("do-not-contact");
  });

  it("with no server secret no marker is trusted, so nothing is matched (fail closed)", async () => {
    const { svc, deps } = setup([pushedLead()]);
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    delete process.env.JWT_SECRET;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = await svc.handle({ accountId: ACC }, ev("bounce"));
    expect(out.matched).toBe(0);
    expect(deps.setContactStatus).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});

describe("LemlistEventService: a contact belongs to the connection, not to one campaign (A7)", () => {
  // The contact was pushed ONLY to campaign B (cam_other001); the event arrives for campaign A (cam_abcd1234).
  const onlyInB = (extra: Record<string, unknown> = {}) => pushedLead({ system: { lemlist_cam_other001: marker(ACC, "cam_other001") }, ...extra });

  it("an unsubscribe arriving for campaign A blocks a contact pushed only to campaign B", async () => {
    const { svc, store } = setup([onlyInB()]);
    const out = await svc.handle({ accountId: ACC }, ev("unsubscribe", { campaignId: "cam_abcd1234" }));
    expect(out).toMatchObject({ matched: 1, changed: 2 });
    expect(store.get("l1/d1")).toMatchObject({ contactStatus: "unsubscribed", contactStatusReason: "opted-out", unsubscribedFromGroupEmail: true });
    expect(store.get("l1/d1").engagements[0]).toMatchObject({ eventType: "email.unsubscribed", eventData: { campaignId: "cam_abcd1234" } });
  });

  it("a bounce for campaign A blocks a contact pushed only to campaign B", async () => {
    const { svc, store } = setup([onlyInB()]);
    await svc.handle({ accountId: ACC }, ev("bounce", { campaignId: "cam_abcd1234" }));
    expect(store.get("l1/d1")).toMatchObject({ contactStatus: "do-not-contact", contactStatusReason: "bounced" });
  });

  it("a reply for campaign A is recorded on, and alerted for, a contact pushed only to campaign B", async () => {
    const { svc, store, deps } = setup([onlyInB()]);
    const out = await svc.handle({ accountId: ACC }, ev("reply", { replyText: "yes please" }));
    expect(out).toMatchObject({ matched: 1, changed: 1 });
    expect(store.get("l1/d1").engagements[0]).toMatchObject({ eventType: "email.received" });
    expect(deps.notify).toHaveBeenCalledTimes(1);
  });

  it("interested and not interested for campaign A are recorded on a contact pushed only to campaign B", async () => {
    const { svc, store } = setup([onlyInB()]);
    await svc.handle({ accountId: ACC }, ev("interested"));
    await svc.handle({ accountId: ACC }, ev("not_interested"));
    expect(store.get("l1/d1").engagements.map((e: any) => e.eventType)).toEqual(["lemlist.interested", "lemlist.not_interested"]);
  });

  it("every kind of event reaches a contact that carries markers for several campaigns", async () => {
    const { svc } = setup([pushedLead({ system: { lemlist_cam_abcd1234: marker(), lemlist_cam_other001: marker(ACC, "cam_other001"), lemlist_cam_other002: marker(ACC, "cam_other002") } })]);
    for (const kind of ["reply", "bounce", "unsubscribe", "interested", "not_interested"] as const) {
      expect((await svc.handle({ accountId: ACC }, ev(kind, { eventKey: `act_${kind}9`, campaignId: "cam_zzzz9999" }))).matched).toBe(1);
    }
  });

  it("a lead without a valid marker of this connection is untouched by every kind of event", async () => {
    const unsignedForUs = { pushedAt: "2026-12-01T00:00:00.000Z", accountId: ACC, email: "ann@x.com", state: "pushed" };
    const { svc, deps, store } = setup([
      pushedLead({ leadId: "no-system", system: undefined }),
      pushedLead({ leadId: "other-connection", system: { lemlist_cam_other001: marker("lemlist-u2", "cam_other001") } }),
      pushedLead({ leadId: "forged", system: { lemlist_cam_other001: unsignedForUs } }),
      pushedLead({ leadId: "smartlead-only", system: { smartlead_123: { state: "pushed", accountId: ACC } } }),
    ]);
    for (const kind of ["reply", "bounce", "unsubscribe", "interested", "not_interested"] as const) {
      expect((await svc.handle({ accountId: ACC }, ev(kind, { eventKey: `act_${kind}8` }))).matched).toBe(0);
    }
    for (const f of [deps.addEngagement, deps.setContactStatus, deps.notify]) expect(f).not.toHaveBeenCalled();
    for (const l of store.values()) { expect(l.engagements).toHaveLength(0); expect(l.contactStatus).toBeUndefined(); }
  });

  it("another connection's opt-out does not block a contact that belongs to this connection only", async () => {
    const { svc, store } = setup([onlyInB()]);
    const out = await svc.handle({ accountId: "lemlist-u2" }, ev("unsubscribe", { campaignId: "cam_abcd1234" }));
    expect(out.matched).toBe(0);
    expect(store.get("l1/d1").contactStatus).toBeUndefined();
  });

  it("never overwrites an admin's block, and never undoes a later Resubscribe, even when the contact was pushed only to another campaign", async () => {
    const { svc, store, deps } = setup([onlyInB({ contactStatus: "do-not-contact", contactStatusReason: "admin" })]);
    await svc.handle({ accountId: ACC }, ev("unsubscribe", { campaignId: "cam_abcd1234" }));
    expect(deps.setContactStatus).not.toHaveBeenCalled();
    expect(store.get("l1/d1").contactStatusReason).toBe("admin");
    // a person resubscribes; the same opt-out is delivered again (webhook retry, then the poll)
    Object.assign(store.get("l1/d1"), { contactStatus: undefined, contactStatusReason: undefined, unsubscribedFromGroupEmail: false });
    await svc.handle({ accountId: ACC }, ev("unsubscribe", { campaignId: "cam_abcd1234", polled: true }));
    expect(deps.setContactStatus).not.toHaveBeenCalled();
    expect(store.get("l1/d1").contactStatus).toBeUndefined();
  });

  it("matches every CRM record of the person that carries one of this connection's markers, and none of those that do not", async () => {
    const { svc, store } = setup([
      onlyInB({ listId: "l1", leadId: "d1" }),
      onlyInB({ listId: "l2", leadId: "d2" }),
      pushedLead({ listId: "l3", leadId: "d3", system: {} }),
    ]);
    const out = await svc.handle({ accountId: ACC }, ev("unsubscribe", { campaignId: "cam_abcd1234" }));
    expect(out.matched).toBe(2);
    expect(store.get("l1/d1").contactStatus).toBe("unsubscribed");
    expect(store.get("l2/d2").contactStatus).toBe("unsubscribed");
    expect(store.get("l3/d3").contactStatus).toBeUndefined();
  });
});

describe("LemlistEventService: ignored replies are remembered, polled replies are verified (F1)", () => {
  const reply = (extra: Partial<LemlistEvent> = {}) => ev("reply", { leadId: "lea_abcd1234", contactId: "ctc_abcd1234", ...extra });
  const polledReply = (extra: Partial<LemlistEvent> = {}) => reply({ polled: true, ...extra });
  const AT = Date.parse("2026-12-09T11:00:00.000Z");
  const threadMessage = (over: Partial<LemlistInboxMessage> = {}): LemlistInboxMessage => ({ type: "emailsReplied", subject: "Re: hi", body: "Yes please.", at: AT, ...over });
  const logged = (fn: unknown) => (fn as jest.Mock).mock.calls.map(c => c[0]).join("\n");

  describe("what the owner's alert quotes", () => {
    const quoted = "Yes, call me.\n\nOn Mon, Dec 14, 2026 at 10:18 PM Manon <x@y.com> wrote:\n> Hi Lemlist,\n> A test email";

    it("a delivery with no words takes them from the thread, without the quoted email", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ body: "<p>Yes, call me.</p><p>On Mon, Dec 14, 2026 at 10:18 PM Manon wrote:</p><p>&gt; Hi Lemlist</p>" })]);
      await svc.handle({ accountId: ACC }, reply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect((deps.notify as jest.Mock).mock.calls[0][3].replyText).toBe("Yes, call me.");
      expect(JSON.stringify((deps.addEngagement as jest.Mock).mock.calls)).not.toContain("call me");
    });

    const gmail = '<div dir="ltr">Oui, avec plaisir.</div><br><div class="gmail_quote"><div class="gmail_attr">Le lun. 14 déc. 2026 à 22:18, Manon &lt;x@y.com&gt; a écrit :<br></div><blockquote class="gmail_quote">Hi Lemlist,<blockquote>older mail</blockquote>A test email</blockquote></div>';

    it("never quotes our own email from an HTML quote block, whatever language its header is in", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ body: gmail })]);
      await svc.handle({ accountId: ACC }, reply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect((deps.notify as jest.Mock).mock.calls[0][3].replyText).toBe("Oui, avec plaisir.");
    });

    it.each([
      ["the reply near the activity is on another channel", [threadMessage({ type: "linkedinReplied", body: "PRIVATE linkedin words" })]],
      ["two email replies are near the activity", [threadMessage({ body: "PRIVATE first" }), threadMessage({ body: "PRIVATE second", at: AT + 60_000 })]],
    ])("quotes nothing from the thread when %s", async (_why, thread) => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue(thread);
      await svc.handle({ accountId: ACC }, reply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(deps.notify).toHaveBeenCalledTimes(1);
      expect((deps.notify as jest.Mock).mock.calls[0][3]).not.toHaveProperty("replyText");
    });

    it("a delivery that carries the words is quoted without the earlier email, and the thread is not read", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      await svc.handle({ accountId: ACC }, reply({ replyText: quoted, occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect((deps.notify as jest.Mock).mock.calls[0][3].replyText).toBe("Yes, call me.");
      expect(api.inboxMessages).not.toHaveBeenCalled();
    });
  });

  describe("remembered as ignored", () => {
    it("a reply the webhook dropped as an auto-reply is not counted when the poll delivers the same activity: nothing is asked of Lemlist, nothing is written", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      svc.rememberIgnored(ACC, "act_reply0001");
      const out = await svc.handle({ accountId: ACC }, polledReply());
      expect(out).toEqual({ matched: 0, changed: 0, duplicates: 0, ignored: "previously_ignored" });
      expect(deps.replyGuard).not.toHaveBeenCalled();
      expect(api.inboxMessages).not.toHaveBeenCalled();
      expect(api.outOfOfficeActivities).not.toHaveBeenCalled();
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
      for (const f of [deps.findLeadsByEmail, deps.addEngagement, deps.notify]) expect(f).not.toHaveBeenCalled();
      expect(store.get("l1/d1").engagements).toHaveLength(0);
      expect(logged(deps.log)).toContain("ignored=previously_ignored");
    });

    it("is per connection and per activity: another connection's, or another activity's, reply is not affected", async () => {
      const { svc, api } = setup([]);
      svc.rememberIgnored(ACC, "act_reply0001");
      await svc.handle({ accountId: "lemlist-u2" }, reply());
      await svc.handle({ accountId: ACC }, reply({ eventKey: "act_other0001" }));
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
    });

    it("only replies are held back: a bounce or an opt-out with the same activity id is still applied", async () => {
      const { svc, store } = setup([pushedLead()]);
      svc.rememberIgnored(ACC, "act_bounce0001");
      await svc.handle({ accountId: ACC }, ev("bounce", { eventKey: "act_bounce0001" }));
      expect(store.get("l1/d1").contactStatus).toBe("do-not-contact");
    });

    it("an out-of-office found by the cross-check is remembered: the next delivery of the same activity is ignored without asking Lemlist again", async () => {
      const { svc, api } = setup([pushedLead()]);
      api.outOfOfficeActivities.mockResolvedValueOnce([{ createdAt: "2026-12-09T11:00:00.000Z" }]);
      expect((await svc.handle({ accountId: ACC }, reply())).ignored).toBe("lemlist_out_of_office");
      const second = await svc.handle({ accountId: ACC }, polledReply());
      expect(second.ignored).toBe("previously_ignored");
      expect(api.outOfOfficeActivities).toHaveBeenCalledTimes(1);
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
    });

    it("is forgotten after three hours, and shares the bounded map with the stops that completed (at most 5000 entries between them)", async () => {
      const { svc, api, advance } = setup([]);
      svc.rememberIgnored(ACC, "act_reply0001");
      advance(DONE_TTL_MS + 1000);
      await svc.handle({ accountId: ACC }, reply());
      expect(api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
      const { svc: svc2, api: api2 } = setup([]);
      svc2.rememberIgnored(ACC, "act_first0001");
      for (let i = 0; i < DONE_MAX; i++) svc2.rememberIgnored(ACC, `act_fill${i}`);
      await svc2.handle({ accountId: ACC }, reply({ eventKey: "act_first0001" })); // the oldest was evicted, so it is handled again
      expect(api2.stopOtherCampaigns).toHaveBeenCalledTimes(1);
    }, 60_000);
  });

  describe("a polled reply (no subject, no text) is read back from the contact's thread before it is counted", () => {
    it("an auto-reply in the thread: ignored entirely and remembered, the thread is read once", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ subject: "Automatic reply: hi", body: "<p>I am out of the office until Monday.</p>" })]);
      const out = await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(out).toEqual({ matched: 0, changed: 0, duplicates: 0, ignored: "lemlist_auto_reply" });
      expect(api.inboxMessages).toHaveBeenCalledWith("ctc_abcd1234");
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
      expect(api.outOfOfficeActivities).not.toHaveBeenCalled();
      for (const f of [deps.addEngagement, deps.notify]) expect(f).not.toHaveBeenCalled();
      expect(store.get("l1/d1").engagements).toHaveLength(0);
      expect(logged(deps.log)).toMatch(/ignored=lemlist_auto_reply \(path=inbox_auto_reply\)/);
      expect((await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }))).ignored).toBe("previously_ignored");
      expect(api.inboxMessages).toHaveBeenCalledTimes(1);
    });

    it("a person's reply in the thread: counted, paused, recorded, with the path logged (no address, no text)", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ body: "<p>Yes, SECRET-TEXT call me</p>" })]);
      const out = await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(out).toMatchObject({ matched: 1, changed: 1, stoppedElsewhere: 1 });
      expect(store.get("l1/d1").engagements).toHaveLength(1);
      const lines = logged(deps.log);
      expect(lines).toContain("path=inbox_real");
      expect(lines).not.toMatch(/ann@x\.com|SECRET-TEXT/);
      expect(JSON.stringify((deps.addEngagement as jest.Mock).mock.calls)).not.toContain("SECRET-TEXT");
    });

    it("the thread cannot be read: the reply is counted, a warning names the path (path=inbox_failed) without the address, and the cross-check still runs", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.inboxMessages.mockRejectedValue(new Error("Lemlist GET /inbox/ctc_abcd1234 failed (402) for ann@x.com"));
      const out = await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(out).toMatchObject({ changed: 1, stoppedElsewhere: 1 });
      expect(api.outOfOfficeActivities).toHaveBeenCalledTimes(1);
      const warned = logged(deps.logWarn);
      expect(warned).toContain("path=inbox_failed");
      expect(warned).not.toContain("ann@x.com");
    });

    it("nothing usable in the thread: counted, path=inbox_unusable", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ type: "emailsSent" })]);
      const out = await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(out.changed).toBe(1);
      expect(logged(deps.log)).toContain("path=inbox_unusable");
    });

    it("no contact id: the thread cannot be addressed, the reply is counted (path=no_contact_id)", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      const out = await svc.handle({ accountId: ACC }, polledReply({ contactId: undefined }));
      expect(out.changed).toBe(1);
      expect(api.inboxMessages).not.toHaveBeenCalled();
      expect(logged(deps.log)).toContain("path=no_contact_id");
    });

    it("a polled event with no time of its own cannot be matched to a message: counted", async () => {
      const { svc, api } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ subject: "Automatic reply: x" })]);
      const out = await svc.handle({ accountId: ACC }, polledReply({ occurredAt: undefined }));
      expect(out.changed).toBe(1);
    });

    it("a reply that already carries its text (webhook or poll) is not read back: the filter has seen the words", async () => {
      const { svc, api } = setup([]);
      await svc.handle({ accountId: ACC }, reply({ eventKey: "act_hook0001", replyText: "Yes please" }));
      await svc.handle({ accountId: ACC }, polledReply({ eventKey: "act_poll0002", replyText: "Yes" }));
      expect(api.inboxMessages).not.toHaveBeenCalled();
    });

    it("C3: a WEBHOOK reply with a contact id and no text is read back from the thread too, once, and an auto-reply there is ignored", async () => {
      const { svc, api, deps, store } = setup([pushedLead()]);
      api.inboxMessages.mockResolvedValue([threadMessage({ subject: "Automatic reply: hi", body: "I am out of the office until Monday." })]);
      const out = await svc.handle({ accountId: ACC }, reply({ eventKey: "act_hookooo1", subject: "Re: hi" }));
      expect(api.inboxMessages).toHaveBeenCalledTimes(1);
      expect(api.inboxMessages).toHaveBeenCalledWith("ctc_abcd1234");
      expect(out.ignored).toBe("lemlist_auto_reply");
      expect(api.stopOtherCampaigns).not.toHaveBeenCalled();
      expect(store.get("l1/d1").engagements).toHaveLength(0);
      expect(deps.notify).not.toHaveBeenCalled();
    });

    it("C3: a webhook reply whose thread says a person wrote is counted and stopped; a thread that cannot be read, or holds nothing usable, counts it (as for a polled one)", async () => {
      for (const [name, inbox] of [["real", async () => [threadMessage()]], ["empty", async () => []], ["fails", async () => { throw new Error("402 plan"); }]] as const) {
        const { svc, api } = setup([pushedLead()]);
        api.inboxMessages.mockImplementation(inbox as any);
        const out = await svc.handle({ accountId: ACC }, reply({ eventKey: `act_hook${name}`, subject: "Re: hi" }));
        expect([name, out.ignored, api.stopOtherCampaigns.mock.calls.length]).toEqual([name, undefined, 1]);
      }
    });

    it("C3: a webhook reply with no contact id cannot be read back and is counted, saying so", async () => {
      const { svc, api, deps } = setup([pushedLead()]);
      const out = await svc.handle({ accountId: ACC }, reply({ eventKey: "act_nocontact", contactId: undefined }));
      expect(api.inboxMessages).not.toHaveBeenCalled();
      expect(out.ignored).toBeUndefined();
      expect(logged(deps.log)).toContain("delivered, no contact id, counted without reading the thread (path=no_contact_id)");
    });

    it("an unavailable key means no thread is read (it is the key-unavailable path, as before)", async () => {
      const { svc, api } = setup([pushedLead()], { replyGuard: jest.fn(async () => ({ status: "unavailable", reason: "key_rejected" }) as ReplyGuard) });
      const out = await svc.handle({ accountId: ACC }, polledReply());
      expect(out.keyUnavailable).toBe(true);
      expect(api.inboxMessages).not.toHaveBeenCalled();
    });

    it("a reply already stopped (done) is not read back again", async () => {
      const { svc, api } = setup([]);
      await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      await svc.handle({ accountId: ACC }, polledReply({ occurredAt: "2026-12-09T11:00:00.000Z" }));
      expect(api.inboxMessages).toHaveBeenCalledTimes(1);
    });
  });
});

describe("LemlistEventService: a failure no retry can cure is said once (F7)", () => {
  const reply = (extra: Partial<LemlistEvent> = {}) => ev("reply", { leadId: "lea_abcd1234", ...extra });
  const failure = (campaignId: string, status?: number) => ({ placements: 2, stopped: [], unchanged: [], suspicious404: [], failed: [{ campaignId, error: `Lemlist POST /leads/pause/lea_x failed (${status ?? 500})`, ...(status ? { status } : {}) }] });
  const errors = (deps: any) => (deps.logError as jest.Mock).mock.calls.map(c => c[0] as string);

  it("a pause refused with 402 or 403 is logged once with the status and the campaign id, however often the reply is delivered or polled; the failure is still counted every time", async () => {
    const { svc, api, deps } = setup([pushedLead()]);
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_plan0001", 402));
    for (let i = 0; i < 4; i++) expect(await svc.handle({ accountId: ACC }, reply())).toMatchObject({ stopFailures: 1 });
    const lines = errors(deps).filter(l => l.includes("cam_plan0001"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("HTTP 402");
    expect(lines[0]).not.toMatch(/ann@x\.com|lea_x/);
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_perm0001", 403));
    await svc.handle({ accountId: ACC }, reply({ eventKey: "act_other0001" }));
    await svc.handle({ accountId: ACC }, reply({ eventKey: "act_other0002" }));
    expect(errors(deps).filter(l => l.includes("cam_perm0001"))).toHaveLength(1);
    expect(errors(deps).filter(l => l.includes("cam_perm0001"))[0]).toContain("HTTP 403");
  });

  it("each campaign, status and connection is said once on its own", async () => {
    const { svc, api, deps } = setup([pushedLead()]);
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_plan0001", 402));
    await svc.handle({ accountId: ACC }, reply());
    await svc.handle({ accountId: "lemlist-u2" }, reply());
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_plan0002", 402));
    await svc.handle({ accountId: ACC }, reply({ eventKey: "act_other0001" }));
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_plan0001", 403));
    await svc.handle({ accountId: ACC }, reply({ eventKey: "act_other0002" }));
    expect(errors(deps)).toHaveLength(4);
  });

  it("a failure a retry can cure (a 500, a timeout, no status) is logged every time", async () => {
    const { svc, api, deps } = setup([pushedLead()]);
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_flaky001", 500));
    for (let i = 0; i < 3; i++) await svc.handle({ accountId: ACC }, reply());
    expect(errors(deps).filter(l => l.includes("cam_flaky001"))).toHaveLength(3);
    api.stopOtherCampaigns.mockResolvedValue(failure("cam_nostat01"));
    for (let i = 0; i < 2; i++) await svc.handle({ accountId: ACC }, reply({ eventKey: "act_other0009" }));
    expect(errors(deps).filter(l => l.includes("cam_nostat01"))).toHaveLength(2);
  });
});

describe("LemlistEventService: nothing that came from outside can forge a log line (F8)", () => {
  it("an activity id with line breaks, a long id, and error text with line breaks are made safe in every line the service logs", async () => {
    const { svc, api, deps } = setup([pushedLead()]);
    api.outOfOfficeActivities.mockRejectedValue(new Error("boom\n[LemlistEvents] FORGED warn"));
    api.stopOtherCampaigns.mockResolvedValue({ placements: 1, stopped: [], unchanged: [], suspicious404: [], failed: [{ campaignId: "cam_other001", error: "refused\n[LemlistEvents] FORGED error", status: 500 }] });
    const id = `act_evil\n[LemlistEvents] FORGED id ${"x".repeat(60)}`; // 80 characters at most pass the parser
    await svc.handle({ accountId: ACC }, ev("reply", { eventKey: id.slice(0, 80), leadId: "lea_abcd1234" }));
    const lines = [deps.log, deps.logWarn, deps.logError].flatMap(f => (f as jest.Mock).mock.calls.map(c => String(c[0])));
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line).not.toMatch(/[\r\n]/);
    expect(lines.filter(l => l.startsWith("[LemlistEvents]")).length).toBe(lines.length);
    expect(lines.join(" ")).toContain("FORGED");
  });
});

describe("LemlistEventService: every path's log line is safe for a hostile activity id (F8)", () => {
  const EVIL = `act_evil\n[LemlistEvents] FORGED ${"x".repeat(40)}`.slice(0, 80);
  const at = "2026-12-09T11:00:00.000Z";
  const scenarios: Array<[string, (t: ReturnType<typeof setup>) => Promise<unknown>]> = [
    ["out-of-office found by the cross-check", async t => { t.api.outOfOfficeActivities.mockResolvedValue([{ createdAt: at }]); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL, leadId: "lea_abcd1234" })); }],
    ["a reply ignored earlier", async t => { t.svc.rememberIgnored(ACC, EVIL); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL })); }],
    ["a reply with no campaign", async t => { await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL, campaignId: undefined })); }],
    ["an unusable key", async t => { t.deps.replyGuard.mockResolvedValue({ status: "unavailable", reason: "key_rejected" } as ReplyGuard); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL })); }],
    ["a polled reply with no contact id", async t => { await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL, polled: true })); }],
    ["a polled reply that is an auto-reply in the thread", async t => { t.api.inboxMessages.mockResolvedValue([{ type: "emailsReplied", subject: "Automatic reply: x", at: Date.parse(at) }]); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL, polled: true, contactId: "ctc_abcd1234" })); }],
    ["a polled reply that is a person's in the thread", async t => { t.api.inboxMessages.mockResolvedValue([{ type: "emailsReplied", subject: "Re: x", body: "yes", at: Date.parse(at) }]); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL, polled: true, contactId: "ctc_abcd1234" })); }],
    ["a polled reply whose thread cannot be read", async t => { t.api.inboxMessages.mockRejectedValue(new Error("x\n[LemlistEvents] FORGED")); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL, polled: true, contactId: "ctc_abcd1234" })); }],
    ["a stop that throws", async t => { t.api.stopOtherCampaigns.mockRejectedValue(new Error("x\n[LemlistEvents] FORGED")); await t.svc.handle({ accountId: ACC }, ev("reply", { eventKey: EVIL })); }],
  ];

  it.each(scenarios)("%s", async (_name, run) => {
    const t = setup([pushedLead()]);
    await run(t);
    const lines = [t.deps.log, t.deps.logWarn, t.deps.logError].flatMap(f => (f as jest.Mock).mock.calls.map(c => String(c[0])));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) { expect(line).not.toMatch(/[\r\n]/); expect(line.startsWith("[LemlistEvents]")).toBe(true); }
  });
});

describe("LemlistEventService: a marker copied onto another lead of the same user does not make that lead the contact (F9)", () => {
  it("every kind of event ignores a lead whose marker was written for another address, and still finds the lead it was written for", async () => {
    const copied = pushedLead({ listId: "l2", leadId: "d2", email: "bob@x.com", system: { lemlist_cam_abcd1234: marker() } }); // ann's marker, on bob's lead
    for (const kind of ["reply", "bounce", "unsubscribe", "interested", "not_interested"] as const) {
      const { svc, store, deps } = setup([copied, pushedLead()]);
      (deps.findLeadsByEmail as jest.Mock).mockImplementation(async () => [...store.values()].map(l => ({ ...l }))); // a lookup that returns both leads
      const out = await svc.handle({ accountId: ACC }, ev(kind, { email: "ann@x.com" }));
      expect(out.matched).toBe(1);
      expect(store.get("l2/d2").engagements).toHaveLength(0);
      expect(store.get("l2/d2").contactStatus).toBeUndefined();
      expect(store.get("l1/d1").engagements.length).toBeGreaterThan(0);
    }
  });
});

describe("LemlistEventService: the durable record of settled replies (C1)", () => {
  const reply = (extra: Partial<LemlistEvent> = {}) => ev("reply", { leadId: "lea_abcd1234", contactId: "ctc_abcd1234", polled: true, ...extra });
  const AT = Date.parse("2026-12-09T11:00:00.000Z");
  const autoReplyThread: LemlistInboxMessage[] = [{ type: "emailsReplied", subject: "Automatic reply: hi", body: "I am out of the office until Monday.", at: AT }];
  const warnings = (deps: any) => (deps.logWarn as jest.Mock).mock.calls.map(c => c[0] as string).join("\n");

  /** What the connection's record holds, shared by every instance: the real union and pruning, over the test clock. */
  function sharedRecord() {
    let stored: SettledEntry[] = [];
    return {
      get: () => stored,
      settledEvents: jest.fn(async (_accountId: string) => stored.map(e => ({ ...e }))),
      persistSettled: jest.fn(async (_accountId: string, entries: SettledEntry[]) => { stored = mergeSettled([stored, entries], NOW.getTime()); }),
    };
  }
  /** Instance A (set up with the leads and the record) and a fresh instance B: no memory of its own, but the same CRM, the same Lemlist and the same record. */
  function twoInstances(leads: any[] = [pushedLead()], over: Partial<LemlistEventDeps> = {}) {
    const record = sharedRecord();
    const a = setup(leads, { settledEvents: record.settledEvents, persistSettled: record.persistSettled, ...over });
    const bSvc = new LemlistEventService(a.deps);
    return { a, record, svcA: a.svc, svcB: bSvc };
  }

  it("instance A ignores a reply as an auto-reply; a FRESH instance B (empty memory, same record) skips it entirely: no thread read, no stop, no engagement, no alert", async () => {
    const { a, record, svcA, svcB } = twoInstances();
    a.api.inboxMessages.mockResolvedValue(autoReplyThread);
    expect((await svcA.handle({ accountId: ACC }, reply())).ignored).toBe("lemlist_auto_reply");
    await svcA.flushSettled();
    expect(record.get()).toEqual([{ k: "act_reply0001", o: "ignored", t: NOW.getTime() }]);
    a.api.inboxMessages.mockReset().mockResolvedValue([]); // on B the thread could not decide: only the record can
    a.api.inboxMessages.mockClear();
    const out = await svcB.handle({ accountId: ACC }, reply());
    expect(out.ignored).toBe("previously_ignored");
    expect(a.api.inboxMessages).not.toHaveBeenCalled();
    expect(a.api.outOfOfficeActivities).not.toHaveBeenCalled();
    expect(a.api.stopOtherCampaigns).not.toHaveBeenCalled();
    expect(a.deps.addEngagement).not.toHaveBeenCalled();
    expect(a.deps.notify).not.toHaveBeenCalled();
  });

  it("instance A stops a real reply (done); a fresh instance B does not stop it again and does not record it twice", async () => {
    const { a, record, svcA, svcB } = twoInstances();
    const first = await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes please" }));
    expect(first).toMatchObject({ changed: 1, stoppedElsewhere: 1 });
    await svcA.flushSettled();
    expect(record.get()).toEqual([{ k: "act_reply0001", o: "done", t: NOW.getTime() }]);
    const second = await svcB.handle({ accountId: ACC }, reply());
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ matched: 1, changed: 0, duplicates: 1 });
    expect(a.deps.addEngagement).toHaveBeenCalledTimes(1);
    expect(a.deps.notify).toHaveBeenCalledTimes(1);
  });

  it("a reply the webhook's wording filter dropped (rememberIgnored) is on the record too, so the poll on another instance does not count it", async () => {
    const { a, record, svcA, svcB } = twoInstances();
    svcA.rememberIgnored(ACC, "act_webhook01");
    await svcA.flushSettled();
    expect(record.get().map(e => [e.k, e.o])).toEqual([["act_webhook01", "ignored"]]);
    const out = await svcB.handle({ accountId: ACC }, reply({ eventKey: "act_webhook01" }));
    expect(out.ignored).toBe("previously_ignored");
    expect(a.api.stopOtherCampaigns).not.toHaveBeenCalled();
    expect(a.deps.addEngagement).not.toHaveBeenCalled();
  });

  it("restart: the same service class built again over the same record behaves as the one that never stopped", async () => {
    const { a, svcA } = twoInstances();
    await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await svcA.flushSettled();
    for (let restart = 0; restart < 3; restart++) {
      const reborn = new LemlistEventService(a.deps);
      await reborn.handle({ accountId: ACC }, reply());
    }
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
  });

  it("the customer RESUMED the paused lead by hand; the hourly poll on a fresh instance (a deploy since) reads the same reply again and does NOT pause it again", async () => {
    const { a, svcA, svcB } = twoInstances();
    await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await svcA.flushSettled();
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
    // ... the customer clicks "resume" in Lemlist; time passes; the process restarts; the poll's lookback still covers the reply ...
    a.advance(90 * 60 * 1000);
    a.api.stopOtherCampaigns.mockClear();
    await svcB.handle({ accountId: ACC }, reply({ polled: true }));
    expect(a.api.stopOtherCampaigns).not.toHaveBeenCalled();
  });

  it("an entry read from the record is remembered in this process, so the record is read once per reply and nothing is written back for it", async () => {
    const { a, record, svcA, svcB } = twoInstances();
    a.api.inboxMessages.mockResolvedValue(autoReplyThread);
    await svcA.handle({ accountId: ACC }, reply());
    await svcA.flushSettled();
    record.persistSettled.mockClear();
    record.settledEvents.mockClear();
    for (let i = 0; i < 3; i++) await svcB.handle({ accountId: ACC }, reply());
    await svcB.flushSettled();
    expect(record.settledEvents).toHaveBeenCalledTimes(1);
    expect(record.persistSettled).not.toHaveBeenCalled();
  });

  it("a reply not on the record is handled as new, and a reply that failed to stop is NOT written (the next pass must try again)", async () => {
    const { a, record, svcA } = twoInstances();
    a.api.stopOtherCampaigns.mockResolvedValueOnce({ placements: 2, stopped: [], unchanged: [], suspicious404: [], failed: [{ campaignId: "cam_other001", error: "boom", status: 500 }] });
    await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await svcA.flushSettled();
    expect(record.persistSettled).not.toHaveBeenCalled();
    expect(record.get()).toEqual([]);
  });

  it("C2: a stop that found NO placement at all (not even the source campaign) is not remembered as done: a warning, nothing written, and the next delivery or poll pass tries again", async () => {
    const { a, record, svcA } = twoInstances();
    a.api.stopOtherCampaigns.mockResolvedValueOnce({ placements: 0, stopped: [], unchanged: [], failed: [], suspicious404: [] });
    const first = await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await svcA.flushSettled();
    expect(first).toMatchObject({ stoppedElsewhere: 0, stopFailures: 0 });
    expect(warnings(a.deps)).toContain("Lemlist listed no campaign for this lead, so nothing was stopped; not marked as done, it will be tried again");
    expect(record.persistSettled).not.toHaveBeenCalled();
    // the poll finds the same reply again; Lemlist has caught up and lists the placements
    await svcA.handle({ accountId: ACC }, reply());
    await svcA.flushSettled();
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
    expect(record.get().map(e => [e.k, e.o])).toEqual([["act_reply0001", "done"]]);
    // and once it is done it is not asked again
    await svcA.handle({ accountId: ACC }, reply());
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(2);
  });

  it("C2: one listed placement (even only the source campaign) is a completed stop, done as before", async () => {
    const { a, record, svcA } = twoInstances();
    a.api.stopOtherCampaigns.mockResolvedValueOnce({ placements: 1, stopped: [], unchanged: [], failed: [], suspicious404: [] });
    await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await svcA.flushSettled();
    expect(record.get().map(e => e.o)).toEqual(["done"]);
    expect(warnings(a.deps)).not.toContain("listed no campaign");
  });

  it("entries settled in the same moment go out in ONE write per connection, and the same decision is not written twice", async () => {
    const { record, svcA } = twoInstances();
    svcA.rememberIgnored(ACC, "act_burst0001");
    svcA.rememberIgnored(ACC, "act_burst0002");
    svcA.rememberIgnored("lemlist-u2", "act_burst0003");
    svcA.rememberIgnored(ACC, "act_burst0001"); // a repeat delivery of the same reply
    await svcA.flushSettled();
    expect(record.persistSettled.mock.calls.map(c => [c[0], c[1].map((e: SettledEntry) => e.k)])).toEqual([[ACC, ["act_burst0001", "act_burst0002"]], ["lemlist-u2", ["act_burst0003"]]]);
    record.persistSettled.mockClear();
    svcA.rememberIgnored(ACC, "act_burst0001");
    await svcA.flushSettled();
    expect(record.persistSettled).not.toHaveBeenCalled();
  });

  it("A WRITE FAILURE never fails or delays the delivery: the outcome is the same, a warning (not an error) is logged, and the in-memory entry still works", async () => {
    const { a, svcA } = twoInstances([pushedLead()], { persistSettled: jest.fn(async () => { throw new Error("Connected account changed while updating its config; retry"); }) });
    const started = Date.now();
    const out = await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    expect(Date.now() - started).toBeLessThan(500);
    expect(out).toMatchObject({ matched: 1, changed: 1, stoppedElsewhere: 1, stopFailures: 0 });
    await svcA.flushSettled();
    expect(warnings(a.deps)).toContain("could not store 1 settled reply");
    expect(warnings(a.deps)).toContain("remembered in this process only");
    expect((a.deps.logError as jest.Mock).mock.calls).toHaveLength(0);
    await svcA.handle({ accountId: ACC }, reply());
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(1); // this process still remembers
  });

  it("a write that never finishes does not hold up the delivery (it runs in the background)", async () => {
    const { a, svcA } = twoInstances([pushedLead()], { persistSettled: jest.fn(() => new Promise<void>(() => undefined)) });
    const out = await Promise.race([svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" })), new Promise(resolve => setTimeout(() => resolve("timed out"), 1000))]);
    expect(out).toMatchObject({ matched: 1, changed: 1 });
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
  });

  it("a READ failure of the record is a warning and the reply is handled as new, exactly as before the record existed", async () => {
    const { a, svcA } = twoInstances([pushedLead()], { settledEvents: jest.fn(async () => { throw new Error("dynamo down"); }) });
    const out = await svcA.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    expect(out).toMatchObject({ changed: 1, stoppedElsewhere: 1 });
    expect(warnings(a.deps)).toContain("the stored record of settled replies could not be read, handling it as new");
  });

  it("without the record (no deps) it works as before: memory only", async () => {
    const a = setup([pushedLead()]);
    await a.svc.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await a.svc.handle({ accountId: ACC }, reply());
    expect(a.api.stopOtherCampaigns).toHaveBeenCalledTimes(1);
    await a.svc.flushSettled();
  });

  it("the record belongs to one connection: another connection's settled replies are not consulted", async () => {
    const record = sharedRecord();
    const a = setup([pushedLead()], { settledEvents: record.settledEvents, persistSettled: record.persistSettled });
    await a.svc.handle({ accountId: ACC }, reply({ polled: false, subject: "Re: hi", replyText: "yes" }));
    await a.svc.flushSettled();
    expect(record.persistSettled.mock.calls.every(c => c[0] === ACC)).toBe(true);
    await new LemlistEventService(a.deps).handle({ accountId: "lemlist-u2" }, reply());
    expect(record.settledEvents).toHaveBeenLastCalledWith("lemlist-u2");
  });
});

describe("a shared connection: a reply reaches only contacts of the owner's lists, or contacts pushed to the replying campaign", () => {
  // u1 owns the connection; u2 pushed their own list through it, to another campaign.
  const lists: Record<string, string> = { mine: "u1", theirs: "u2" };
  const mine = () => pushedLead({ listId: "mine", system: { lemlist_cam_other001: marker(ACC, "cam_other001") } });
  const theirsElsewhere = () => pushedLead({ listId: "theirs", system: { lemlist_cam_other001: marker(ACC, "cam_other001") } });
  const theirsSame = () => pushedLead({ listId: "theirs", leadId: "d2", system: { lemlist_cam_abcd1234: marker() } });
  const owned = { getList: jest.fn(async (listId: string) => ({ listId, name: "List", userId: lists[listId] })) };

  it.each(["reply", "interested", "not_interested"] as const)("%s: the owner's contact matches whatever campaign; a teammate's only for the campaign it was pushed to", async kind => {
    const { svc, store, deps } = setup([mine(), theirsElsewhere(), theirsSame()], owned);
    const out = await svc.handle({ accountId: ACC }, ev(kind, { replyText: "the secret price is 5" }));
    expect(out.matched).toBe(2);
    expect(store.get("mine/d1").engagements).toHaveLength(1);
    expect(store.get("theirs/d2").engagements).toHaveLength(1);
    expect(store.get("theirs/d1").engagements).toHaveLength(0);
    if (kind === "reply") expect(deps.notify.mock.calls.map(c => `${c[0].listId}/${c[1].leadId}`).sort()).toEqual(["mine/d1", "theirs/d2"]);
  });

  it.each(["bounce", "unsubscribe"] as const)("%s is a fact about the address: it applies to a teammate's contact pushed to any campaign", async kind => {
    const { svc, store } = setup([theirsElsewhere()], owned);
    const out = await svc.handle({ accountId: ACC }, ev(kind));
    expect(out.matched).toBe(1);
    expect(store.get("theirs/d1").contactStatus).toBeDefined();
  });

  it("a list whose owner cannot be established is treated as someone else's", async () => {
    const { svc, deps } = setup([theirsElsewhere()], { getList: jest.fn(async () => null) });
    expect((await svc.handle({ accountId: ACC }, ev("reply"))).matched).toBe(0);
    expect(deps.notify).not.toHaveBeenCalled();
  });
});
