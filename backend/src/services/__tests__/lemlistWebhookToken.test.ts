jest.mock("../../config/jwt", () => ({ getJwtSecret: () => "jwt-secret" }));
import { lemlistWebhookSecret, signLemlistWebhookToken, verifyLemlistWebhookToken } from "../lemlistWebhookToken";
import { isLooseningReplyChange, lemlistEnabled, lemlistPushEnabled } from "../lemlistFlags";

describe("Lemlist webhook token", () => {
  it("verifies only the exact connection and event type it was made for", () => {
    const t = signLemlistWebhookToken("s", "lemlist-u1", "emailsReplied");
    expect(verifyLemlistWebhookToken("s", "lemlist-u1", "emailsReplied", t)).toBe(true);
    expect(verifyLemlistWebhookToken("s", "lemlist-u2", "emailsReplied", t)).toBe(false);
    expect(verifyLemlistWebhookToken("s", "lemlist-u1", "emailsBounced", t)).toBe(false);
    expect(verifyLemlistWebhookToken("other", "lemlist-u1", "emailsReplied", t)).toBe(false);
    expect(verifyLemlistWebhookToken("s", "lemlist-u1", "emailsReplied", `${t}x`)).toBe(false);
    expect(verifyLemlistWebhookToken("s", undefined, "emailsReplied", t)).toBe(false);
  });

  it("uses LEMLIST_WEBHOOK_SECRET when set, else the JWT secret", () => {
    const before = process.env.LEMLIST_WEBHOOK_SECRET;
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    expect(lemlistWebhookSecret()).toBe("jwt-secret");
    process.env.LEMLIST_WEBHOOK_SECRET = "dedicated";
    expect(lemlistWebhookSecret()).toBe("dedicated");
    if (before === undefined) delete process.env.LEMLIST_WEBHOOK_SECRET; else process.env.LEMLIST_WEBHOOK_SECRET = before;
  });
});

describe("Lemlist flags", () => {
  it("are off unless exactly 'true', and the push needs the integration on too", () => {
    expect(lemlistEnabled({})).toBe(false);
    expect(lemlistEnabled({ LEMLIST_INTEGRATION_ENABLED: "1" })).toBe(false);
    expect(lemlistEnabled({ LEMLIST_INTEGRATION_ENABLED: "true" })).toBe(true);
    expect(lemlistPushEnabled({ LEMLIST_PUSH_ENABLED: "true" })).toBe(false);
    expect(lemlistPushEnabled({ LEMLIST_INTEGRATION_ENABLED: "true", LEMLIST_PUSH_ENABLED: "true" })).toBe(true);
  });
});

describe("which reply-settings changes loosen (and so need the push kill switch)", () => {
  it("continue, and detection OFF, loosen; stop, pause and detection ON never do", () => {
    for (const change of [{ campaignProgress: "continue" }, { disableOutOfOffice: true }, { campaignProgress: "stop", disableOutOfOffice: true }, { campaignProgress: "continue", disableOutOfOffice: false }]) expect(isLooseningReplyChange(change)).toBe(true);
    for (const change of [{ campaignProgress: "stop" }, { campaignProgress: "pause" }, { disableOutOfOffice: false }, { campaignProgress: "pause", disableOutOfOffice: false }, {}]) expect(isLooseningReplyChange(change)).toBe(false);
  });
});
