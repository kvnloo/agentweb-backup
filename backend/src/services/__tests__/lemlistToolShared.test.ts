import { lemlistCampaignArg, lemlistPreviewSummary, lemlistPushArgs, onlyKeys, replySettingsChangeArg, unwrapLemlist } from "../lemlistToolShared";

describe("lemlistToolShared", () => {
  it("accepts only Lemlist campaign ids", () => {
    expect(lemlistCampaignArg("cam_A1b2C3d4")).toBe("cam_A1b2C3d4");
    for (const bad of ["123", "lea_A1b2C3d4", "cam_../x", 5, undefined]) expect(() => lemlistCampaignArg(bad)).toThrow(/campaignId/);
  });

  it("push arguments: unknown keys refused, null treated as omitted, cohort a positive whole number", () => {
    expect(lemlistPushArgs({ listId: "l1", campaignId: "cam_A1b2C3d4", includeUnverified: null, cohort: 10 })).toEqual({ listId: "l1", campaignId: "cam_A1b2C3d4", includeUnverified: false, cohort: 10 });
    expect(() => lemlistPushArgs({ listId: "l1", campaignId: "cam_A1b2C3d4", token: "x" })).toThrow("Invalid Lemlist arguments");
    expect(() => lemlistPushArgs({ listId: "l1", campaignId: "cam_A1b2C3d4", cohort: 0 })).toThrow("cohort");
    expect(onlyKeys(null, [])).toEqual({});
  });

  it("settings change: only the two reply fields, at least one", () => {
    expect(replySettingsChangeArg({ campaignProgress: "stop" })).toEqual({ campaignProgress: "stop" });
    expect(replySettingsChangeArg({ disableOutOfOffice: false })).toEqual({ disableOutOfOffice: false });
    expect(() => replySettingsChangeArg({})).toThrow();
    expect(() => replySettingsChangeArg({ campaignProgress: "delete" })).toThrow();
  });

  it("a refusal becomes the tool's error, listing connections to choose from", () => {
    expect(() => unwrapLemlist({ ok: false, message: "Several Lemlist connections are available.", details: [{ accountId: "lemlist-u2", accountName: "Team", shared: true }] } as any))
      .toThrow("Available connections: lemlist-u2 (Team), shared by a teammate.");
    expect(unwrapLemlist({ ok: true, x: 1 })).toEqual({ ok: true, x: 1 });
  });

  it("a preview summary never carries the signed token", () => {
    expect(JSON.stringify(lemlistPreviewSummary({ token: "SECRET", campaign: {}, list: {}, cohort: {}, blocks: [], warnings: [] }))).not.toContain("SECRET");
  });
});
