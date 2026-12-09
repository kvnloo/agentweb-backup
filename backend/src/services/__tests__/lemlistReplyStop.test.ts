import { stopLeadInOtherCampaigns, type ReplyStopApi } from "../lemlistReplyStop";

const api = (placements: any[], over: Partial<ReplyStopApi> = {}): jest.Mocked<ReplyStopApi> => ({
  placements: jest.fn().mockResolvedValue(placements),
  end: jest.fn().mockResolvedValue("ended"),
  unsubscribe: jest.fn().mockResolvedValue("unsubscribed"),
  ...over,
} as any);

const p = (campaignId: string, status = "running", leadId = `lea_${campaignId.slice(4)}`) => ({ leadId, campaignId, campaignName: campaignId, status });

describe("stopLeadInOtherCampaigns", () => {
  it("ends the lead in every OTHER live campaign, never the one the reply came from", async () => {
    const a = api([p("cam_source01"), p("cam_other001"), p("cam_other002", "paused")]);
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.end.mock.calls.map(c => c[0])).toEqual(["cam_other001", "cam_other002"]);
    expect(out.stopped).toEqual([{ campaignId: "cam_other001", how: "ended" }, { campaignId: "cam_other002", how: "ended" }]);
  });

  it("leaves finished leads alone", async () => {
    const a = api([p("cam_other001", "done"), p("cam_other002", "unsubscribed"), p("cam_other003", "interested")]);
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.end).not.toHaveBeenCalled();
    expect(out.unchanged).toHaveLength(3);
  });

  it("unsubscribes from the campaign when Lemlist cannot end the lead (not launched, or a plan below Email Pro)", async () => {
    const a = api([p("cam_other001", "review"), p("cam_other002")], { end: jest.fn().mockResolvedValueOnce("not_launched").mockResolvedValueOnce("plan_too_low") });
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.unsubscribe.mock.calls).toEqual([["cam_other001", "lea_other001"], ["cam_other002", "lea_other002"]]);
    expect(out.stopped.map(s => s.how)).toEqual(["unsubscribed", "unsubscribed"]);
  });

  it("is idempotent: already ended or gone is unchanged, and one failure does not stop the others", async () => {
    const a = api([p("cam_other001"), p("cam_other002"), p("cam_other003")], {
      end: jest.fn().mockResolvedValueOnce("already_ended").mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("not_found"),
    });
    const out = await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(out.unchanged).toEqual(["cam_other001", "cam_other003"]);
    expect(out.failed).toEqual([{ campaignId: "cam_other002", error: "boom" }]);
  });

  it("treats a campaign listed twice once", async () => {
    const a = api([p("cam_other001"), p("cam_other001")]);
    await stopLeadInOtherCampaigns(a, { email: "a@x.com", sourceCampaignId: "cam_source01" });
    expect(a.end).toHaveBeenCalledTimes(1);
  });
});
