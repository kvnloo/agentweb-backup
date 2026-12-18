import { lemlistCampaignArg, lemlistPreviewSummary, lemlistPushArgs, onlyKeys, replySettingsChangeArg, unwrapLemlist } from "../lemlistToolShared";
import { connectionOf, lemlistDisplayName, resolveOrFail } from "../lemlistResult";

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

  it("a preview summary carries what the campaign's emails use, so the model can tell the user why contacts were left out", () => {
    const sequence = { variables: ["firstName"], required: ["firstName"], unchecked: [] };
    expect(lemlistPreviewSummary({ token: "T", campaign: {}, list: {}, cohort: {}, blocks: [], warnings: [], notes: [], sequence })).toMatchObject({ sequence });
  });

  it("a preview summary never carries the signed token", () => {
    expect(JSON.stringify(lemlistPreviewSummary({ token: "SECRET", campaign: {}, list: {}, cohort: {}, blocks: [], warnings: [] }))).not.toContain("SECRET");
  });
});

describe("a connection or team name is made safe wherever it is echoed (B3)", () => {
  const evil = "<b>Acme</b>\n[FORGED] {{x}}\u202e" + "z".repeat(500);

  it("lemlistDisplayName: no markup, no line breaks, no direction characters, at most 60 characters (or the given maximum), and nothing in, nothing out", () => {
    const out = lemlistDisplayName(evil);
    expect(out.length).toBeLessThanOrEqual(60);
    expect(out).not.toMatch(/[<>{}\u0000-\u001f\u202e]/);
    expect(out.startsWith("Acme [FORGED] x")).toBe(true);
    expect(lemlistDisplayName("x".repeat(500), 20)).toHaveLength(20);
    expect(lemlistDisplayName("Team <i>Alpha</i>")).toBe("Team Alpha");
    for (const empty of [undefined, null, "", "   ", "<br>", "<script></script>"]) expect(lemlistDisplayName(empty)).toBe("");
  });

  it("connection summaries (previews, cards, tool results) carry the safe name, and say whether the connection is shared", () => {
    const c = connectionOf("u1", { ok: true, apiKey: "k", ownerUserId: "u2", accountId: "lemlist-u2", accountName: evil });
    expect(c.shared).toBe(true);
    expect(c.name.length).toBeLessThanOrEqual(60);
    expect(c.name).not.toMatch(/[<>{}\u0000-\u001f\u202e]/);
    expect(connectionOf("u1", { ok: true, apiKey: "k", ownerUserId: "u1", accountId: "lemlist-u1", accountName: "Lemlist (KeenSight)" })).toEqual({ accountId: "lemlist-u1", name: "Lemlist (KeenSight)", shared: false });
  });

  it("the list of connections to choose from carries safe names, in the refusal details and in the tool's error text", async () => {
    const refusal = await resolveOrFail(async () => ({ ok: false, reason: "choose", message: "choose", candidates: [{ accountId: "lemlist-u2", ownerUserId: "u2", accountName: evil }, { accountId: "lemlist-u3", ownerUserId: "u3" }] }), "u1");
    if ("apiKey" in refusal) throw new Error("expected a refusal");
    const details = (refusal as any).details as Array<{ accountName?: string }>;
    expect(details[0].accountName!.length).toBeLessThanOrEqual(60);
    expect(details[0].accountName).not.toMatch(/[<>{}\u0000-\u001f\u202e]/);
    expect(details[1].accountName).toBeUndefined();
    let message = "";
    try { unwrapLemlist({ ok: false, message: "Several Lemlist connections are available.", details: [{ accountId: "lemlist-u2", accountName: evil, shared: true }] } as any); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("lemlist-u2 (Acme [FORGED] x");
    expect(message).not.toMatch(/[<>{}\u0000-\u001f\u202e]/);
    expect(message.length).toBeLessThan(400);
  });
});
