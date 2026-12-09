import axios from "axios";
import {
  __configureLemlistClient, addHook, addLeadToCampaign, deleteHook, endLeadInCampaign, getCampaignReplySettings, getCampaignSequences, getCampaignStats,
  getLeadPlacements, getTeam, LemlistApiError, lemlistRequest, LemlistUnexpectedResponseError, listActivities, listCampaigns, listHooks, listMailboxes,
  listTeamSenders, scrubLemlistSecrets, unsubscribeLeadFromCampaign, updateCampaignReplySettings,
} from "../lemlistService";

jest.mock("axios");
const mockedAxios = axios as jest.Mocked<typeof axios>;
const KEY = "lem_live_secret_key_123";
const BASIC = `Basic ${Buffer.from(`:${KEY}`).toString("base64")}`;

const httpError = (status: number, data?: unknown, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data, headers } });
const ok = (data: unknown) => ({ data } as any);

describe("lemlistService", () => {
  let sleeps: number[];
  let clock: number;
  beforeEach(() => {
    jest.resetAllMocks();
    sleeps = [];
    clock = 0;
    __configureLemlistClient({ sleep: async ms => { sleeps.push(ms); clock += ms; }, now: () => clock, random: () => 0.5 });
  });

  describe("lemlistRequest", () => {
    it("authenticates with HTTP Basic, empty username and the key as password, against api.lemlist.com/api", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok({ _id: "tea_abcd1234", name: "KeenSight" }));
      await getTeam(KEY);
      const cfg = mockedAxios.request.mock.calls[0][0];
      expect(cfg.url).toBe("https://api.lemlist.com/api/team");
      expect(cfg.headers).toMatchObject({ Authorization: BASIC });
      expect(JSON.stringify(cfg.params ?? {})).not.toContain(KEY);
    });

    it("spaces requests for one key to stay under 20 per 2 seconds, without slowing another key", async () => {
      mockedAxios.request.mockResolvedValue(ok({}));
      for (let i = 0; i < 3; i++) await lemlistRequest<any>(KEY, "GET", "/x");
      await lemlistRequest("other-key", "GET", "/x");
      // 18 per 2000 ms = one slot every ~111 ms for the same key; the other key waits for nothing
      expect(sleeps.length).toBe(2);
      for (const s of sleeps) expect(s).toBeGreaterThanOrEqual(2000 / 20);
    });

    it("retries a 429 honouring Retry-After, then succeeds", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(429, undefined, { "retry-after": "2" })).mockResolvedValueOnce(ok({ done: true }));
      await expect(lemlistRequest(KEY, "GET", "/x")).resolves.toEqual({ done: true });
      expect(sleeps).toContain(2000);
    });

    it("gives up on 429 after maxRetries and the error is not 'outcome unknown'", async () => {
      mockedAxios.request.mockRejectedValue(httpError(429));
      const e = await lemlistRequest<any>(KEY, "POST", "/x", { maxRetries: 1 }).catch((x: any) => x);
      expect(e).toBeInstanceOf(LemlistApiError);
      expect(e.status).toBe(429);
      expect(e.outcomeUnknown).toBe(false);
      expect(mockedAxios.request).toHaveBeenCalledTimes(2);
    });

    it("marks a write with no answer or a 5xx as outcome unknown, a GET never", async () => {
      mockedAxios.request.mockRejectedValueOnce(new Error("socket hang up"));
      expect((await lemlistRequest<any>(KEY, "POST", "/x").catch((x: any) => x)).outcomeUnknown).toBe(true);
      mockedAxios.request.mockRejectedValueOnce(httpError(503));
      expect((await lemlistRequest<any>(KEY, "GET", "/x").catch((x: any) => x)).outcomeUnknown).toBe(false);
    });

    it("never puts the key or the Basic credential in an error message", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(500, `bad header ${BASIC} key ${KEY}`));
      const e = await lemlistRequest<any>(KEY, "GET", "/x").catch((x: any) => x);
      expect(e.message).not.toContain(KEY);
      expect(e.message).not.toContain(Buffer.from(`:${KEY}`).toString("base64"));
      expect(scrubLemlistSecrets(`Authorization: ${BASIC}`)).toBe("Authorization: Basic [REDACTED]");
    });
  });

  it("getTeam refuses a reply that is not a team", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok("<html>"));
    await expect(getTeam(KEY)).rejects.toBeInstanceOf(LemlistUnexpectedResponseError);
  });

  it("listCampaigns pages 100 at a time with version v2 and drops rows without an id", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ _id: `cam_${String(i).padStart(6, "0")}`, name: `C${i}`, status: "running" }));
    mockedAxios.request.mockResolvedValueOnce(ok(page1)).mockResolvedValueOnce(ok([{ _id: "cam_last0001", name: "Last", status: "PAUSED", hasError: true, createdAt: "2026-01-01T00:00:00Z" }, { name: "no id" }]));
    const campaigns = await listCampaigns(KEY);
    expect(campaigns).toHaveLength(101);
    expect(campaigns[100]).toEqual({ id: "cam_last0001", name: "Last", status: "paused", hasError: true, createdAt: "2026-01-01T00:00:00Z" });
    expect(mockedAxios.request.mock.calls[1][0].params).toMatchObject({ version: "v2", limit: 100, offset: 100 });
  });

  it("getCampaignSequences flattens the per-sequence steps in order", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ seq_abcd1234: { _id: "seq_abcd1234", steps: [{ index: 2, delay: 3, type: "email", subject: "Follow up", message: "<p>Hi</p>" }, { index: 1, delay: 0, type: "email", subject: "Hello" }] } }));
    const steps = await getCampaignSequences(KEY, "cam_abcd1234");
    expect(steps.map(s => s.index)).toEqual([1, 2]);
    expect(steps[1]).toMatchObject({ sequenceId: "seq_abcd1234", delayDays: 3, subject: "Follow up" });
  });

  it("refuses an id that is not a Lemlist id before any request", async () => {
    await expect(getCampaignSequences(KEY, "../team")).rejects.toBeInstanceOf(LemlistApiError);
    expect(mockedAxios.request).not.toHaveBeenCalled();
  });

  it("getCampaignStats sends the period and maps Lemlist's counters", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ nbLeads: 10, nbLeadsReached: 8, messagesSent: 20, replied: 3, messagesBounced: 1, nbLeadsUnsubscribed: 1 }));
    const s = await getCampaignStats(KEY, "cam_abcd1234", { startDate: "2026-01-01T00:00:00Z", endDate: "2026-12-01T00:00:00Z" });
    expect(mockedAxios.request.mock.calls[0][0].url).toContain("/v2/campaigns/cam_abcd1234/stats");
    expect(s).toMatchObject({ leads: 10, leadsReached: 8, messagesSent: 20, replied: 3, messagesBounced: 1, leadsUnsubscribed: 1, opened: 0 });
  });

  it("reads and updates only the reply handling settings", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ onReplied: { campaignProgress: "pause", disableOutOfOffice: false }, general: { addUnsubscribeLink: true } }));
    expect(await getCampaignReplySettings(KEY, "cam_abcd1234")).toEqual({ campaignProgress: "pause", disableOutOfOffice: false, addUnsubscribeLink: true });
    mockedAxios.request.mockResolvedValueOnce(ok({ onReplied: { campaignProgress: "stop", disableOutOfOffice: false } }));
    expect(await updateCampaignReplySettings(KEY, "cam_abcd1234", { campaignProgress: "stop" })).toMatchObject({ campaignProgress: "stop" });
    const cfg = mockedAxios.request.mock.calls[1][0];
    expect(cfg.method).toBe("PATCH");
    expect(cfg.data).toEqual({ onReplied: { campaignProgress: "stop" } });
    await expect(updateCampaignReplySettings(KEY, "cam_abcd1234", {})).rejects.toThrow("Nothing to change");
    await expect(updateCampaignReplySettings(KEY, "cam_abcd1234", { campaignProgress: "explode" as any })).rejects.toThrow("campaignProgress");
  });

  it("listMailboxes keeps only email channels with their health codes", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ data: { senders: [{ userId: "usr_abcd1234", name: "Ann", channels: [
      { type: "email", id: "usm_abcd1234", label: "Ann@Keen.com", esp: "google", inPool: true, diagnostics: [{ code: "smtp_error" }] },
      { type: "whatsapp", id: "uwa_abcd1234", label: "+1555" },
    ] }] } }));
    expect(await listMailboxes(KEY, { campaignId: "cam_abcd1234" })).toEqual([{ userId: "usr_abcd1234", userName: "Ann", channelId: "usm_abcd1234", email: "ann@keen.com", esp: "google", issues: ["smtp_error"], inPool: true }]);
    expect(mockedAxios.request.mock.calls[0][0].params).toEqual({ campaignId: "cam_abcd1234" });
  });

  it("listTeamSenders maps team members to their campaigns", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([{ userId: "usr_abcd1234", campaigns: [{ _id: "cam_abcd1234", name: "Q1", status: "Running" }] }]));
    expect(await listTeamSenders(KEY)).toEqual([{ userId: "usr_abcd1234", campaigns: [{ id: "cam_abcd1234", name: "Q1", status: "running" }] }]);
  });

  describe("addLeadToCampaign", () => {
    it("creates the lead without any paid enrichment and returns its id", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok({ _id: "lea_abcd1234", email: "ann@x.com" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: " Ann@X.com ", firstName: "Ann", lastName: "" })).toEqual({ result: "added", leadId: "lea_abcd1234" });
      const cfg = mockedAxios.request.mock.calls[0][0];
      expect(cfg.url).toContain("/campaigns/cam_abcd1234/leads/");
      expect(cfg.data).toEqual({ email: "ann@x.com", firstName: "Ann" });
      expect(cfg.params).toEqual({ deduplicate: false });
    });

    it("reports a lead already in the campaign (409, and the pre-December 400) as already_in_campaign", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead already in this campaign", code: "LEAD_ALREADY_IN_CAMPAIGN" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_campaign" });
      mockedAxios.request.mockRejectedValueOnce(httpError(400, "Lead already in the campaign"));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_campaign" });
    });

    it("throws any other refusal", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(403, { error: "no permission" }));
      await expect(addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).rejects.toMatchObject({ status: 403 });
    });
  });

  it("getLeadPlacements lists the campaigns an address is in, and an unknown address is empty", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([{ _id: "lea_abcd1234", status: "running", campaign: { id: "cam_abcd1234", name: "Q1" } }, { _id: "lea_efgh5678", status: "done", campaign: { id: "cam_efgh5678", name: "Q2" } }]));
    expect(await getLeadPlacements(KEY, "Ann@X.com")).toEqual([
      { leadId: "lea_abcd1234", campaignId: "cam_abcd1234", campaignName: "Q1", status: "running" },
      { leadId: "lea_efgh5678", campaignId: "cam_efgh5678", campaignName: "Q2", status: "done" },
    ]);
    expect(mockedAxios.request.mock.calls[0][0].url).toContain("/leads/ann%40x.com");
    mockedAxios.request.mockRejectedValueOnce(httpError(404));
    expect(await getLeadPlacements(KEY, "nobody@x.com")).toEqual([]);
  });

  it("endLeadInCampaign maps each Lemlist answer", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ data: { status: "ended" } }));
    expect(await endLeadInCampaign(KEY, "cam_abcd1234", "a@x.com")).toBe("ended");
    expect(mockedAxios.request.mock.calls[0][0].params).toEqual({ campaignId: "cam_abcd1234" });
    mockedAxios.request.mockResolvedValueOnce(ok({ data: { status: "already_ended" } }));
    expect(await endLeadInCampaign(KEY, "cam_abcd1234", "a@x.com")).toBe("already_ended");
    for (const [status, outcome] of [[409, "not_launched"], [404, "not_found"], [402, "plan_too_low"]] as const) {
      mockedAxios.request.mockRejectedValueOnce(httpError(status));
      expect(await endLeadInCampaign(KEY, "cam_abcd1234", "a@x.com")).toBe(outcome);
    }
    mockedAxios.request.mockResolvedValueOnce(ok({}));
    await expect(endLeadInCampaign(KEY, "cam_abcd1234", "a@x.com")).rejects.toBeInstanceOf(LemlistUnexpectedResponseError);
  });

  it("unsubscribeLeadFromCampaign never sends action=remove (nothing is deleted)", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({}));
    expect(await unsubscribeLeadFromCampaign(KEY, "cam_abcd1234", "lea_abcd1234")).toBe("unsubscribed");
    const cfg = mockedAxios.request.mock.calls[0][0];
    expect(cfg.method).toBe("DELETE");
    expect(cfg.params).toBeUndefined();
    mockedAxios.request.mockRejectedValueOnce(httpError(404));
    expect(await unsubscribeLeadFromCampaign(KEY, "cam_abcd1234", "lea_abcd1234")).toBe("not_found");
  });

  it("webhooks: list, add with a secret, delete (a missing one is not an error)", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([{ _id: "hoo_abcd1234", targetUrl: "https://x/y", type: "emailsReplied" }, { targetUrl: "no id" }]));
    expect(await listHooks(KEY)).toEqual([{ id: "hoo_abcd1234", targetUrl: "https://x/y", type: "emailsReplied" }]);
    mockedAxios.request.mockResolvedValueOnce(ok({ _id: "hoo_efgh5678", targetUrl: "https://x/z", type: "emailsBounced" }));
    await addHook(KEY, { targetUrl: "https://x/z", type: "emailsBounced", secret: "s3" });
    expect(mockedAxios.request.mock.calls[1][0].data).toEqual({ targetUrl: "https://x/z", type: "emailsBounced", secret: "s3" });
    mockedAxios.request.mockRejectedValueOnce(httpError(404));
    await expect(deleteHook(KEY, "hoo_efgh5678")).resolves.toBeUndefined();
  });

  it("listActivities asks for version v2, one type, since a date, at most 100", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([{ _id: "act_abcd1234", type: "emailsReplied" }, "junk"]));
    expect(await listActivities(KEY, { type: "emailsReplied", minDate: "2026-12-01T00:00:00.000Z", limit: 500 })).toEqual([{ _id: "act_abcd1234", type: "emailsReplied" }]);
    expect(mockedAxios.request.mock.calls[0][0].params).toEqual({ version: "v2", type: "emailsReplied", minDate: "2026-12-01T00:00:00.000Z", offset: 0, limit: 100 });
  });
});
