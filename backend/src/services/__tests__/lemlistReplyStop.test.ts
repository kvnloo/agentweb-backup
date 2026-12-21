import { stopLeadInOtherCampaigns, type ReplyStopApi } from "../lemlistReplyStop";

const api = (placements: any[], over: Partial<ReplyStopApi> = {}): jest.Mocked<ReplyStopApi> => ({
  placements: jest.fn().mockResolvedValue(placements),
  pause: jest.fn().mockResolvedValue("paused"),
  ...over,
} as any);

const p = (campaignId: string, status = "running", leadId = `lea_${campaignId.slice(4)}`) => ({ leadId, campaignId, campaignName: campaignId, status });

describe("stopLeadInOtherCampaigns (a reversible pause, never an end)", () => {
  it("pauses the lead in every OTHER live campaign by its own lead id, never the one the reply came from", async () => {
    const a = api([p("cam_source01"), p("cam_other001"), p("cam_other002", "Running")]);
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.placements).toHaveBeenCalledWith("a@x.com");
    expect(a.pause.mock.calls).toEqual([["cam_other001", "lea_other001"], ["cam_other002", "lea_other002"]]);
    expect(out.stopped).toEqual([{ campaignId: "cam_other001", how: "paused" }, { campaignId: "cam_other002", how: "paused" }]);
    expect(out.failed).toEqual([]);
  });

  it("leaves finished leads alone, a lead that is already paused included (that is what makes a second pass change nothing)", async () => {
    const a = api([p("cam_other001", "done"), p("cam_other002", "unsubscribed"), p("cam_other003", "interested"), p("cam_other004", "notInterested"), p("cam_other005", "paused")]);
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.pause).not.toHaveBeenCalled();
    expect(out.unchanged).toHaveLength(5);
    expect(out.stopped).toEqual([]);
  });

  it("does not call pause for a placement that has not launched (review, scanning): nothing is being sent to it", async () => {
    const a = api([p("cam_other001", "review"), p("cam_other002", "scanning"), p("cam_other003", "running")]);
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.pause.mock.calls).toEqual([["cam_other003", "lea_other003"]]);
    expect(out.unchanged).toEqual(["cam_other001", "cam_other002"]);
  });

  it("a lead that is gone or was never launched is unchanged, not a failure", async () => {
    const a = api([p("cam_other001"), p("cam_other002")], { pause: jest.fn().mockResolvedValueOnce("not_found").mockResolvedValueOnce("not_launched") });
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out.unchanged).toEqual(["cam_other001", "cam_other002"]);
    expect(out.stopped).toEqual([]);
    expect(out.failed).toEqual([]);
  });

  it("a 404 for a placement Lemlist had JUST listed is suspicious: counted as unchanged, reported in the outcome with campaign and lead id, and warned about", async () => {
    const a = api([p("cam_other001"), p("cam_other002")], { pause: jest.fn().mockResolvedValueOnce("not_found").mockResolvedValueOnce("paused") });
    const warnings: string[] = [];
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" }, line => warnings.push(line));
    expect(out.unchanged).toEqual(["cam_other001"]);
    expect(out.stopped.map(s => s.campaignId)).toEqual(["cam_other002"]);
    expect(out.suspicious404).toEqual([{ campaignId: "cam_other001", leadId: "lea_other001" }]);
    expect(out.failed).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/404/);
    expect(warnings[0]).toContain("cam_other001");
    expect(warnings[0]).toContain("lea_other001");
    expect(warnings[0]).not.toContain("a@x.com");
  });

  it("works without a warning sink, and a not_launched answer or a skipped placement is not suspicious", async () => {
    const a = api([p("cam_other001"), p("cam_other002", "review"), p("cam_other003", "done")], { pause: jest.fn().mockResolvedValueOnce("not_launched") });
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out.suspicious404).toEqual([]);
    expect(out.unchanged).toEqual(["cam_other001", "cam_other002", "cam_other003"]);
    const b = api([p("cam_other001")], { pause: jest.fn().mockResolvedValue("not_found") });
    expect((await stopLeadInOtherCampaigns(b, { email: "a@x.com", sourceCampaignId: "cam_source01" })).suspicious404).toHaveLength(1);
  });

  it("reports how many placements Lemlist listed, the source campaign's included", async () => {
    const out = await stopLeadInOtherCampaigns(api([p("cam_source01"), p("cam_other001"), p("cam_other002", "done")]), { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out.placements).toBe(3);
  });

  it("a failure carries the HTTP status Lemlist answered with (so a caller can tell a plan refusal from a blip), and none when there was no answer", async () => {
    const a = api([p("cam_other001"), p("cam_other002")], {
      pause: jest.fn().mockRejectedValueOnce(Object.assign(new Error("402"), { status: 402 })).mockRejectedValueOnce(new Error("timeout")),
    });
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out.failed).toEqual([{ campaignId: "cam_other001", error: "402", status: 402 }, { campaignId: "cam_other002", error: "timeout" }]);
  });

  it("a refused pause is a FAILURE (the lead is still being emailed), and one failure does not stop the others", async () => {
    const a = api([p("cam_other001"), p("cam_other002"), p("cam_other003")], {
      pause: jest.fn().mockResolvedValueOnce("paused").mockRejectedValueOnce(new Error("Lemlist POST /leads/pause/lea_other002 failed (402)")).mockResolvedValueOnce("paused"),
    });
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out.stopped.map(s => s.campaignId)).toEqual(["cam_other001", "cam_other003"]);
    expect(out.failed).toEqual([{ campaignId: "cam_other002", error: "Lemlist POST /leads/pause/lea_other002 failed (402)" }]);
  });

  it("treats a campaign listed twice once", async () => {
    const a = api([p("cam_other001"), p("cam_other001")]);
    await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.pause).toHaveBeenCalledTimes(1);
  });

  it("a lead that is in no other campaign stops nothing", async () => {
    const out = await stopLeadInOtherCampaigns(api([p("cam_source01")]), { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out).toEqual({ placements: 1, stopped: [], unchanged: [], failed: [], suspicious404: [] });
  });

  it("an unreadable placement list throws to the caller (so it is counted as a failure, not as nothing to do)", async () => {
    const a = api([], { placements: jest.fn().mockRejectedValue(new Error("Lemlist GET /leads failed (500)")) });
    await expect(stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" })).rejects.toThrow("500");
  });
});
