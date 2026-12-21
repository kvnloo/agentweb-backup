import { LemlistAccountService, type LemlistAccountDeps } from "../lemlistAccount";
import { LemlistApiError } from "../lemlistService";

function setup(lemlist: Partial<LemlistAccountDeps["lemlist"]> = {}, over: Partial<LemlistAccountDeps> = {}) {
  const deps: jest.Mocked<LemlistAccountDeps> = {
    resolveKey: jest.fn(async () => ({ ok: true as const, apiKey: "k", ownerUserId: "u1", accountId: "lemlist-u1", accountName: "Lemlist" })),
    reportFailure: jest.fn(async () => "not_an_auth_error" as const),
    lemlist: {
      listCampaigns: jest.fn(async () => [{ id: "cam_abcd1234", name: "Q1", status: "running", hasError: false, createdAt: "2026-06-01T00:00:00.000Z" }]),
      getSequences: jest.fn(async () => [{ sequenceId: "seq_abcd1234", index: 1, type: "email", delayDays: 0, subject: "Hi", message: "<p>Hello {{firstName}},</p><p>" + "x".repeat(700) + "</p>" }]),
      getStats: jest.fn(async () => ({ replied: 3 } as any)),
      listMailboxes: jest.fn(async () => [{ userId: "usr_1", userName: "Ann", channelId: "usm_1", email: "ann@keen.com", issues: [] }]),
      listTeamSenders: jest.fn(async () => []),
      getReplySettings: jest.fn(async () => ({ campaignProgress: "pause" as const, disableOutOfOffice: false })),
      updateReplySettings: jest.fn(async (_k, _c, change) => ({ campaignProgress: change.campaignProgress, disableOutOfOffice: false })),
      ...lemlist,
    },
    syncWebhooks: jest.fn(async () => ({ status: "ok" as const, created: ["emailsReplied"], present: [], removed: 0, repaired: 0 })),
    pushEnabled: jest.fn(() => false),
    now: () => new Date("2026-12-09T12:00:00.000Z"),
    ...over,
  } as any;
  return { deps, svc: new LemlistAccountService(deps) };
}

describe("LemlistAccountService", () => {
  it("sequences: a short plain-text preview of each step", async () => {
    const r = await setup().svc.sequences("u1", "cam_abcd1234");
    if (!r.ok) throw new Error(r.message);
    expect(r.steps[0].subject).toBe("Hi");
    expect(r.steps[0].messagePreview!.startsWith("Hello {{firstName}},")).toBe(true);
    expect(r.steps[0].messagePreview!.length).toBeLessThanOrEqual(600);
    expect(r.connection).toEqual({ accountId: "lemlist-u1", name: "Lemlist", shared: false });
  });

  it("stats: since the campaign was created, up to now; an unknown campaign is a 404", async () => {
    const { svc, deps } = setup();
    const r = await svc.stats("u1", "cam_abcd1234");
    expect(r).toMatchObject({ ok: true, campaign: { id: "cam_abcd1234" }, stats: { replied: 3 } });
    expect(deps.lemlist.getStats).toHaveBeenCalledWith("k", "cam_abcd1234", { startDate: "2026-06-01T00:00:00.000Z", endDate: "2026-12-09T12:00:00.000Z" });
    expect(await svc.stats("u1", "cam_zzzz9999")).toMatchObject({ ok: false, status: 404 });
  });

  it("mailboxes: the team's mailboxes and senders", async () => {
    const r = await setup().svc.mailboxes("u1", { campaignId: "cam_abcd1234" });
    expect(r).toMatchObject({ ok: true, mailboxes: [{ email: "ann@keen.com" }], teamSenders: [] });
  });

  it("reply settings: read, and update only with a valid change", async () => {
    const { svc, deps } = setup();
    expect(await svc.replySettings("u1", "cam_abcd1234")).toMatchObject({ ok: true, settings: { campaignProgress: "pause" } });
    expect(await svc.updateReplySettings("u1", "cam_abcd1234", { campaignProgress: "stop" })).toMatchObject({ ok: true, settings: { campaignProgress: "stop" } });
    expect(await svc.updateReplySettings("u1", "cam_abcd1234", {})).toMatchObject({ ok: false, status: 400 });
    expect(await svc.updateReplySettings("u1", "cam_abcd1234", { campaignProgress: "boom" as any })).toMatchObject({ ok: false, status: 400 });
    expect(deps.lemlist.updateReplySettings).toHaveBeenCalledTimes(1);
  });

  describe("updating reply settings and the push kill switch", () => {
    const protective: Array<[string, any]> = [["stop", { campaignProgress: "stop" }], ["pause", { campaignProgress: "pause" }], ["detection on", { disableOutOfOffice: false }], ["stop and detection on", { campaignProgress: "stop", disableOutOfOffice: false }]];
    const loosening: Array<[string, any]> = [["continue", { campaignProgress: "continue" }], ["detection off", { disableOutOfOffice: true }], ["stop but detection off", { campaignProgress: "stop", disableOutOfOffice: true }], ["continue and detection on", { campaignProgress: "continue", disableOutOfOffice: false }]];

    it.each(protective)("%s needs only the integration: it goes through with the kill switch off or on", async (_n, change) => {
      for (const on of [false, true]) {
        const { svc, deps } = setup({}, { pushEnabled: jest.fn(() => on) });
        expect(await svc.updateReplySettings("u1", "cam_abcd1234", change)).toMatchObject({ ok: true });
        expect(deps.lemlist.updateReplySettings).toHaveBeenCalledWith("k", "cam_abcd1234", change);
      }
    });

    it.each(loosening)("%s is refused with 503 push_disabled while the kill switch is off, before any key is read or Lemlist is asked", async (_n, change) => {
      const { svc, deps } = setup({}, { pushEnabled: jest.fn(() => false) });
      const r = await svc.updateReplySettings("u1", "cam_abcd1234", change);
      expect(r).toMatchObject({ ok: false, status: 503, code: "push_disabled" });
      expect((r as any).message).toMatch(/Making replies stop a contact is still allowed/);
      expect(deps.resolveKey).not.toHaveBeenCalled();
      expect(deps.lemlist.updateReplySettings).not.toHaveBeenCalled();
    });

    it.each(loosening)("%s goes through once the kill switch is on", async (_n, change) => {
      const { svc, deps } = setup({}, { pushEnabled: jest.fn(() => true) });
      expect(await svc.updateReplySettings("u1", "cam_abcd1234", change)).toMatchObject({ ok: true });
      expect(deps.lemlist.updateReplySettings).toHaveBeenCalledWith("k", "cam_abcd1234", change);
    });

    it("an invalid change is still a 400 whatever the switch says", async () => {
      const { svc } = setup({}, { pushEnabled: jest.fn(() => false) });
      expect(await svc.updateReplySettings("u1", "cam_abcd1234", {})).toMatchObject({ ok: false, status: 400 });
      expect(await svc.updateReplySettings("u1", "cam_abcd1234", { campaignProgress: "boom" as any })).toMatchObject({ ok: false, status: 400 });
    });
  });

  it("campaignForSettings returns the name, current settings and the connection used", async () => {
    expect(await setup().svc.campaignForSettings("u1", "cam_abcd1234")).toMatchObject({ ok: true, campaign: { name: "Q1" }, settings: { campaignProgress: "pause" }, accountId: "lemlist-u1" });
  });

  it("turns Lemlist failures into messages for the user, flagging a dead key", async () => {
    const dead = setup({ getSequences: jest.fn().mockRejectedValue(new LemlistApiError("401", 401)) }, { reportFailure: jest.fn(async () => "key_rejected" as const) });
    expect(await dead.svc.sequences("u1", "cam_abcd1234")).toMatchObject({ ok: false, status: 422, code: "key_rejected" });
    const plan = setup({ getReplySettings: jest.fn().mockRejectedValue(new LemlistApiError("402", 402)) });
    expect(await plan.svc.replySettings("u1", "cam_abcd1234")).toMatchObject({ ok: false, status: 402, code: "plan_required" });
    const down = setup({ listMailboxes: jest.fn().mockRejectedValue(new Error("ECONNRESET")) });
    expect(await down.svc.mailboxes("u1")).toMatchObject({ ok: false, status: 502 });
  });

  it("not connected is a 404 and nothing is called", async () => {
    const { svc, deps } = setup({}, { resolveKey: jest.fn(async () => ({ ok: false as const, reason: "not_connected" as const, message: "No Lemlist account is connected." })) });
    expect(await svc.syncWebhooks("u1")).toMatchObject({ ok: false, status: 404, code: "not_connected" });
    expect(deps.syncWebhooks).not.toHaveBeenCalled();
  });

  it("syncWebhooks reports what was registered", async () => {
    expect(await setup().svc.syncWebhooks("u1")).toMatchObject({ ok: true, webhooks: { status: "ok", created: ["emailsReplied"] } });
  });
});
