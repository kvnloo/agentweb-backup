import { kindOfLemlistType, parseLemlistEvent } from "../lemlistEvents";

const reply = (extra: Record<string, unknown> = {}) => ({
  _id: "act_reply0001", type: "emailsReplied", campaignId: "cam_abcd1234", campaignName: "Q1", leadId: "lea_abcd1234",
  leadEmail: "Ann@Example.com", createdAt: "2026-12-01T10:00:00.000Z", subject: "Re: hello", text: "Sounds good, let's talk Tuesday.", ...extra,
});

describe("parseLemlistEvent", () => {
  it("reads a person's reply", () => {
    const r = parseLemlistEvent(reply());
    expect(r).toEqual({ ok: true, event: expect.objectContaining({ kind: "reply", eventKey: "act_reply0001", email: "ann@example.com", campaignId: "cam_abcd1234", replyClass: "human_reply", replyText: "Sounds good, let's talk Tuesday." }) });
  });

  it("does not count an out-of-office or auto-reply as a reply (shared drip classifier)", () => {
    expect(parseLemlistEvent(reply({ subject: "Out of office: back Monday", text: "I'm away" }))).toEqual({ ok: false, reason: "out_of_office" });
    expect(parseLemlistEvent(reply({ subject: "Re: hello", text: "This is an automatic reply. I am out of the office." }))).toEqual({ ok: false, reason: "out_of_office" });
    expect(parseLemlistEvent({ ...reply(), type: "outOfOffice" })).toEqual({ ok: false, reason: "out_of_office" });
  });

  it("counts a reply that carried no text (Lemlist already filtered the out-of-office ones it recognised), but not a quoted-only one", () => {
    expect(parseLemlistEvent(reply({ text: undefined })).ok).toBe(true);
    expect(parseLemlistEvent(reply({ text: "> On Mon you wrote:\n> hello" }))).toEqual({ ok: false, reason: "empty_reply" });
  });

  it("strips HTML from a reply body", () => {
    const r = parseLemlistEvent(reply({ text: undefined, html: "<p>Yes <b>please</b></p><br>call me" }));
    expect(r.ok && r.event.replyText).toBe("Yes please\ncall me");
  });

  it("ignores a third-party reply, an unknown type, and a body that does not match the URL's type", () => {
    expect(parseLemlistEvent(reply({ isThirdPartyReply: true }))).toEqual({ ok: false, reason: "third_party_reply" });
    expect(parseLemlistEvent({ ...reply(), type: "emailsOpened" })).toEqual({ ok: false, reason: "unhandled_type" });
    expect(parseLemlistEvent(reply(), { expectedType: "emailsBounced" })).toEqual({ ok: false, reason: "type_mismatch" });
  });

  it("needs an activity id and an email", () => {
    expect(parseLemlistEvent({ ...reply(), _id: undefined })).toEqual({ ok: false, reason: "no_event_id" });
    expect(parseLemlistEvent({ ...reply(), leadEmail: "not an email", email: undefined })).toEqual({ ok: false, reason: "no_email" });
    expect(parseLemlistEvent("x")).toEqual({ ok: false, reason: "not_an_object" });
  });

  it("an unsubscribe may be account wide (no campaign); a bounce may not", () => {
    const u = parseLemlistEvent({ _id: "act_unsub0001", type: "entityUnsubscribed", email: "a@x.com" }, { expectedType: "entityUnsubscribed" });
    expect(u).toEqual({ ok: true, event: expect.objectContaining({ kind: "unsubscribe", email: "a@x.com" }) });
    expect(u.ok && u.event.campaignId).toBeUndefined();
    expect(parseLemlistEvent({ _id: "act_bounce001", type: "emailsBounced", leadEmail: "a@x.com" })).toEqual({ ok: false, reason: "no_campaign" });
  });

  it("the emailsUnsubscribed subscription also covers api and manual unsubscribes", () => {
    for (const type of ["apiUnsubscribed", "manualUnsubscribed", "variableUnsubscribed"]) {
      expect(parseLemlistEvent({ _id: "act_unsub0002", type, leadEmail: "a@x.com", campaignId: "cam_abcd1234" }, { expectedType: "emailsUnsubscribed" }).ok).toBe(true);
    }
    expect(kindOfLemlistType("emailsInterested")).toBe("interested");
    expect(kindOfLemlistType("constructor")).toBeUndefined();
  });

  it("marks polled events and never takes a future date at face value as invalid", () => {
    const r = parseLemlistEvent({ _id: "act_int00001", type: "emailsNotInterested", leadEmail: "a@x.com", campaignId: "cam_abcd1234", createdAt: "garbage" }, { polled: true });
    expect(r).toEqual({ ok: true, event: expect.objectContaining({ kind: "not_interested", polled: true }) });
    expect(r.ok && r.event.occurredAt).toBeUndefined();
  });
});
