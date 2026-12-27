import axios from "axios";
import {
  __configureLemlistClient, addHook, addLeadToCampaign, deleteHook, getCampaignReplySettings, getCampaignSequences, getCampaignStats,
  getContactMessages, getLeadPlacements, getOutOfOfficeActivities, INBOX_MAX_BYTES, toEpochMs, getTeam, LemlistApiError, lemlistRequest, LemlistUnexpectedResponseError, listActivities, listCampaigns, listHooks,
  listMailboxes, listTeamSenders, pauseLeadInCampaign, scrubLemlistSecrets, updateCampaignReplySettings,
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

    it("refuses a request at once, as a retryable rate limit, when 200 are already waiting for their turn on the key (no unbounded queue)", async () => {
      mockedAxios.request.mockResolvedValue(ok({}));
      // the clock does not move while the waiters sleep, so every call books its slot at the same instant, as a burst of concurrent callers does
      __configureLemlistClient({ sleep: async ms => { sleeps.push(ms); }, now: () => 0, random: () => 0.5 });
      const results = await Promise.allSettled(Array.from({ length: 250 }, () => lemlistRequest<any>(KEY, "GET", "/x")));
      const accepted = results.filter(r => r.status === "fulfilled");
      const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(accepted).toHaveLength(200);
      expect(refused).toHaveLength(50);
      for (const r of refused) {
        expect(r.reason).toBeInstanceOf(LemlistApiError);
        expect(r.reason).toMatchObject({ status: 429, outcomeUnknown: false, code: "LOCAL_QUEUE_FULL" });
        expect(r.reason.message).not.toContain(KEY);
      }
      expect(mockedAxios.request).toHaveBeenCalledTimes(200); // the refused ones never reached Lemlist
      expect(sleeps.length).toBeGreaterThan(0);
      expect(Math.max(...sleeps)).toBeLessThanOrEqual(200 * (2000 / 18) + 1); // the longest wait is bounded by the cap
    });

    it("is refused immediately (never retried by the client), is per key, and the queue drains as time passes", async () => {
      mockedAxios.request.mockResolvedValue(ok({}));
      let t = 0;
      __configureLemlistClient({ sleep: async () => undefined, now: () => t, random: () => 0.5 });
      await Promise.allSettled(Array.from({ length: 205 }, () => lemlistRequest<any>(KEY, "GET", "/x")));
      mockedAxios.request.mockClear();
      await expect(lemlistRequest<any>(KEY, "GET", "/x", { maxRetries: 4 })).rejects.toMatchObject({ status: 429 });
      expect(mockedAxios.request).not.toHaveBeenCalled(); // 429 from the local queue is not retried
      await expect(lemlistRequest<any>("another-key", "GET", "/x")).resolves.toEqual({});
      t += 2000 * 12; // a long pause: the booked slots are all in the past
      await expect(lemlistRequest<any>(KEY, "GET", "/x")).resolves.toEqual({});
    });

    it("the cap is configurable, and 0 turns it off", async () => {
      mockedAxios.request.mockResolvedValue(ok({}));
      __configureLemlistClient({ sleep: async () => undefined, now: () => 0, random: () => 0.5, options: { maxPending: 3 } });
      const small = await Promise.allSettled(Array.from({ length: 6 }, () => lemlistRequest<any>(KEY, "GET", "/x")));
      expect(small.filter(r => r.status === "fulfilled")).toHaveLength(3);
      __configureLemlistClient({ sleep: async () => undefined, now: () => 0, random: () => 0.5, options: { maxPending: 0 } });
      const open = await Promise.allSettled(Array.from({ length: 300 }, () => lemlistRequest<any>("key-open", "GET", "/x")));
      expect(open.filter(r => r.status === "fulfilled")).toHaveLength(300);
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

    it.each(["ann@münchen.de", "o'brien@x.com"])("never puts the address %s in an error message: not from the request path, not from Lemlist's own words", async address => {
      for (const call of [
        () => getLeadPlacements(KEY, address, { maxRetries: 0 }),
        () => lemlistRequest<unknown>(KEY, "POST", `/campaigns/cam_abcd1234/leads/${encodeURIComponent(address)}`, { maxRetries: 0 }),
        () => lemlistRequest<unknown>(KEY, "GET", `/leads/${address}`, { maxRetries: 0 }),
      ]) {
        mockedAxios.request.mockRejectedValueOnce(httpError(500, { error: `Lead ${address} (${encodeURIComponent(address)}) could not be read` }));
        const e: any = await call().catch((x: any) => x);
        expect(e).toBeInstanceOf(LemlistApiError);
        const [local, domain] = address.split("@");
        for (const part of [local, domain, encodeURIComponent(domain)]) expect(e.message).not.toContain(part);
        expect(e.message).toContain("[email]");
        expect(e.message).toContain("failed (500)"); // what went wrong is still there
      }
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
    mockedAxios.request.mockResolvedValueOnce(ok({ onReplied: {}, automation: { autoReview: false, autoReviewConditions: ["unverified", 7] } }));
    expect(await getCampaignReplySettings(KEY, "cam_abcd1234")).toEqual({ autoReview: false, autoReviewConditions: ["unverified"] });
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
      // deduplicate=true: Lemlist refuses a lead that is already in ANOTHER campaign, so one person is never put in two sequences
      expect(cfg.params).toEqual({ deduplicate: true });
    });

    it("reports a lead already in the campaign (409, and the pre-December 400) as already_in_campaign", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead already in this campaign", code: "LEAD_ALREADY_IN_CAMPAIGN" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_campaign" });
      mockedAxios.request.mockRejectedValueOnce(httpError(400, "Lead already in the campaign"));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_campaign" });
    });

    it("reports a lead already in ANOTHER campaign (409 LEAD_ALREADY_IN_OTHER_CAMPAIGN, or its words alone, status 409 or 400) as already_in_other_campaign", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead already in other campaign", code: "LEAD_ALREADY_IN_OTHER_CAMPAIGN" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_other_campaign" });
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { code: "LEAD_ALREADY_IN_OTHER_CAMPAIGN" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_other_campaign" });
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead already in other campaign" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_other_campaign" });
      mockedAxios.request.mockRejectedValueOnce(httpError(400, "Lead already in the other campaign"));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_other_campaign" });
    });

    it("keeps the two refusals apart: the same campaign is not 'other', and the other campaign is not 'already in this one'", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead already in this campaign", code: "LEAD_ALREADY_IN_CAMPAIGN" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_campaign" });
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead already in this campaign" }));
      expect(await addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).toEqual({ result: "already_in_campaign" });
    });

    it("a 409 or 400 that is neither is still thrown, and so is the other-campaign wording on any other status", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Too many leads in this campaign", code: "LIMIT" }));
      await expect(addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).rejects.toMatchObject({ status: 409 });
      mockedAxios.request.mockRejectedValueOnce(httpError(400, { error: "invalid email" }));
      await expect(addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).rejects.toMatchObject({ status: 400 });
      mockedAxios.request.mockRejectedValueOnce(httpError(403, { error: "Lead already in other campaign", code: "LEAD_ALREADY_IN_OTHER_CAMPAIGN" }));
      await expect(addLeadToCampaign(KEY, "cam_abcd1234", { email: "a@x.com" })).rejects.toMatchObject({ status: 403 });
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

  it("getLeadPlacements sends exactly GET /leads/{email}?version=v2 (without v2 Lemlist may answer one lead object, and only one campaign would be stopped)", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([]));
    await getLeadPlacements(KEY, " Ann@X.com ");
    expect(mockedAxios.request).toHaveBeenCalledTimes(1);
    const cfg = mockedAxios.request.mock.calls[0][0];
    expect(cfg.method).toBe("GET");
    expect(cfg.url).toBe("https://api.lemlist.com/api/leads/ann%40x.com");
    expect(cfg.params).toEqual({ version: "v2" });
    expect(cfg.data).toBeUndefined();
  });

  it("getLeadPlacements still reads a single lead object (the shape without v2) and a row with no campaign or no id is dropped", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ _id: "lea_abcd1234", status: "running", campaign: { id: "cam_abcd1234", name: "Q1" } }));
    expect(await getLeadPlacements(KEY, "a@x.com")).toEqual([{ leadId: "lea_abcd1234", campaignId: "cam_abcd1234", campaignName: "Q1", status: "running" }]);
    mockedAxios.request.mockResolvedValueOnce(ok([{ _id: "lea_nocampaign", status: "running" }, { status: "running", campaign: { id: "cam_x0000001" } }, { _id: "lea_old00001", state: "paused", campaignId: "cam_old00001" }]));
    expect(await getLeadPlacements(KEY, "a@x.com")).toEqual([{ leadId: "lea_old00001", campaignId: "cam_old00001", campaignName: "", status: "paused" }]);
    mockedAxios.request.mockResolvedValueOnce(ok("not a lead"));
    await expect(getLeadPlacements(KEY, "a@x.com")).rejects.toBeInstanceOf(LemlistUnexpectedResponseError);
  });

  it("the request shapes of the webhook calls: list, create (with the secret), delete", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([]));
    await listHooks(KEY);
    let cfg = mockedAxios.request.mock.calls[0][0];
    expect([cfg.method, cfg.url, cfg.params, cfg.data]).toEqual(["GET", "https://api.lemlist.com/api/hooks", undefined, undefined]);
    mockedAxios.request.mockResolvedValueOnce(ok({ _id: "hoo_new00001", targetUrl: "https://x/z", type: "emailsReplied" }));
    await addHook(KEY, { targetUrl: "https://x/z", type: "emailsReplied", secret: "s3" });
    cfg = mockedAxios.request.mock.calls[1][0];
    expect([cfg.method, cfg.url, cfg.params, cfg.data]).toEqual(["POST", "https://api.lemlist.com/api/hooks", undefined, { targetUrl: "https://x/z", type: "emailsReplied", secret: "s3" }]);
    mockedAxios.request.mockResolvedValueOnce(ok({ _id: "hoo_new00002", targetUrl: "https://x/y", type: "emailsBounced" }));
    await addHook(KEY, { targetUrl: "https://x/y", type: "emailsBounced" });
    expect(mockedAxios.request.mock.calls[2][0].data).toEqual({ targetUrl: "https://x/y", type: "emailsBounced" }); // no secret key at all when there is none
    mockedAxios.request.mockResolvedValueOnce(ok({}));
    await deleteHook(KEY, "hoo_new00001");
    cfg = mockedAxios.request.mock.calls[3][0];
    expect([cfg.method, cfg.url, cfg.params, cfg.data]).toEqual(["DELETE", "https://api.lemlist.com/api/hooks/hoo_new00001", undefined, undefined]);
    await expect(deleteHook(KEY, "../hooks")).rejects.toThrow(/webhook id is required/);
  });

  it("the request shape of adding a lead: POST /campaigns/{id}/leads/?deduplicate=true with the cleaned fields only", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok({ _id: "lea_abcd1234" }));
    await addLeadToCampaign(KEY, "cam_abcd1234", { email: " Ann@X.com ", firstName: " Ann ", lastName: "", companyName: "Acme", jobTitle: "CFO", phone: "+1 555", linkedinUrl: "https://www.linkedin.com/in/a", companyDomain: "acme.com" });
    const cfg = mockedAxios.request.mock.calls[0][0];
    expect([cfg.method, cfg.url]).toEqual(["POST", "https://api.lemlist.com/api/campaigns/cam_abcd1234/leads/"]);
    expect(cfg.params).toEqual({ deduplicate: true });
    expect(cfg.data).toEqual({ email: "ann@x.com", firstName: "Ann", companyName: "Acme", jobTitle: "CFO", phone: "+1 555", linkedinUrl: "https://www.linkedin.com/in/a", companyDomain: "acme.com" });
    expect(JSON.stringify(cfg)).not.toMatch(/findEmail|verifyEmail|linkedinEnrichment|findPhone/);
  });

  describe("pauseLeadInCampaign (the reversible stop)", () => {
    it("POSTs /leads/pause/{lea_ id} with only the campaignId, and sends no body, no email and no action", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok({}));
      expect(await pauseLeadInCampaign(KEY, "lea_abcd1234", "cam_efgh5678")).toBe("paused");
      expect(mockedAxios.request).toHaveBeenCalledTimes(1);
      const cfg = mockedAxios.request.mock.calls[0][0];
      expect(cfg.method).toBe("POST");
      expect(cfg.url).toBe("https://api.lemlist.com/api/leads/pause/lea_abcd1234");
      expect(cfg.params).toEqual({ campaignId: "cam_efgh5678" });
      expect(cfg.data).toBeUndefined();
    });

    it("answers whatever 2xx body Lemlist sends (none is documented)", async () => {
      for (const body of [undefined, "", { ok: true }, [], { status: "paused" }]) {
        mockedAxios.request.mockResolvedValueOnce(ok(body));
        expect(await pauseLeadInCampaign(KEY, "lea_abcd1234", "cam_efgh5678")).toBe("paused");
      }
    });

    it("maps a 404 to not_found and a 409 that says NOT_LAUNCHED to not_launched, nothing else", async () => {
      mockedAxios.request.mockRejectedValueOnce(httpError(404, { error: "Lead not found", code: "LEAD_NOT_FOUND" }));
      expect(await pauseLeadInCampaign(KEY, "lea_abcd1234", "cam_efgh5678")).toBe("not_found");
      mockedAxios.request.mockRejectedValueOnce(httpError(409, { error: "Lead not launched", code: "LEAD_END_NOT_LAUNCHED" }));
      expect(await pauseLeadInCampaign(KEY, "lea_abcd1234", "cam_efgh5678")).toBe("not_launched");
    });

    it("any other refusal is thrown with its status in the message and on the error (402 plan, 403, 409 without that code, 400, 5xx)", async () => {
      for (const [status, body] of [[402, { error: "upgrade" }], [403, { error: "no" }], [409, { error: "conflict", code: "SOMETHING_ELSE" }], [409, undefined], [400, { error: "bad" }], [500, undefined]] as const) {
        mockedAxios.request.mockRejectedValueOnce(httpError(status, body));
        const e = await pauseLeadInCampaign(KEY, "lea_abcd1234", "cam_efgh5678", { maxRetries: 0 }).catch((x: any) => x);
        expect(e).toBeInstanceOf(LemlistApiError);
        expect(e.status).toBe(status);
        expect(e.message).toContain(`(${status})`);
        expect(e.message).not.toContain(KEY);
      }
    });

    it("refuses an email, or anything that is not a lea_ and cam_ id, before any request", async () => {
      await expect(pauseLeadInCampaign(KEY, "ann@x.com", "cam_efgh5678")).rejects.toThrow(/lead id is required/);
      await expect(pauseLeadInCampaign(KEY, "lea_abcd1234", "nope")).rejects.toThrow(/campaign id is required/);
      await expect(pauseLeadInCampaign(KEY, "lea_abcd1234/../x", "cam_efgh5678")).rejects.toThrow();
      expect(mockedAxios.request).not.toHaveBeenCalled();
    });
  });

  describe("getContactMessages (the contact's inbox thread)", () => {
    it("GETs /inbox/{ctc_ id} with no query and no body", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok({ data: [] }));
      expect(await getContactMessages(KEY, "ctc_abcd1234")).toEqual([]);
      expect(mockedAxios.request).toHaveBeenCalledTimes(1);
      const cfg = mockedAxios.request.mock.calls[0][0];
      expect(cfg.method).toBe("GET");
      expect(cfg.url).toBe("https://api.lemlist.com/api/inbox/ctc_abcd1234");
      expect(cfg.params).toBeUndefined();
      expect(cfg.data).toBeUndefined();
    });

    it("reads the documented example (`message` is the HTML, in `data`) and the schema (`body`), and a bare list or `messages`", async () => {
      const when = "2026-12-10T10:00:00.000Z";
      mockedAxios.request.mockResolvedValueOnce(ok({ data: [{ type: "emailsReplied", subject: "Re: hi", message: "<p>yes</p>", createdAt: when }] }));
      expect(await getContactMessages(KEY, "ctc_abcd1234")).toEqual([{ type: "emailsReplied", subject: "Re: hi", body: "<p>yes</p>", at: Date.parse(when) }]);
      mockedAxios.request.mockResolvedValueOnce(ok({ data: [{ type: "emailsReplied", body: "plain yes", sentAt: when }] }));
      expect(await getContactMessages(KEY, "ctc_abcd1234")).toEqual([{ type: "emailsReplied", body: "plain yes", at: Date.parse(when) }]);
      mockedAxios.request.mockResolvedValueOnce(ok([{ type: "emailsSent", date: when }]));
      expect(await getContactMessages(KEY, "ctc_abcd1234")).toEqual([{ type: "emailsSent", at: Date.parse(when) }]);
      mockedAxios.request.mockResolvedValueOnce(ok({ messages: [{ type: "emailsReplied", text: "t" }, "junk", null] }));
      expect(await getContactMessages(KEY, "ctc_abcd1234")).toEqual([{ type: "emailsReplied", body: "t" }]);
    });

    it("caps what it reads of a thread at 1 MB (axios refuses a longer answer), and no other call carries that cap", async () => {
      expect(INBOX_MAX_BYTES).toBe(1024 * 1024);
      mockedAxios.request.mockResolvedValueOnce(ok({ data: [] }));
      await getContactMessages(KEY, "ctc_abcd1234");
      expect(mockedAxios.request.mock.calls[0][0].maxContentLength).toBe(1_048_576);
      mockedAxios.request.mockClear();
      mockedAxios.request.mockResolvedValueOnce(ok({ _id: "tea_abcd1234", name: "x" }));
      await getTeam(KEY);
      expect(mockedAxios.request.mock.calls[0][0]).not.toHaveProperty("maxContentLength");
      mockedAxios.request.mockRejectedValueOnce(Object.assign(new Error("maxContentLength size of 1048576 exceeded"), { code: "ERR_BAD_RESPONSE" }));
      await expect(getContactMessages(KEY, "ctc_abcd1234", { maxRetries: 0 })).rejects.toBeInstanceOf(LemlistApiError);
    });

    it("reads a time given as epoch seconds, epoch milliseconds, or either as a string of digits, as well as an ISO date", async () => {
      const ms = Date.parse("2026-12-10T10:00:00.000Z");
      mockedAxios.request.mockResolvedValueOnce(ok({ data: [
        { type: "emailsReplied", createdAt: ms }, { type: "emailsReplied", createdAt: Math.floor(ms / 1000) }, { type: "emailsReplied", createdAt: String(ms) },
        { type: "emailsReplied", sentAt: String(Math.floor(ms / 1000)) }, { type: "emailsReplied", createdAt: "garbage", sentAt: ms }, { type: "emailsReplied", createdAt: 0, date: -5 },
      ] }));
      expect((await getContactMessages(KEY, "ctc_abcd1234")).map(m => m.at)).toEqual([ms, ms - (ms % 1000), ms, ms - (ms % 1000), ms, undefined]);
    });

    it("prefers `message` over `body` when both are there, and an undated message carries no time", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok({ data: [{ type: "emailsReplied", message: "from message", body: "from body", createdAt: "not a date" }] }));
      expect(await getContactMessages(KEY, "ctc_abcd1234")).toEqual([{ type: "emailsReplied", body: "from message" }]);
    });

    it("an answer that is not a list is an error (the caller then counts the reply), and so is a refusal; a bad id is refused before any request", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok({ unexpected: true }));
      await expect(getContactMessages(KEY, "ctc_abcd1234")).rejects.toBeInstanceOf(LemlistUnexpectedResponseError);
      mockedAxios.request.mockRejectedValueOnce(httpError(402, { error: "upgrade" }));
      await expect(getContactMessages(KEY, "ctc_abcd1234", { maxRetries: 0 })).rejects.toMatchObject({ status: 402 });
      mockedAxios.request.mockClear();
      await expect(getContactMessages(KEY, "ann@x.com")).rejects.toThrow(/contact id is required/);
      await expect(getContactMessages(KEY, "ctc_abcd1234/../x")).rejects.toThrow();
      expect(mockedAxios.request).not.toHaveBeenCalled();
    });
  });

  describe("getOutOfOfficeActivities", () => {
    it("asks for exactly the lead's out-of-office activities since the time: version v2, type, leadId, minDate, nothing else", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok([{ _id: "act_ooo00001", type: "outOfOffice" }, "junk"]));
      expect(await getOutOfOfficeActivities(KEY, { leadId: "lea_abcd1234", minDate: "2026-12-09T10:55:00.000Z", maxDate: "2026-12-09T11:05:00.000Z" })).toEqual([{ _id: "act_ooo00001", type: "outOfOffice" }]);
      expect(mockedAxios.request).toHaveBeenCalledTimes(1);
      const cfg = mockedAxios.request.mock.calls[0][0];
      expect(cfg.method).toBe("GET");
      expect(cfg.url).toBe("https://api.lemlist.com/api/activities");
      expect(cfg.params).toEqual({ version: "v2", type: "outOfOffice", leadId: "lea_abcd1234", minDate: "2026-12-09T10:55:00.000Z", maxDate: "2026-12-09T11:05:00.000Z" });
      expect(cfg.data).toBeUndefined();
    });

    it("an empty list means no out-of-office; a body that is not a list is an error, not 'none'", async () => {
      mockedAxios.request.mockResolvedValueOnce(ok([]));
      expect(await getOutOfOfficeActivities(KEY, { leadId: "lea_abcd1234", minDate: "2026-12-09T10:55:00.000Z", maxDate: "2026-12-09T11:05:00.000Z" })).toEqual([]);
      mockedAxios.request.mockResolvedValueOnce(ok({ error: "x" }));
      await expect(getOutOfOfficeActivities(KEY, { leadId: "lea_abcd1234", minDate: "2026-12-09T10:55:00.000Z", maxDate: "2026-12-09T11:05:00.000Z" })).rejects.toBeInstanceOf(LemlistUnexpectedResponseError);
    });

    it("refuses a lead id that is not a lea_ id before any request, and surfaces a Lemlist refusal", async () => {
      await expect(getOutOfOfficeActivities(KEY, { leadId: "ann@x.com", minDate: "2026-12-09T10:55:00.000Z", maxDate: "2026-12-09T11:05:00.000Z" })).rejects.toThrow(/lead id is required/);
      expect(mockedAxios.request).not.toHaveBeenCalled();
      mockedAxios.request.mockRejectedValueOnce(httpError(403, { error: "no" }));
      await expect(getOutOfOfficeActivities(KEY, { leadId: "lea_abcd1234", minDate: "x", maxDate: "y" }, { maxRetries: 0 })).rejects.toMatchObject({ status: 403 });
    });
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

  it("listHooks keeps Lemlist's disabled flag and reason (a webhook it switched off after a 404 or 410), and adds neither to a working one", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([
      { _id: "hoo_dead0001", targetUrl: "https://x/dead", type: "emailsReplied", disabled: true, disabledReason: "deliveryError" },
      { _id: "hoo_live0001", targetUrl: "https://x/live", type: "emailsBounced", disabled: false },
      { _id: "hoo_live0002", targetUrl: "https://x/live2", disabledReason: "" },
    ]));
    expect(await listHooks(KEY)).toEqual([
      { id: "hoo_dead0001", targetUrl: "https://x/dead", type: "emailsReplied", disabled: true, disabledReason: "deliveryError" },
      { id: "hoo_live0001", targetUrl: "https://x/live", type: "emailsBounced" },
      { id: "hoo_live0002", targetUrl: "https://x/live2" },
    ]);
  });

  it("listActivities asks for version v2, one type, since a date, at most 100", async () => {
    mockedAxios.request.mockResolvedValueOnce(ok([{ _id: "act_abcd1234", type: "emailsReplied" }, "junk"]));
    expect(await listActivities(KEY, { type: "emailsReplied", minDate: "2026-12-01T00:00:00.000Z", limit: 500 })).toEqual([{ _id: "act_abcd1234", type: "emailsReplied" }]);
    expect(mockedAxios.request.mock.calls[0][0].params).toEqual({ version: "v2", type: "emailsReplied", minDate: "2026-12-01T00:00:00.000Z", offset: 0, limit: 100 });
  });

  describe("toEpochMs", () => {
    it("tells seconds from milliseconds (below 1e11 is seconds), accepts digits as a string and an ISO date, and refuses anything else", () => {
      expect(toEpochMs(1_733_740_800)).toBe(1_733_740_800_000);
      expect(toEpochMs(1_733_740_800_000)).toBe(1_733_740_800_000);
      expect(toEpochMs("1733740800")).toBe(1_733_740_800_000);
      expect(toEpochMs(" 1733740800000 ")).toBe(1_733_740_800_000);
      expect(toEpochMs("1733740800.5")).toBe(1_733_740_800_500);
      expect(toEpochMs("2026-12-10T10:00:00.000Z")).toBe(Date.parse("2026-12-10T10:00:00.000Z"));
      expect(toEpochMs(99_999_999_999)).toBe(99_999_999_999_000);
      expect(toEpochMs(100_000_000_000)).toBe(100_000_000_000);
      for (const bad of [0, -1, Number.NaN, Infinity, "", "abc", "12", null, undefined, {}, [], true]) expect([bad, toEpochMs(bad)]).toEqual([bad, undefined]);
    });
  });
});
