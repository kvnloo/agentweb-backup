import {
  buildLemlistMarker, getLemlistMarker, isMarkedForLemlistCampaign, lemlistMarkerKey, lemlistMarkerKeyAvailable, lemlistMarkerSecret, lemlistMarkerSecretWarning, lemlistMarkersFor, LemlistMarkerKeyUnavailableError, isPushedToLemlist,
  verifyLemlistMarker, type LemlistMarker,
} from "../lemlistMarkers";
import { signLemlistWebhookToken } from "../lemlistWebhookToken";
import { createHmac } from "crypto";

// The JWT secret is what the marker key falls back to when no dedicated secret is set; mocked so a test can make it unreadable or empty.
const mockJwtSecret = jest.fn<string, []>();
jest.mock("../../config/jwt", () => ({ getJwtSecret: () => mockJwtSecret() }));

/**
 * The marker lives in the CRM lead's `system` sidecar, which any user who can edit a list can write through PUT /api/crm/lists/:list/leads/:lead. So a
 * marker only counts with a valid signature, and every field the event matching relies on is signed.
 */
const SECRET = "marker-test-secret";
const ACC = "lemlist-u1";
const C = "cam_abcd1234";
const NOW = new Date("2026-12-09T12:00:00.000Z");

const saved = { webhook: process.env.LEMLIST_WEBHOOK_SECRET, jwt: process.env.JWT_SECRET };
beforeEach(() => {
  process.env.LEMLIST_WEBHOOK_SECRET = SECRET;
  mockJwtSecret.mockReset().mockImplementation(() => { throw new Error("JWT_SECRET is not set"); });
});
afterAll(() => {
  for (const [key, v] of [["LEMLIST_WEBHOOK_SECRET", saved.webhook], ["JWT_SECRET", saved.jwt]] as const) { if (v === undefined) delete process.env[key]; else process.env[key] = v; }
});

const signed = (over: Partial<Parameters<typeof buildLemlistMarker>[0]> = {}) => buildLemlistMarker({ campaignId: C, accountId: ACC, email: "Ann@X.com", lemlistLeadId: "lea_abcd1234", now: NOW, ...over });
const lead = (marker: unknown, campaignId = C, extra: Record<string, unknown> = {}) => ({ listId: "l1", leadId: "d1", email: "ann@x.com", system: { [lemlistMarkerKey(campaignId)]: marker }, ...extra });

describe("a signed Lemlist marker", () => {
  it("is built with a hex HMAC and verifies for exactly the campaign it was made for", () => {
    const m = signed();
    expect(m).toMatchObject({ accountId: ACC, email: "ann@x.com", lemlistLeadId: "lea_abcd1234", state: "pushed", pushedAt: NOW.toISOString() });
    expect(m.sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyLemlistMarker(C, m)).toBe(true);
    expect(getLemlistMarker(lead(m), C)).toEqual(m);
    expect(isMarkedForLemlistCampaign(lead(m), C)).toBe(true);
    expect(lemlistMarkersFor(lead(m), ACC)).toEqual([{ campaignId: C, marker: m }]);
  });

  it("is signed over a JSON array of the version, account, campaign, email, Lemlist lead id, state and time, with a key derived from the secret (not the secret itself)", () => {
    const m = signed();
    const key = createHmac("sha256", SECRET).update("lemlist-marker-key-v1").digest();
    const payload = JSON.stringify(["lemlist-marker-v1", ACC, C, "ann@x.com", "lea_abcd1234", "pushed", NOW.toISOString()]);
    expect(m.sig).toBe(createHmac("sha256", key).update(payload).digest("hex"));
    expect(m.sig).not.toBe(createHmac("sha256", SECRET).update(payload).digest("hex"));
    // the old joined form is no longer what is signed
    const joined = `lemlist-marker-v1|${ACC}|${C}|ann@x.com|lea_abcd1234|pushed|${NOW.toISOString()}`;
    expect(m.sig).not.toBe(createHmac("sha256", key).update(joined).digest("hex"));
  });

  it("no field can run into the next: two different tuples that join to the same '|' string sign differently", () => {
    const a = signed({ accountId: "lemlist-a|b", now: NOW });
    const b = buildLemlistMarker({ campaignId: "b|" + C, accountId: "lemlist-a", email: "Ann@X.com", lemlistLeadId: "lea_abcd1234", now: NOW });
    expect(a.sig).not.toBe(b.sig);
    // a marker for account "lemlist-a|b" does not verify as one for account "lemlist-a" with the campaign id shifted
    expect(verifyLemlistMarker(`b|${C}`, { ...a, accountId: "lemlist-a" })).toBe(false);
  });

  it("an empty Lemlist lead id signs as an empty field, and `preexisting` is not part of the proof", () => {
    const m = signed({ lemlistLeadId: undefined, preexisting: true });
    expect(m.lemlistLeadId).toBeUndefined();
    expect(verifyLemlistMarker(C, m)).toBe(true);
    expect(verifyLemlistMarker(C, { ...m, preexisting: undefined })).toBe(true);
  });

  it("the marker key is not the webhook token key: a webhook token is not a marker signature", () => {
    expect(signed().sig).not.toBe(signLemlistWebhookToken(SECRET, ACC, "emailsReplied"));
  });
});

describe("the Lemlist lead id inside a marker is a Lemlist id or nothing", () => {
  it("building a marker leaves out an id that is not a lea_ style id, and signs the marker without it", () => {
    for (const bad of ["not an id", "lea_", "../x", "lea_abcd1234/../x", "x".repeat(100), "lea abcd"]) {
      const m = signed({ lemlistLeadId: bad });
      expect(m.lemlistLeadId).toBeUndefined();
      expect(verifyLemlistMarker(C, m)).toBe(true);
    }
    expect(signed({ lemlistLeadId: "lea_abcd1234" }).lemlistLeadId).toBe("lea_abcd1234");
  });

  it("a marker that carries a bad id is rejected even when its signature matches what was signed", () => {
    const key = createHmac("sha256", SECRET).update("lemlist-marker-key-v1").digest();
    const base = { pushedAt: NOW.toISOString(), accountId: ACC, email: "ann@x.com", state: "pushed" as const };
    for (const bad of ["not an id", "../x", 5 as unknown as string]) {
      const sig = createHmac("sha256", key).update(JSON.stringify(["lemlist-marker-v1", ACC, C, "ann@x.com", bad, "pushed", NOW.toISOString()])).digest("hex");
      expect(verifyLemlistMarker(C, { ...base, lemlistLeadId: bad, sig })).toBe(false);
    }
  });
});

describe("rotating the webhook secret does not orphan the markers once LEMLIST_MARKER_SECRET is set", () => {
  beforeEach(() => { delete process.env.LEMLIST_MARKER_SECRET; });
  afterEach(() => { delete process.env.LEMLIST_MARKER_SECRET; });

  it("with LEMLIST_MARKER_SECRET set, changing LEMLIST_WEBHOOK_SECRET keeps every marker valid, and changing the marker secret does not", () => {
    process.env.LEMLIST_MARKER_SECRET = "dedicated-marker-secret";
    const m = signed();
    process.env.LEMLIST_WEBHOOK_SECRET = "a-completely-new-webhook-secret";
    expect(verifyLemlistMarker(C, m)).toBe(true);
    expect(isMarkedForLemlistCampaign(lead(m), C)).toBe(true);
    expect(lemlistMarkersFor(lead(m), ACC)).toHaveLength(1);
    process.env.LEMLIST_MARKER_SECRET = "another-marker-secret";
    expect(verifyLemlistMarker(C, m)).toBe(false);
  });

  it("the marker key comes from the marker secret when there is one", () => {
    process.env.LEMLIST_MARKER_SECRET = "dedicated-marker-secret";
    const key = createHmac("sha256", "dedicated-marker-secret").update("lemlist-marker-key-v1").digest();
    const payload = JSON.stringify(["lemlist-marker-v1", ACC, C, "ann@x.com", "lea_abcd1234", "pushed", NOW.toISOString()]);
    expect(signed().sig).toBe(createHmac("sha256", key).update(payload).digest("hex"));
    expect(lemlistMarkerSecret()).toBe("dedicated-marker-secret");
  });

  it("without it the webhook secret chain is used (so rotating that secret DOES invalidate markers: the reason to set the marker secret first)", () => {
    const m = signed();
    expect(lemlistMarkerSecret()).toBe(SECRET);
    process.env.LEMLIST_WEBHOOK_SECRET = "rotated";
    expect(verifyLemlistMarker(C, m)).toBe(false);
    process.env.LEMLIST_MARKER_SECRET = ""; // an empty value is not a secret
    expect(lemlistMarkerSecret()).toBe("rotated");
  });

  it("an unreadable webhook secret does not matter when a marker secret is set, and a missing pair is still fail-closed", () => {
    mockJwtSecret.mockImplementation(() => { throw new Error("JWT_SECRET is not set"); });
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    process.env.LEMLIST_MARKER_SECRET = "dedicated-marker-secret";
    expect(lemlistMarkerKeyAvailable()).toBe(true);
    delete process.env.LEMLIST_MARKER_SECRET;
    expect(lemlistMarkerKeyAvailable()).toBe(false);
  });
});

describe("a marker belongs to the address it was written for", () => {
  it("a valid marker copied onto another lead does not count there, for any reader", () => {
    const m = signed({ email: "ann@x.com" });
    const other = lead(m, C, { email: "bob@x.com", leadId: "d2" });
    expect(getLemlistMarker(other, C)).toBeUndefined();
    expect(isMarkedForLemlistCampaign(other, C)).toBe(false);
    expect(lemlistMarkersFor(other, ACC)).toEqual([]);
  });

  it("matches the lead's address whatever its case or padding, and a lead with no address counts for nothing", () => {
    const m = signed({ email: "ann@x.com" });
    expect(isMarkedForLemlistCampaign(lead(m, C, { email: "  Ann@X.COM " }), C)).toBe(true);
    expect(lemlistMarkersFor(lead(m, C, { email: "ANN@x.com" }), ACC)).toHaveLength(1);
    for (const email of [undefined, "", 5, null]) {
      const l = lead(m, C, { email });
      expect(isMarkedForLemlistCampaign(l, C)).toBe(false);
      expect(lemlistMarkersFor(l, ACC)).toEqual([]);
    }
  });
});

describe("a marker with no valid signature does not exist", () => {
  const warn = () => (console.warn as jest.Mock).mock.calls.map(c => c.join(" "));
  beforeEach(() => { jest.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  const shape = (over: Record<string, unknown> = {}) => ({ pushedAt: NOW.toISOString(), accountId: ACC, email: "ann@x.com", state: "pushed", ...over });

  it("a forged marker (valid shape, no sig) is ignored by every reader", () => {
    const forged = shape();
    expect(getLemlistMarker(lead(forged), C)).toBeUndefined();
    expect(isMarkedForLemlistCampaign(lead(forged), C)).toBe(false);
    expect(lemlistMarkersFor(lead(forged), ACC)).toEqual([]);
  });

  it("a sig that is not a 64-character hex string is ignored without throwing", () => {
    for (const sig of ["", "x", "g".repeat(64), "A".repeat(64), "0".repeat(63), "0".repeat(65), 5, null, {}, ["a"]]) {
      expect(verifyLemlistMarker(C, shape({ sig }) as unknown as LemlistMarker)).toBe(false);
      expect(isMarkedForLemlistCampaign(lead(shape({ sig })), C)).toBe(false);
    }
  });

  it.each([
    ["accountId", { accountId: "lemlist-u2" }],
    ["email", { email: "victim@y.com" }],
    ["state", { state: "released" }],
    ["pushedAt", { pushedAt: "2026-12-10T00:00:00.000Z" }],
    ["lemlistLeadId", { lemlistLeadId: "lea_zzzz9999" }],
    ["lemlistLeadId removed", { lemlistLeadId: undefined }],
  ])("a valid marker with its %s changed is rejected", (_name, change) => {
    const tampered = { ...signed(), ...change } as LemlistMarker;
    expect(verifyLemlistMarker(C, tampered)).toBe(false);
    expect(getLemlistMarker(lead(tampered), C)).toBeUndefined();
    expect(lemlistMarkersFor(lead(tampered), (change as any).accountId ?? ACC)).toEqual([]);
  });

  it("a valid marker moved to another campaign's key is rejected (the campaign is signed)", () => {
    const m = signed();
    expect(getLemlistMarker(lead(m, "cam_zzzz9999"), "cam_zzzz9999")).toBeUndefined();
    expect(lemlistMarkersFor(lead(m, "cam_zzzz9999"), ACC)).toEqual([]);
  });

  it("a signature made with another secret is rejected", () => {
    process.env.LEMLIST_WEBHOOK_SECRET = "another-secret";
    const foreign = signed();
    process.env.LEMLIST_WEBHOOK_SECRET = SECRET;
    expect(verifyLemlistMarker(C, foreign)).toBe(false);
  });

  it("garbage in the sidecar (not an object, missing fields) is simply not a marker", () => {
    for (const value of [null, "x", 5, [], {}, { state: "pushed" }, { accountId: ACC }]) {
      expect(getLemlistMarker(lead(value), C)).toBeUndefined();
      expect(lemlistMarkersFor(lead(value), ACC)).toEqual([]);
    }
    expect(lemlistMarkersFor({ system: undefined }, ACC)).toEqual([]);
    expect(lemlistMarkersFor(null, ACC)).toEqual([]);
  });

  it("a campaign id taken from a `system` key a user named cannot forge a log line: no line break survives and it is cut at 80 characters", () => {
    const evilKey = `lemlist_cam_x\n[LemlistMarkers] FORGED ${"z".repeat(200)}`;
    const forged = { listId: "lw", leadId: "devil1", system: { [evilKey]: shape() } };
    lemlistMarkersFor(forged, ACC);
    const lines = warn().filter(l => l.includes("lw/devil1"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n]/);
    expect(lines[0]).not.toContain("z".repeat(81));
    expect(lines[0]).toContain("FORGED");
  });

  it("warns once per lead id, never with the address or the marker, and not for a valid marker or an absent one", () => {
    const forged = lead(shape(), C, { listId: "lw", leadId: "dwarn1" });
    for (let i = 0; i < 5; i++) { getLemlistMarker(forged, C); isMarkedForLemlistCampaign(forged, C); lemlistMarkersFor(forged, ACC); }
    expect(warn().filter(l => l.includes("lw/dwarn1"))).toHaveLength(1);
    expect(warn().join("\n")).not.toMatch(/ann@x\.com|lemlist-u1|pushedAt/);
    getLemlistMarker(lead(signed(), C, { listId: "lw", leadId: "dok" }), C);
    getLemlistMarker({ listId: "lw", leadId: "dnone", system: {} }, C);
    expect(warn().filter(l => l.includes("dok") || l.includes("dnone"))).toEqual([]);
    getLemlistMarker(lead(shape(), C, { listId: "lw", leadId: "dwarn2" }), C);
    expect(warn().filter(l => l.includes("lw/dwarn2"))).toHaveLength(1);
  });
});

describe("with no server secret nothing can be signed or trusted (fail closed)", () => {
  beforeEach(() => {
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    delete process.env.JWT_SECRET;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("a marker signed while the secret was readable is not trusted when it is not", () => {
    process.env.LEMLIST_WEBHOOK_SECRET = SECRET;
    const m = signed();
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    expect(lemlistMarkerKeyAvailable()).toBe(false);
    expect(verifyLemlistMarker(C, m)).toBe(false);
    expect(isMarkedForLemlistCampaign(lead(m), C)).toBe(false);
    expect(lemlistMarkersFor(lead(m), ACC)).toEqual([]);
  });

  it("building a marker throws a typed error rather than writing an unsigned one", () => {
    expect(() => signed()).toThrow(LemlistMarkerKeyUnavailableError);
    process.env.LEMLIST_WEBHOOK_SECRET = "";
    expect(() => signed()).toThrow(LemlistMarkerKeyUnavailableError);
  });

  it("falls back to the JWT secret as the webhook tokens do", () => {
    mockJwtSecret.mockReturnValue("jwt-fallback");
    expect(lemlistMarkerKeyAvailable()).toBe(true);
    expect(verifyLemlistMarker(C, signed())).toBe(true);
  });

  it("an empty secret is no secret", () => {
    mockJwtSecret.mockReturnValue("");
    expect(lemlistMarkerKeyAvailable()).toBe(false);
    expect(() => signed()).toThrow(LemlistMarkerKeyUnavailableError);
    expect(verifyLemlistMarker(C, { pushedAt: NOW.toISOString(), accountId: ACC, email: "ann@x.com", state: "pushed", sig: "0".repeat(64) })).toBe(false);
  });
});

describe("a released marker (re-signed by the server) does not block a push but is still the connection's", () => {
  it("is valid, not 'marked', and still found by the connection", () => {
    const released = signed({ state: "released" });
    expect(verifyLemlistMarker(C, released)).toBe(true);
    expect(isMarkedForLemlistCampaign(lead(released), C)).toBe(false);
    expect(lemlistMarkersFor(lead(released), ACC)).toHaveLength(1);
  });

  it("a hand-edited 'released' (state flipped on a pushed marker) is rejected rather than honoured", () => {
    const tampered = { ...signed(), state: "released" as const };
    expect(getLemlistMarker(lead(tampered), C)).toBeUndefined();
  });
});

describe("the startup line about markers with no secret of their own", () => {
  it("is said when the integration is on and LEMLIST_MARKER_SECRET is unset or empty, and names the risk without any secret value", () => {
    for (const env of [{ LEMLIST_INTEGRATION_ENABLED: "true" }, { LEMLIST_INTEGRATION_ENABLED: "true", LEMLIST_MARKER_SECRET: "", LEMLIST_WEBHOOK_SECRET: "hook-secret-value" }]) {
      const line = lemlistMarkerSecretWarning(env);
      expect(line).toContain("LEMLIST_MARKER_SECRET is not set");
      expect(line).toContain("orphaned if the webhook or JWT secret ever rotates");
      expect(line).not.toContain("hook-secret-value");
      expect(line).not.toContain("\n");
    }
  });

  it("is not said when the integration is off, or when the dedicated secret is set", () => {
    expect(lemlistMarkerSecretWarning({})).toBeNull();
    expect(lemlistMarkerSecretWarning({ LEMLIST_INTEGRATION_ENABLED: "false" })).toBeNull();
    expect(lemlistMarkerSecretWarning({ LEMLIST_INTEGRATION_ENABLED: "TRUE" })).toBeNull();
    expect(lemlistMarkerSecretWarning({ LEMLIST_INTEGRATION_ENABLED: "true", LEMLIST_MARKER_SECRET: "x" })).toBeNull();
  });
});

describe("isPushedToLemlist: whether AgentWeb's own senders must leave a contact to Lemlist", () => {
  it("true for a signed marker on any campaign and any connection, whether or not the integration is on", () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect(isPushedToLemlist(lead(signed()))).toBe(true);
    expect(isPushedToLemlist(lead(signed({ accountId: "lemlist-u9", campaignId: "cam_zzzz9999" }), "cam_zzzz9999"))).toBe(true);
    expect(isPushedToLemlist(lead(signed({ preexisting: true })))).toBe(true);
    // one released campaign beside a live one still counts
    expect(isPushedToLemlist({ ...lead(signed({ state: "released" })), system: { [lemlistMarkerKey(C)]: signed({ state: "released" }), [lemlistMarkerKey("cam_zzzz9999")]: signed({ campaignId: "cam_zzzz9999" }) } })).toBe(true);
  });

  it("false for no marker, a released one, a forged or copied one, or another system key", () => {
    expect(isPushedToLemlist(null)).toBe(false);
    expect(isPushedToLemlist({ email: "ann@x.com" })).toBe(false);
    expect(isPushedToLemlist(lead(signed({ state: "released" })))).toBe(false);
    expect(isPushedToLemlist(lead({ ...signed(), sig: undefined }))).toBe(false);
    expect(isPushedToLemlist(lead({ ...signed(), sig: "a".repeat(64) }))).toBe(false);
    expect(isPushedToLemlist(lead({ state: "pushed" }))).toBe(false);
    expect(isPushedToLemlist(lead(signed(), "cam_zzzz9999"))).toBe(false);
    expect(isPushedToLemlist(lead(signed(), C, { email: "other@x.com" }))).toBe(false);
    expect(isPushedToLemlist({ ...lead(signed()), system: { smartlead_77: { state: "pushed" } } })).toBe(false);
  });

  it("false when the secret cannot be read: nothing can be verified, so nothing stops AgentWeb's mail", () => {
    const l = lead(signed());
    delete process.env.LEMLIST_WEBHOOK_SECRET;
    expect(isPushedToLemlist(l)).toBe(false);
  });
});
