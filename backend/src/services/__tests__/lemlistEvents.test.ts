import { ignoredReplyEventKey, INBOX_MATCH_WINDOW_MS, kindOfLemlistType, looksLikeLemlistAutoReply, parseLemlistEvent, verifyReplyAgainstInbox, replyForAlert } from "../lemlistEvents";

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

/**
 * The Lemlist auto-reply / out-of-office filter. Two customer requirements pull against each other: a real reply must stop a sequence, and an
 * out-of-office or other automatic reply must not. Every row says whether the message COUNTS as a person's reply.
 * [name, subject, text, counts]. `undefined` text is a delivery with no reply text (Lemlist often omits it, and the poll's rows never have it).
 */
type Sample = [string, string, string | undefined, boolean];
const SAMPLES: Sample[] = [
  // --- real replies: they count, however they mention the words
  ["plain reply", "Re: hello", "Sounds good, let's talk Tuesday.", true],
  ["asks to stop auto-reply style emails (the word in the middle of a sentence)", "Re: Quick question", "Please stop sending auto-reply style emails to me.", true],
  ["not interested", "Re: Quick question", "Not interested, thanks.", true],
  ["asks for pricing", "Re: Intro", "Can you send more info on pricing?", true],
  ["asks how your automatic reply feature works", "Re: demo", "I'd like to see how your automatic reply feature works.", true],
  ["asks how out-of-office replies are handled", "Re: demo", "Do you handle out of office replies correctly?", true],
  ["was out of the office (past tense), now interested", "Re: intro", "Sorry for the slow reply, I was out of the office last week. Yes, let us talk.", true],
  ["will be back to you on Monday (a promise, not a notice)", "Re: proposal", "I will be back to you on Monday with the numbers.", true],
  ["will be back in touch on Monday", "Re: proposal", "Thanks, I'll be back in touch on Monday.", true],
  ["call me back on Monday", "Re: proposal", "Sounds great, call me back on Monday afternoon.", true],
  ["a holiday discount question", "Re: sale", "Do you have a holiday discount? We are interested.", true],
  ["asks not to be sent auto replies", "Re: Intro", "Thanks! Please don't send auto replies to my personal address.", true],
  ["OOO text only inside the quoted history", "Re: hello", "Yes please call me.\n> I am out of the office until Monday", true],
  ["a subject that merely contains the letters ooo", "Re: Spooo", "Cool, thanks!", true],
  ["a subject that mentions 'automatic reply' in the middle (not as the label)", "Re: Quick demo of your automatic reply tool", "Sure, Tuesday works.", true],
  ["no text and the plain 'Re:' subject", "Re: Intro", "", true],
  ["no text and our original subject", "Quick question for you", undefined, true],
  ["no text and no subject at all", "", undefined, true],
  // --- English out-of-office and automatic replies (Outlook, Gmail, others): they do not count
  ["Outlook 'Automatic reply:' subject with an absence body", "Automatic reply: Quick question", "I am out of the office until Monday, December 14 with limited access to email.", false],
  ["Outlook 'Out of Office AutoReply:' subject", "Out of Office AutoReply: Intro", "Thank you for your message. I am currently out of the office.", false],
  ["Gmail 'Out of office:' subject", "Out of office: Hello", "Hi, I'm out of office from Dec 18 until Jan 2.", false],
  ["plain 'Re:' subject, absence only in the body", "Re: hello", "Thanks for reaching out. I am currently out of the office and will return on January 5.", false],
  ["on vacation, will be back on a date", "Re: hello", "Thanks for reaching out. I'm on vacation and will be back on Dec 20.", false],
  ["will be out of the office from a date to a date", "Re: hello", "I will be out of the office from 12/18 to 1/2.", false],
  ["'This is an automatic reply'", "Re: hello", "This is an automatic reply. I am traveling.", false],
  ["annual leave until a date, limited access to email", "Re: hello", "Hello, I am on annual leave until 5 January with limited access to email.", false],
  ["maternity leave", "Re: hello", "I am on maternity leave until June and will have limited access to email.", false],
  ["traveling and returning on a date", "Re: hello", "I'll be traveling and returning on Monday, Dec 14.", false],
  ["bare OOO subject", "OOO", "", false],
  ["O.O.O. in the subject", "Re: hello - O.O.O until Friday", "", false],
  ["curly apostrophe", "Re: hello", "I\u2019m on holiday until Monday.", false],
  ["away from my desk", "Re: hello", "Thanks for your email. I'm away from my desk right now.", false],
  ["limited access to the internet", "Re: hello", "I have limited access to internet this week.", false],
  ["'Auto-Reply:' subject", "Auto-Reply: your inquiry", "", false],
  ["'Re: Automatic reply:' subject", "Re: Automatic reply: hello", "", false],
  ["body that opens with 'Automatic reply:'", "Re: hello", "Automatic reply: I am away until the 20th.", false],
  ["'Thank you for your email. This is an automated response.'", "Re: hello", "Thank you for your email. This is an automated response.", false],
  ["will respond once I am back", "Re: hello", "Thank you. I will respond to your email once I return on Monday.", false],
  ["'On vacation until Monday.'", "Re: hello", "On vacation until Monday.", false],
  ["away until a date", "Re: hello", "I am away until January 3rd.", false],
  ["out-of-office with hyphens in the subject", "Out-of-Office: Hello", "", false],
  ["'on vacation' in the subject", "On vacation until Friday", "", false],
  ["'on sabbatical' opening a subject", "On sabbatical: intro", "", false],
  ["parental leave in the body", "Re: hello", "I am on parental leave until March and will reply on my return.", false],
  ["on leave, no date", "Re: hello", "Thanks for your note. I'm currently on parental leave.", false],
  // --- other languages: subjects, and the automatic-reply labels in a body
  ["German 'AW: Automatische Antwort:'", "AW: Automatische Antwort: Anfrage", "", false],
  ["German Abwesenheitsnotiz with an absence body", "Abwesenheitsnotiz: Anfrage", "Ich bin bis zum 5. Januar nicht im Büro.", false],
  ["French 'Réponse automatique'", "Réponse automatique : Demande", "", false],
  ["French 'Absence du bureau'", "Absence du bureau", "", false],
  ["French subject that starts with 'Absence'", "Absence", "", false],
  ["Spanish 'Respuesta automática'", "Respuesta automática: Consulta", "", false],
  ["Spanish 'Fuera de la oficina'", "Fuera de la oficina", "", false],
  ["Italian 'Risposta automatica'", "Risposta automatica: Info", "", false],
  ["Italian 'Fuori sede'", "Fuori sede", "", false],
  ["Dutch 'Automatisch antwoord'", "Automatisch antwoord: Offerte", "", false],
  ["Dutch 'Afwezig'", "Afwezig: Vraag", "", false],
  ["Portuguese 'Resposta automática'", "Resposta automática: Contato", "", false],
  ["Chinese '自动回复'", "自动回复：你好", "", false],
  ["a German body that opens with the automatic-reply label", "Re: Anfrage", "Automatische Antwort: ich bin ab Montag wieder erreichbar.", false],
];

// [expected, subject, text]: R = a person's reply, which must COUNT; A = an automatic reply or notice, which must be ignored.
// Copied from the independent reviewer's samples (campaign subjects are echoed back as "Re: <our subject>"). `undefined` is a field the delivery did not carry.
type Labelled = ["R" | "A", string | undefined, string | undefined];
const REVIEW_SAMPLES: Labelled[] = [
  ["R", "Re: Quick question", "Sounds good, let's talk Thursday."],
  ["R", "Re: Quick question", "Yes please send more info"],
  ["R", "Re: Quick question", "I am out of the office next week, can we talk Friday?"],
  ["R", "Re: Quick question", "I'm out of office next week but happy to chat Friday."],
  ["R", "Re: Quick question", "I'm away from my desk right now, call me on 555-1234 and we can talk"],
  ["R", "Re: Intro", "Happy holidays! Let's reconnect in January, send me a calendar invite."],
  ["R", "Re: Intro", "Thanks. I will be on vacation in August, but we can meet before. How is Tuesday?"],
  ["R", "Re: Intro", "Please stop sending auto-reply style emails to me."],
  ["R", "Re: Intro", "Automatic follow ups are annoying, please remove me"],
  ["R", "Re: Intro", "Automation sounds interesting, tell me more"],
  ["R", "Re: Intro", "Automatically generated emails like this get ignored. Anyway, yes I'm interested."],
  ["R", "Re: Intro", "Not interested, thanks."],
  ["R", "Re: Intro", "unsubscribe me"],
  ["R", "Re: Intro", "I will be back to you on Monday with an answer."],
  ["R", "Re: Intro", "I'll be in touch on Monday."],
  ["R", "Re: Intro", "Call me back on Monday please"],
  ["R", "Re: Intro", "Hi John, yes. I was out of the office last week so sorry for the late reply."],
  ["R", "Re: Intro", "Do you handle out of office replies in your tool? That'd be a deal breaker."],
  ["R", "Re: Intro", "Our out-of-office policy is strict, can you tell me more about your product?"],
  ["R", "Re: Intro", "I'm currently on leave in the UK but yes, I'd love to see a demo when I return."],
  ["R", "Re: Intro", "Thanks for reaching out. I am interested. > On Mon, X wrote: I am out of the office"],
  ["R", "Re: Intro", "Great, thanks!\n\nOn Tue, Dec 1, 2026 at 9:00 AM Jane <jane@x.com> wrote:\n> I am out of the office until Monday 14 December."],
  ["R", "Re: Intro", "Great, thanks!\n\n-----Original Message-----\nFrom: Jane\nSubject: Automatic reply: Intro\nI am out of the office until 14 December."],
  ["R", "Re: Intro", "Sure — send me the proposal, I'm back at my desk."],
  ["R", "Re: Intro", "Who are you? Please do not contact me again."],
  ["R", "Re: Absence management software", "Yes, we are looking at absence management. Can you demo?"],
  ["R", "Re: Holiday homes", "We have holidays booked, but let's meet after the 15th."],
  ["R", "Re: Meeting", "I am traveling next week, but can do a call tomorrow at 3pm."],
  ["R", "Re: Meeting", "Back in the office on Monday, so let's speak then."],
  ["R", "Re: Intro", "I will be travelling until Friday, but let's schedule something for Monday."],
  ["R", "Re: Intro", "I am away until the 5th. Can you resend then?"],
  ["R", "Re: Intro", "Thanks for the info. I'm on holiday until the 20th, can we speak after? Yes I'm interested."],
  ["R", "Re: Intro", "Je suis intéressé, pouvons-nous planifier un appel ? Réponse automatique non, c'est bien moi."],
  ["R", "Re: Intro", "Interessiert, bitte rufen Sie mich an."],
  ["R", "Re: Intro", "Me interesa, ¿podemos hablar mañana?"],
  ["R", "Re: Intro", "Ja, graag. Kunnen we morgen bellen?"],
  ["R", "Re: Intro", "Sì, mi interessa. Possiamo parlare domani?"],
  ["R", "Re: Intro", "Wrong person, I left the company. Try bob@x.com"],
  ["R", "Re: Intro", "Please remove me from your list."],
  ["R", "Re: Intro", ""],
  ["R", "Re: Intro", undefined],
  ["R", "Intro", undefined],
  ["R", undefined, undefined],
  ["R", "Re: Question about Out of Office Assistant", "Hi, yes happy to chat"],
  ["R", "Re: Is your team OOO over the holidays?", "No, we're open. Let's chat."],
  ["R", "Re: Intro", "Automatic is not what I want, I want a human. Call me."],
  ["R", "Re: Intro", "Thanks! I'm on the road next week, call me on my mobile."],
  ["R", "Re: Leave management", "We're evaluating leave management tools right now — send pricing."],
  ["R", "Re: Sales", "This is a great email. This is an automated world and we need AI. Let's talk"],
  ["R", "Re: Intro", "Hi, I'm out until Monday. In the meantime let me loop in Sarah who can help."],
  ["R", "Re: Intro", "I'm out of the office on Friday so can we do Thursday instead?"],
  ["A", "Automatic reply: Intro", "I am out of the office until Monday."],
  ["A", "Automatic reply: Intro", undefined],
  ["A", "Auto Reply: Quick question", "Thank you for your email."],
  ["A", "Out of Office: Intro", "Thanks for your message. I am currently out of the office with limited access to email."],
  ["A", "Out of Office", "I will be out of the office from 12/14 to 12/28."],
  ["A", "Re: Intro", "Hi, I am out of the office until Monday 14 December with limited access to email. For urgent matters contact Sam."],
  ["A", "Re: Intro", "I am currently out of office and will return on 1/5/2027."],
  ["A", "Re: Intro", "Thank you for your email. I am on annual leave until 4 January and will respond when I return."],
  ["A", "Re: Intro", "I'm on vacation until January 3rd with no access to email."],
  ["A", "Re: Intro", "Thanks for your message. I am away from my desk until Wednesday."],
  ["A", "Re: Intro", "This is an automatic reply. I am traveling."],
  ["A", "Re: Intro", "This is an automated response. Please do not reply."],
  ["A", "Re: Intro", "Hello,\n\nI am out of the office and will return Monday, December 14.\n\nBest,\nJane"],
  ["A", "Re: Intro", "Thank you for contacting us. Our office is closed for the holidays and will reopen on January 4."],
  ["A", "Re: Intro", "I'm on maternity leave until May 2027."],
  ["A", "Re: Intro", "Hi there, I'm currently out of the office, returning 12/21. If urgent, call 555-0100."],
  ["A", "Re: Intro", "Your message has been received. I will be out of the office until further notice."],
  ["A", "Re: Intro", "I will respond to your email when I return on Monday."],
  ["A", "Re: Intro", "Thanks for your email. I'm away until Dec 15 and will reply on my return."],
  ["A", "Re: Intro", "Gmail vacation responder: I'm on vacation and will be back on Jan 3."],
  ["A", "Re: Intro", "Hello! I'm currently away on vacation without access to email. I'll return on Dec 28."],
  ["A", "Re: Intro", "Hi, thanks for writing. I'm no longer with the company. Your email will not be forwarded."],
  ["A", "Re: Intro", "I am no longer at Acme. Please contact info@acme.com."],
  ["A", "Re: Intro", "Thank you for your email. I'm currently attending a conference and will have limited access to email."],
  ["A", "Re: Intro", "I'm currently in meetings all day and will respond as soon as possible."],
  ["A", "Re: Intro", "This mailbox is not monitored. Please contact support@acme.com."],
  ["A", "Delivery Status Notification (Delay)", "Your message has not been delivered yet"],
  ["A", "Re: Intro", "Thank you for reaching out. We have received your message and will get back to you within 2 business days."],
  ["A", "Re: Intro", "Your request has been received. Ticket #12345 has been created."],
  ["A", "Re: Intro", "Hi, I'm out of the office until Monday."],
  ["A", "Re: Intro", "Je suis absent du bureau jusqu'au 15 décembre."],
  ["A", "Réponse automatique : Intro", "Je suis absent jusqu'au 15 décembre."],
  ["A", "Abwesenheitsnotiz: Intro", "Ich bin bis zum 14.12. nicht im Büro."],
  ["A", "Re: Intro", "Ich bin bis einschließlich 14.12. nicht im Büro und habe keinen Zugriff auf meine E-Mails."],
  ["A", "Automatische Antwort: Intro", "Vielen Dank für Ihre Nachricht."],
  ["A", "Respuesta automática: Intro", "Estaré fuera de la oficina hasta el 14 de diciembre."],
  ["A", "Re: Intro", "Estoy fuera de la oficina hasta el 14 de diciembre."],
  ["A", "Risposta automatica: Intro", "Sono fuori sede fino al 14 dicembre."],
  ["A", "Automatisch antwoord: Intro", "Ik ben tot 14 december afwezig."],
  ["A", "Re: Intro", "Ik ben momenteel niet aanwezig en keer terug op 14 december."],
  ["A", "Re: Intro", "Estou fora do escritório até 14 de dezembro."],
  ["A", "Re: Intro", "我现在不在办公室，将于12月14日返回。"],
  ["A", "Re: Intro", "Jag är tjänstledig och tillbaka den 14 december."],
  ["A", "Re: Intro", "Je suis en congé jusqu'au 14 décembre."],
  ["A", "Re: Intro", "Je serai absent du bureau du 10 au 14 décembre."],
  ["A", "Re: Intro", "Ich bin vom 10.12. bis 14.12. im Urlaub."],
  ["A", "Re: Intro", "Estoy de vacaciones hasta el 14 de diciembre."],
  ["A", "Re: Intro", "Sono in ferie fino al 14 dicembre."],
  ["A", "Re: Intro", "Ik zit tot 14 december met verlof."],
  ["A", "Zoho Mail Auto-Reply", "I'm away"],
  ["A", "Re: Intro", "<html><body><div>Hi,<br>I am out of the office until Dec 14.</div></body></html>"],
  ["A", "Re: Intro", "OOO until Dec 14"],
  ["A", "Re: Intro", "I'm OOO this week."],
  ["A", "Re: Intro", "Thanks for your email! I'm on PTO through Friday."],
  ["A", "Re: Intro", "Thank you for your email. I am out until 12/14 and will have limited access to email."],
  ["A", "Re: Intro", "I'm taking time off until Jan 4."],
  ["A", "Re: Intro", "I'm away on business until 12/20."],
  ["A", "Re: Intro", "I am currently traveling and will respond upon my return on 15 December."],
  ["A", "Re: Intro", "I am out of town until Monday."],
  ["A", "Re: Intro", "I will be unavailable from 12/10 to 12/15."],
  ["A", "Re: Intro", "Our offices will be closed from Dec 24 through Jan 2."],
  ["A", "Re: Intro", "Thanks for getting in touch. I'm on a break until the 4th."],
  ["A", "Re: Intro", "Dear sender, I am currently on sabbatical."],
  ["A", "Re: Intro", "Hello, I am on a business trip until Friday with limited email access."],
  ["A", "Re: Intro", "Hi, thank you for your message! I'm currently out and will be back Dec 14."],
  ["A", "Re: Intro", "Hello! I am out of the office on vacation."],
  ["A", "Re: Intro", "Hi — I'm not in the office right now."],
  ["A", "Re: Intro", "I'm not available until Monday and will get back to you then."],
  // ---- second set: our own campaign subjects coming back, and machine-label subjects
  ["R", "Re: Covering your clinic when staff are on leave", undefined],
  ["R", "Re: Out of office coverage for your practice", undefined],
  ["R", "Re: Locum cover for holidays?", undefined],
  ["R", "Re: Staff on holiday this summer? Let's talk", undefined],
  ["R", "Re: OOO tracking for HR", undefined],
  ["R", "Re: Staff away from the office? Try our remote nurse line", undefined],
  ["R", "Re: Absence cover for NHS trusts", undefined],
  ["R", "Re: Absence management", undefined],
  ["R", "Re: Quick question", "Yes!"],
  ["R", "Re: Quick question about your on call roster", undefined],
  ["R", "Fwd: Automatic reply tools for clinics", "interested"],
  ["A", "Re: Quick question", "OOO until Dec 14"],
  ["A", "Re: Quick question", "I am OOO"],
  ["A", "Re: Quick question", "I'm out of the office."],
  ["A", "Re: Quick question", "I am out of the office until 12/14."],
  ["A", "Re: Quick question", "Hello, I am on a business trip until Friday with limited email access."],
  ["A", "Re: Quick question", "Thanks for your email. I have limited email access until Friday."],
  ["A", "Accepted: Meeting", "Jane has accepted this invitation."],
  ["A", "Undeliverable: Quick question", "Delivery has failed to these recipients"],
  ["A", "Automatic reply: Quick question", undefined],
  ["A", "AUTOMATIC REPLY: Quick question", undefined],
  ["A", "Auto-Reply: Quick question", undefined],
  ["A", "[Auto-Reply] Quick question", undefined],
  ["A", "Autoreply: Quick question", undefined],
  ["A", "Out of Office AutoReply: Quick question", undefined],
  ["A", "Re: Automatic reply: Quick question", undefined],
  ["A", "Automatische Antwort: Quick question", undefined],
  ["A", "Abwesenheitsnotiz: Quick question", undefined],
  ["A", "Réponse automatique : Quick question", undefined],
  ["A", "Réponse automatique: Quick question", undefined],
  ["A", "Respuesta automática: Quick question", undefined],
  ["A", "Risposta automatica: Quick question", undefined],
  ["A", "Automatisch antwoord: Quick question", undefined],
  ["A", "Resposta automática: Quick question", undefined],
  ["A", "Autosvar: Quick question", undefined],
  ["A", "Automatisk svar: Quick question", undefined],
  ["A", "Автоответ: Quick question", undefined],
  ["A", "Odpowiedź automatyczna: Quick question", undefined],
  ["A", "自动回复: Quick question", undefined],
  ["A", "Fuori sede: Quick question", undefined],
  ["A", "Ausente: Quick question", undefined],
  ["A", "Abwesend: Quick question", undefined],
  ["A", "Automatic Reply : Quick question", undefined],
  ["A", "Automatic reply : Quick question", undefined],
  ["A", "Auto Response: Quick question", undefined],
  ["A", "Vacation auto-reply: Quick question", undefined],
  ["A", "Out-of-Office: Quick question", undefined],
  ["A", "Re: Quick question", "Thanks, I'm out of the office until Monday."],
  ["A", "Re: Quick question", "I will be out of the office from Dec 10 until Dec 21."],
];

/**
 * Messages the filter COUNTS although some of them may be automatic. They are decided by the rule "when in doubt, count" (a lead paused by mistake can be
 * resumed in Lemlist, a lost reply cannot be recovered), so each stays a reply, and is listed here so that nobody is surprised by it.
 */
const AMBIGUOUS_COUNTED: Array<[string, string | undefined, string | undefined]> = [
  ["a subject that only mentions the absence somewhere after its start", "Re: intro (on sabbatical)", undefined],
  ["an absence with NO return date that asks us to get in touch (a hand-off to us)", "Re: hello", "I'm out of the office. Let me know if it is urgent."],
  ["an absence notice that also says it can still help", "Re: hello", "I am out of the office until Monday, but I can answer urgent emails."],
  ["an absence notice with a question", "Re: hello", "I am away from my desk until 3pm. Is it urgent?"],
  ["a notice longer than 600 characters (a long disclaimer under the absence line)", "Re: hello", `I am out of the office until Monday. ${"This message and any attachment are confidential and intended only for the addressee. ".repeat(8)}`],
  ["a subject with the absence word after a campaign phrase", "Re: Quick question (OOO)", undefined],
  ["an auto-acknowledgement that thanks us and asks something", "Re: hello", "We have received your message. What is your order number?"],
  ["someone saying they are no longer with the company and asking us to stop", "Re: hello", "I am no longer with the company, please remove me from this list."],
];

describe("the Lemlist auto-reply and out-of-office filter", () => {
  it("has a broad table (real replies and notices, English and other languages)", () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(30);
    expect(SAMPLES.filter(s => s[3]).length).toBeGreaterThanOrEqual(10);
    expect(SAMPLES.filter(s => !s[3]).length).toBeGreaterThanOrEqual(20);
  });

  it.each(SAMPLES)("%s", (_name, subject, text, counts) => {
    expect(looksLikeLemlistAutoReply(subject, text)).toBe(!counts);
    const parsed = parseLemlistEvent(reply({ subject, text }));
    if (counts) {
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.event.kind).toBe("reply");
    } else {
      expect(parsed).toEqual({ ok: false, reason: "out_of_office" });
    }
  });

  it("a reply with the words in the subject of a DIFFERENT event kind is not touched (only replies are filtered)", () => {
    const r = parseLemlistEvent({ _id: "act_bounce001", type: "emailsBounced", leadEmail: "a@x.com", campaignId: "cam_abcd1234", subject: "Out of office" });
    expect(r.ok).toBe(true);
  });

  it("the poll's activity rows (no subject, no text) count as replies", () => {
    expect(parseLemlistEvent({ _id: "act_poll0001", type: "emailsReplied", leadEmail: "a@x.com", campaignId: "cam_abcd1234" }, { polled: true }).ok).toBe(true);
  });

  it("HTML bodies are read as text, quoted history is not read, and only the first 600 characters count", () => {
    expect(parseLemlistEvent(reply({ subject: "Re: hello", text: undefined, html: "<div>Automatic reply: <b>back Monday</b></div>" }))).toEqual({ ok: false, reason: "out_of_office" });
    expect(looksLikeLemlistAutoReply("Re: x", "Yes, interested.\n\nOn Mon, Dec 1, Ann wrote:\n> I am out of the office until Monday")).toBe(false);
    expect(looksLikeLemlistAutoReply("Re: x", `${"Yes, please send details about pricing. ".repeat(20)} I am out of the office until Monday.`)).toBe(false);
  });

  it("a message with only quoted history is not a reply, and a mail-daemon address is a bounce", () => {
    expect(parseLemlistEvent(reply({ text: "> On Mon you wrote:\n> hello" }))).toEqual({ ok: false, reason: "empty_reply" });
    expect(parseLemlistEvent(reply({ leadEmail: "mailer-daemon@x.com", text: "hello there" }))).toEqual({ ok: false, reason: "bounce" });
  });
});

describe("remembering the replies that were dropped (the poll reads the same activity back without subject or text)", () => {
  it("names the activity id of a reply dropped for what it says or who sent it, and of nothing else", () => {
    const row = { _id: "act_ign00001", type: "emailsReplied", leadEmail: "a@x.com", campaignId: "cam_abcd1234" };
    for (const reason of ["out_of_office", "empty_reply", "bounce", "third_party_reply", "no_campaign"]) expect(ignoredReplyEventKey(row, reason)).toBe("act_ign00001");
    for (const reason of ["no_email", "type_mismatch", "unhandled_type", "no_event_id", "not_an_object", "invalid_email"]) expect(ignoredReplyEventKey(row, reason)).toBeUndefined();
    expect(ignoredReplyEventKey({ ...row, type: "emailsBounced" }, "out_of_office")).toBeUndefined();
    expect(ignoredReplyEventKey({ ...row, type: "outOfOffice" }, "out_of_office")).toBeUndefined();
    expect(ignoredReplyEventKey({ ...row, _id: undefined }, "out_of_office")).toBeUndefined();
    expect(ignoredReplyEventKey({ ...row, _id: "x".repeat(81) }, "out_of_office")).toBeUndefined();
    expect(ignoredReplyEventKey("junk", "out_of_office")).toBeUndefined();
  });

  it("agrees with the parser: every reply it drops for those reasons yields a key", () => {
    for (const [extra, reason] of [[{ subject: "Automatic reply: x" }, "out_of_office"], [{ text: "> quoted only" }, "empty_reply"], [{ isThirdPartyReply: true }, "third_party_reply"], [{ campaignId: undefined }, "no_campaign"]] as const) {
      const body = { ...reply(), ...extra };
      const parsed = parseLemlistEvent(body);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) { expect(parsed.reason).toBe(reason); expect(ignoredReplyEventKey(body, parsed.reason)).toBe("act_reply0001"); }
    }
  });

  it("reads the contact id of an event (ctc_...) and ignores one that is not an id", () => {
    const ok = parseLemlistEvent(reply({ contactId: "ctc_abcd1234" }));
    expect(ok.ok && ok.event.contactId).toBe("ctc_abcd1234");
    const bad = parseLemlistEvent(reply({ contactId: "../etc" }));
    expect(bad.ok && bad.event.contactId).toBeUndefined();
  });
});

describe("verifyReplyAgainstInbox (a polled reply read back from the contact's thread)", () => {
  const AT = Date.parse("2026-12-10T10:00:00.000Z");
  const msg = (over: Record<string, unknown> = {}) => ({ type: "emailsReplied", subject: "Re: Quick question", body: "<p>Yes, call me.</p>", at: AT, ...over });

  it("a person's reply is real; an automatic one is an auto_reply (subject, or the text in `body`, which here is the HTML of Lemlist's `message`)", () => {
    expect(verifyReplyAgainstInbox([msg()], AT)).toEqual({ verdict: "real", raw: "<p>Yes, call me.</p>" });
    expect(verifyReplyAgainstInbox([msg({ subject: "Automatic reply: Quick question" })], AT)).toEqual({ verdict: "auto_reply" });
    expect(verifyReplyAgainstInbox([msg({ body: "<div>I am out of the office until Monday.</div>" })], AT)).toEqual({ verdict: "auto_reply" });
    expect(verifyReplyAgainstInbox([msg({ body: "Thanks. I am currently out of the office and will return on January 5." })], AT)).toEqual({ verdict: "auto_reply" });
  });

  it("takes the reply-type message closest to the activity, ignoring sent messages and replies too far away", () => {
    const messages = [
      msg({ type: "emailsSent", subject: "Automatic reply: sent by us", at: AT }),
      msg({ subject: "Automatic reply: older", at: AT - 20 * 60_000 }),
      msg({ subject: "Re: Quick question", body: "Yes please.", at: AT + 60_000 }),
      msg({ subject: "Automatic reply: newer", at: AT + 25 * 60_000 }),
    ];
    expect(verifyReplyAgainstInbox(messages, AT)).toEqual({ verdict: "real" });
    expect(verifyReplyAgainstInbox([msg({ subject: "Automatic reply: far", at: AT + INBOX_MATCH_WINDOW_MS + 1 })], AT)).toEqual({ verdict: "unusable" });
    expect(verifyReplyAgainstInbox([msg({ subject: "Automatic reply: edge", at: AT + INBOX_MATCH_WINDOW_MS })], AT)).toEqual({ verdict: "auto_reply" });
  });

  it("is unusable (the caller counts the reply) with no messages, no reply message, no dated message, or no activity time", () => {
    expect(verifyReplyAgainstInbox([], AT)).toEqual({ verdict: "unusable" });
    expect(verifyReplyAgainstInbox([msg({ type: "emailsSent" })], AT)).toEqual({ verdict: "unusable" });
    expect(verifyReplyAgainstInbox([msg({ at: undefined })], AT)).toEqual({ verdict: "unusable" });
    expect(verifyReplyAgainstInbox([msg()], undefined)).toEqual({ verdict: "unusable" });
    expect(verifyReplyAgainstInbox([msg()], Number.NaN)).toEqual({ verdict: "unusable" });
  });

  it("a message with no subject and no text is a real reply (nothing says otherwise)", () => {
    expect(verifyReplyAgainstInbox([msg({ subject: undefined, body: undefined })], AT)).toEqual({ verdict: "real" });
  });

  it("matches any reply-type name Lemlist might use (emailsReplied, reply, linkedinReplied)", () => {
    for (const type of ["emailsReplied", "reply", "linkedinReplied", "Replied"]) expect(verifyReplyAgainstInbox([msg({ type, subject: "Automatic reply: x" })], AT)).toEqual({ verdict: "auto_reply" });
  });
});

describe("the filter against the independent reviewer's samples", () => {
  const label = (i: number, [e, sub, txt]: Labelled) => `${String(i).padStart(3, "0")} ${e}: ${(sub ?? "(no subject)").slice(0, 40)} | ${(txt ?? "(no text)").slice(0, 60).replace(/\n/g, " ")}`;
  const rows = REVIEW_SAMPLES.map((r, i) => [label(i, r), ...r] as [string, "R" | "A", string | undefined, string | undefined]);

  it("is the whole table: well over a hundred labelled strings of both kinds", () => {
    expect(REVIEW_SAMPLES.length).toBeGreaterThanOrEqual(160);
    expect(REVIEW_SAMPLES.filter(r => r[0] === "R").length).toBeGreaterThanOrEqual(60);
    expect(REVIEW_SAMPLES.filter(r => r[0] === "A").length).toBeGreaterThanOrEqual(100);
  });

  it.each(rows)("%s", (_name, expected, subject, text) => {
    expect(looksLikeLemlistAutoReply(subject, text)).toBe(expected === "A");
    const parsed = parseLemlistEvent(reply({ subject, text }));
    // ENG-3401 AR, owner decision D7: a calendar accept or decline is a reply, although the wording filter (unchanged) calls it a machine label.
    if (expected === "R" || /^(?:accepted|declined|tentative)\s*:/i.test(subject ?? "")) expect(parsed.ok).toBe(true);
    else expect(parsed).toEqual({ ok: false, reason: "out_of_office" });
  });

  it.each(AMBIGUOUS_COUNTED)("documented as ambiguous, and counted: %s", (_name, subject, text) => {
    expect(looksLikeLemlistAutoReply(subject, text)).toBe(false);
    expect(parseLemlistEvent(reply({ subject, text })).ok).toBe(true);
  });
});

describe("the filter's rules, one at a time", () => {
  const auto = (subject: string | undefined, text?: string) => looksLikeLemlistAutoReply(subject, text);

  it("a strong machine label in the subject: with no prefix it ignores the message whatever its text says; behind a reply or forward prefix, when the text is empty or a notice", () => {
    expect(auto("Automatic reply: Quick question", "Yes, I'd love to talk, can we meet Friday?")).toBe(true);
    for (const prefix of ["Re: ", "RE: ", "Fw: ", "Fwd: ", "AW: ", "WG: ", "SV: ", "VS: ", "RV: ", "ENC: ", "TR: ", "Res: ", "Re: Re: ", "Re: Fwd: "]) {
      expect(auto(`${prefix}Automatic reply: Quick question`, "Yes, I'd love to talk, can we meet Friday?")).toBe(false);
      expect(auto(`${prefix}Automatic reply: Quick question`, "I am out of the office until Monday.")).toBe(true);
      expect(auto(`${prefix}Automatic reply: Quick question`)).toBe(true);
    }
    for (const subject of ["Automatic Reply - Intro", "Automatic Reply – Intro", "Automatic Reply : Intro", "Auto: Intro", "Autosvar: Intro", "Automatisk svar: Intro", "Автоответ: Intro", "Автоматический ответ: Intro", "Odpowiedź automatyczna: Intro", "Vacation auto-reply: Intro", "Out of Office AutoReply: Intro", "[Auto-Reply] Intro", "Zoho Mail Auto-Reply", "Undeliverable: Intro", "Delivery Status Notification (Delay)"]) {
      expect(auto(subject)).toBe(true);
    }
  });

  it("a label that merely starts a sentence is a campaign subject coming back, not a label", () => {
    for (const subject of ["Fwd: Automatic reply tools for clinics", "Re: Automatic reply workflows for HR", "Re: Auto-reply software demo", "Re: Autoresponder ideas", "Re: Accepted payment methods", "Re: Declined invoices"]) expect(auto(subject, "interested")).toBe(false);
  });

  it("a weak absence phrase in a subject must OPEN it and be followed by a separator, the end, or an absence continuation", () => {
    for (const subject of ["Out of Office: Intro", "Out of Office", "OOO", "OOO - back Monday", "On vacation until Friday", "Abwesend: Anfrage", "Ausente: consulta", "Afwezig: vraag", "Fuori sede", "Absence", "Absence du bureau"]) expect(auto(subject)).toBe(true);
    for (const subject of [
      "Re: Covering your clinic when staff are on leave", "Re: Staff on holiday this summer? Let's talk", "Re: Out of office coverage for your practice", "Re: OOO tracking for HR",
      "Re: Absence management", "Re: Absence cover for NHS trusts", "Re: Locum cover for holidays?", "Re: Staff away from the office? Try our remote nurse line", "Re: Is your team OOO over the holidays?",
    ]) expect(auto(subject)).toBe(false);
  });

  it("in the middle of a subject only 'OOO / out of office / on leave / away until <date>' counts", () => {
    expect(auto("Re: hello - OOO until Friday")).toBe(true);
    expect(auto("Re: hello (out of office until 14 December)")).toBe(true);
    expect(auto("Re: hello - OOO")).toBe(false);
  });

  it("a weak subject phrase is only ignored when the body is empty or a notice: a person answering under an 'Out of Office:' subject counts", () => {
    expect(auto("Out of Office: Quick question", "Sorry, I'm out. Can we talk Friday?")).toBe(false);
    expect(auto("Out of Office: Quick question", "I am out of the office until Monday.")).toBe(true);
    expect(auto("Out of Office: Quick question", undefined)).toBe(true);
  });

  it("a body is a notice only when short, with no question and nothing addressed to us (600 characters, the question marks, each request phrase)", () => {
    const notice = "I am out of the office until Monday with limited access to email.";
    expect(auto("Re: x", notice)).toBe(true);
    expect(auto("Re: x", `${notice} ${"x".repeat(520)}`.slice(0, 600))).toBe(true);
    expect(auto("Re: x", `${notice} ${"x".repeat(540)}`)).toBe(false); // over 600 characters: not a notice
    expect(auto("Re: x", `${notice} Is it urgent?`)).toBe(false);
    expect(auto("Re: x", `${notice} Is it urgent？`)).toBe(false); // a full-width question mark
    // talking back to us: always an answer, whatever the notice says about when the writer returns
    for (const request of ["Can we talk Friday", "Could you call", "Let's talk", "Send me the deck", "Email me then", "How about Thursday", "Happy to chat", "I'd love a demo", "Yes", "I am interested", "Sounds good", "Please remove me", "Unsubscribe", "But I can do Thursday", "Looking forward to it", "Please send details", "Send over pricing", "Let me loop in Sarah"]) {
      expect(auto("Re: x", `${notice} ${request}.`)).toBe(false);
    }
    // hand-offs: what a notice says too. They talk back to us only when the message gives no return date or duration (here it does: "until Monday")
    for (const handOff of ["Let me know", "Call me on 555-1234", "Text me", "Please call", "Please do get in touch", "I'll be happy to help when I return", "Feel free to contact my colleague"]) {
      expect([handOff, auto("Re: x", `${notice} ${handOff}.`)]).toEqual([handOff, true]);
    }
    // with no return date a hand-off TO US is an answer ("call me", "let me know"); one to someone else, or to "when I return", is still a notice
    for (const handOff of ["Let me know", "Call me on 555-1234", "Text me", "Please do get in touch", "Feel free to contact my colleague"]) {
      expect([handOff, auto("Re: x", `I am out of the office. ${handOff}.`)]).toEqual([handOff, false]);
    }
    for (const handOff of ["Please call 0161 555 0100", "Please contact reception", "In an emergency please call 999", "I'll be happy to help when I return"]) {
      expect([handOff, auto("Re: x", `I am out of the office. ${handOff}.`)]).toEqual([handOff, true]);
    }
    expect(auto("Re: x", `${notice} For urgent matters call 555-0100 or contact Sam.`)).toBe(true);
  });

  it("absence phrases without a first-person frame are notices too, when they say so on their own", () => {
    for (const text of ["Taking time off until Jan 4.", "Hi! On a break until the 4th.", "On a business trip until Friday.", "I'm out until Monday. For urgent matters call 555-0100.", "No access to email until the 5th."]) expect(auto("Re: x", text)).toBe(true);
    for (const text of ["Taking time off is something we are discussing. Can you send pricing?", "Is the break room included?"]) expect(auto("Re: x", text)).toBe(false);
  });

  it("an absence mentioned in the past, or a promise to answer, is not a notice", () => {
    expect(auto("Re: x", "I was out of the office last week so sorry for the late reply.")).toBe(false);
    expect(auto("Re: x", "I have been away from my desk all week, apologies.")).toBe(false);
    expect(auto("Re: x", "I will be back to you on Monday with an answer.")).toBe(false);
    expect(auto("Re: x", "I'll be back in touch on Monday.")).toBe(false);
  });

  it("an opening label in the body is strong (no notice rule), but the same words later in a sentence are not", () => {
    expect(auto("Re: x", "This is an automatic reply. Can we talk Friday?")).toBe(true);
    expect(auto("Re: x", "Automatic reply: I'd love to talk.")).toBe(true);
    expect(auto("Re: x", "Réponse automatique : je suis absent.")).toBe(true);
    expect(auto("Re: x", "Please stop sending auto-reply style emails to me.")).toBe(false);
    expect(auto("Re: x", "Automatic reply tools sound interesting, tell me more")).toBe(false);
    expect(auto("Re: x", "Réponse automatique non, c'est bien moi, je suis intéressé.")).toBe(false);
  });

  it("the other languages' notices are ignored without any label, and their questions count", () => {
    for (const text of ["Je suis absent du bureau jusqu'au 15 décembre.", "Estoy fuera de la oficina hasta el 14 de diciembre.", "Ich bin nicht im Büro und habe keinen Zugriff auf meine E-Mails.", "Sono fuori sede fino al 14 dicembre.", "Ik ben momenteel niet aanwezig en keer terug op 14 december.", "Estou fora do escritório até 14 de dezembro.", "Jag är tjänstledig och tillbaka den 14 december.", "我现在不在办公室，将于12月14日返回。"]) expect(auto("Re: x", text)).toBe(true);
    for (const text of ["Je suis absent du bureau jusqu'au 15 décembre, pouvons-nous parler ensuite ?", "Ich bin nicht im Büro. Können wir am Montag telefonieren?", "Estoy fuera de la oficina, ¿podemos hablar el lunes?"]) expect(auto("Re: x", text)).toBe(false);
  });

  it("the normalisation: curly apostrophes, non-breaking spaces, zero-width characters and full-width forms do not hide a label", () => {
    expect(auto("Re: x", "I\u2019m out of the office until Monday.")).toBe(true);
    expect(auto("Automatic\u00a0reply: x")).toBe(true);
    expect(auto("Automatic re\u200bply: x")).toBe(true);
    expect(auto("Automatic reply\uff1a x")).toBe(true);
  });

  it("is linear: a hostile 600-character body and a hostile subject are decided at once", () => {
    const t0 = Date.now();
    for (let i = 0; i < 50; i++) {
      auto("Re: " + "out of ".repeat(200), "I am " + "out ".repeat(150));
      auto("[" + "(".repeat(300), "on holiday ".repeat(60));
    }
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe("an address that cannot be a path segment is ignored, never turned into a permanent failure (F7)", () => {
  const kinds: Array<[string, Record<string, unknown>]> = [
    ["emailsReplied", { subject: "Re: hi", text: "yes" }],
    ["emailsBounced", {}],
    ["emailsUnsubscribed", {}],
    ["emailsInterested", {}],
    ["emailsNotInterested", {}],
  ];

  it.each(["a/b@x.com", "ann@x.com/../../teams", "ann@x.com?campaignId=cam_other", "ann@x.com#frag", "a?b@x.com", "ann@x.co#m", "an\\n@x.com", "ann@x/y.com"])("%s: ignored as invalid_email for every kind of event, without throwing", address => {
    for (const [type, extra] of kinds) {
      let parsed: ReturnType<typeof parseLemlistEvent> | undefined;
      expect(() => { parsed = parseLemlistEvent({ _id: "act_inv00001", type, leadEmail: address, campaignId: "cam_abcd1234", ...extra }); }).not.toThrow();
      expect(parsed).toEqual({ ok: false, reason: "invalid_email" });
    }
  });

  it("a poll row is treated the same way", () => {
    expect(parseLemlistEvent({ _id: "act_inv00002", type: "emailsReplied", leadEmail: "a/b@x.com", campaignId: "cam_abcd1234" }, { polled: true })).toEqual({ ok: false, reason: "invalid_email" });
  });

  it("the documented fallback is leadEmail, then email: a bad leadEmail falls through to a good email, and a good leadEmail wins", () => {
    const viaEmail = parseLemlistEvent(reply({ leadEmail: "a/b@x.com", email: "Ann@X.com" }));
    expect(viaEmail.ok && viaEmail.event.email).toBe("ann@x.com");
    const first = parseLemlistEvent(reply({ leadEmail: "first@x.com", email: "second@x.com" }));
    expect(first.ok && first.event.email).toBe("first@x.com");
  });

  it("a delivery with no address at all is still no_email, and plain addresses (dots, plus, hyphens, unicode) are accepted", () => {
    expect(parseLemlistEvent(reply({ leadEmail: undefined, email: undefined }))).toEqual({ ok: false, reason: "no_email" });
    expect(parseLemlistEvent(reply({ leadEmail: "no at sign here" }))).toEqual({ ok: false, reason: "no_email" });
    for (const address of ["first.last+tag@sub.example-co.com", "jose@ex\u00e4mple.de", "a@b.io"]) expect(parseLemlistEvent(reply({ leadEmail: address })).ok).toBe(true);
  });

  it("an invalid address is not remembered as an ignored reply (the poll rejects the same row for the same reason)", () => {
    expect(ignoredReplyEventKey({ _id: "act_inv00003", type: "emailsReplied" }, "invalid_email")).toBeUndefined();
  });
});

describe("a hostile body cannot stall the event loop (F8)", () => {
  const timed = (text: string) => { const t0 = Date.now(); const r = parseLemlistEvent(reply({ text })); return { ms: Date.now() - t0, r }; };

  it("a 250 KB body of '<' parses in well under 100 ms (a tag pattern that rescanned 2000 characters for every '<' took seconds)", () => {
    expect(timed("<".repeat(250 * 1024)).ms).toBeLessThan(100);
  });

  it("so do the other shapes that defeat a backtracking tag pattern: '<a' repeated, one '<' then a long run, an unclosed tag in every line, and a long run of spaces and newlines", () => {
    for (const hostile of ["<a".repeat(125 * 1024), `<${"a".repeat(250 * 1024)}`, "<p\n".repeat(80 * 1024), "<b ".repeat(80 * 1024), `${" ".repeat(120 * 1024)}\n`.repeat(2), "&nbsp;".repeat(40 * 1024)]) {
      expect(timed(hostile).ms).toBeLessThan(100);
    }
  });

  it("real HTML still reads as text: nested tags, attributes, a '>' inside text, and a stray '<'", () => {
    const parsed = parseLemlistEvent(reply({ text: undefined, html: '<div class="x"><p>Yes <b>please</b> call me</p><br>3 > 2 and a < b</div>' }));
    expect(parsed.ok && parsed.event.replyText).toBe("Yes please call me\n3 > 2 and a < b");
  });
});

describe("reading a reply body (C5a): character references, style and script blocks, and a size limit", () => {
  const read = (html: string) => {
    const parsed = parseLemlistEvent({ _id: "act_abcdef123456", type: "emailsReplied", campaignId: "cam_abc123def456", leadEmail: "jane@acme.com", subject: "Re: x", html });
    return parsed.ok ? ({ ok: true, text: parsed.event.replyText } as const) : ({ ok: false, reason: parsed.reason } as const);
  };
  const OUTLOOK_CSS = '<style><!-- /* Font Definitions */ @font-face {font-family:"Cambria Math"; panose-1:2 4 5 3 5 4 6 3 2 4;} @font-face {font-family:Calibri; panose-1:2 15 5 2 2 2 4 3 2 4;} /* Style Definitions */ p.MsoNormal, li.MsoNormal, div.MsoNormal {margin:0cm; font-size:11.0pt; font-family:"Calibri",sans-serif;} a:link, span.MsoHyperlink {mso-style-priority:99; color:#0563C1; text-decoration:underline;} span.EmailStyle17 {mso-style-type:personal-compose; font-family:"Calibri",sans-serif; color:windowtext;} .MsoChpDefault {mso-style-type:export-only; font-family:"Calibri",sans-serif;} @page WordSection1 {size:612.0pt 792.0pt; margin:72.0pt 72.0pt 72.0pt 72.0pt;} div.WordSection1 {page:WordSection1;} --></style>';

  it("decodes the apostrophes and quotes a mail client writes as references, so an out-of-office written with them is still one", () => {
    for (const apostrophe of ["&#39;", "&#x27;", "&#X27;", "&apos;", "&rsquo;", "&lsquo;", "&#8217;", "&#x2019;"]) {
      expect([apostrophe, read(`<p>I${apostrophe}m out of the office until Monday 14 December.</p>`)]).toEqual([apostrophe, { ok: false, reason: "out_of_office" }]);
    }
    expect(read("<p>I&nbsp;am&nbsp;out&nbsp;of&nbsp;the&nbsp;office&nbsp;until&nbsp;Monday.</p>")).toEqual({ ok: false, reason: "out_of_office" });
    expect(read("<p>&quot;Thanks&quot; &mdash; I&#8217;m interested</p>")).toEqual({ ok: true, text: '"Thanks" - I\u2019m interested' }); // the typographic apostrophe is kept as text (the filter reads it as an apostrophe)
  });

  it("decodes once and only real characters: &amp;lt; stays &lt;, an escaped tag stays text, an unknown or out-of-range reference is left alone", () => {
    expect(read("<p>a &amp;lt; b &lt;b&gt;bold&lt;/b&gt; &foo; &#0; &#1114112; &#xD800; &#99999999; c</p>")).toEqual({ ok: true, text: "a &lt; b <b>bold</b> &foo; &#0; &#1114112; &#xD800; &#99999999; c" });
  });

  it("drops the content of <style> and <script> blocks, so an Outlook reply's CSS neither fills the window nor hides the notice", () => {
    expect(read(`<html><head>${OUTLOOK_CSS}</head><body><div class=WordSection1><p class=MsoNormal>I am out of the office until Monday 14 December with limited access to email.</p></div></body></html>`)).toEqual({ ok: false, reason: "out_of_office" });
    expect(read(`<html><head>${OUTLOOK_CSS}</head><body><div class=WordSection1><p class=MsoNormal>Yes, interested. Call me Tuesday.</p></div></body></html>`)).toEqual({ ok: true, text: "Yes, interested. Call me Tuesday." });
    expect(read("<script>var x=1</script><p>I'm out of the office until Monday.</p>")).toEqual({ ok: false, reason: "out_of_office" });
    expect(read(`<html><head><style>${"p.MsoNormal {margin:0cm; font-size:11.0pt; font-family:Calibri,sans-serif;} ".repeat(20)}</style></head><body><p>I am out of the office until Monday 14 December with limited access to email.</p></body></html>`)).toEqual({ ok: false, reason: "out_of_office" });
    expect(read("<STYLE type='text/css'>p{x:y}</STYLE ><p>kept</p><Script>alert(1)</Script>")).toEqual({ ok: true, text: "kept" });
    expect(read("<p>one</p><style>a{}</style><p>two</p><style>b{}</style><p>three</p>")).toEqual({ ok: true, text: "one\ntwo\nthree" });
  });

  it("an unclosed style or script block is not allowed to swallow the message", () => {
    expect(read("<p>before</p><style>a{color:red}<p>after the unclosed block</p>")).toEqual({ ok: true, text: "before\na{color:red}after the unclosed block" });
  });

  it("only the first 200 KB is read, and a body of hostile style and script openings is still read in linear time", () => {
    const t0 = Date.now();
    expect(read(`<p>I am out of the office until Monday.</p>${" ".repeat(250_000)}`)).toEqual({ ok: false, reason: "out_of_office" });
    expect(read(`${" ".repeat(250_000)}I am out of the office until Monday.`)).toEqual({ ok: true, text: undefined }); // past 200 KB: not read at all
    expect(read("<style>".repeat(40_000))).toMatchObject({ ok: true });
    expect(read("<script".repeat(40_000))).toMatchObject({ ok: true });
    expect(read("<style></style>".repeat(10_000) + "<p>I am out of the office until Monday.</p>")).toEqual({ ok: false, reason: "out_of_office" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("the subject and campaign name are one line (C5c)", () => {
  const parse = (extra: Record<string, unknown>) => parseLemlistEvent({ _id: "act_abcdef123456", type: "emailsReplied", campaignId: "cam_abc123def456", leadEmail: "jane@acme.com", text: "Yes please", ...extra });

  it("collapses every kind of line break and run of space to one space, so a subject cannot add lines to the owner's plain-text alert", () => {
    const parsed = parse({ subject: "Re: hello\n\nINJECTED LINE\r\nsecond\u2028third\u2029fourth\u0085fifth\t\tsixth   seventh", campaignName: "Q1\nfake: line\r\n  more" });
    expect(parsed).toMatchObject({ ok: true, event: { subject: "Re: hello INJECTED LINE second third fourth fifth sixth seventh", campaignName: "Q1 fake: line more" } });
    if (parsed.ok) for (const field of [parsed.event.subject, parsed.event.campaignName]) expect(field).not.toMatch(/[\n\r\u0085\u2028\u2029\t]/);
  });

  it("leaves the reply text's own line breaks alone, and a plain subject unchanged", () => {
    expect(parse({ subject: "Re: Quick question", text: "line one\nline two" })).toMatchObject({ ok: true, event: { subject: "Re: Quick question", replyText: "line one\nline two" } });
  });

  it("a subject of nothing but breaks is no subject, and the cut at 300 characters is made after the collapse", () => {
    expect(parse({ subject: "\n\n  \r\n" })).toMatchObject({ ok: true, event: expect.not.objectContaining({ subject: expect.anything() }) });
    const out = parse({ subject: `${"a ".repeat(100)}\n\n\n\n${"b".repeat(400)}` });
    expect(out.ok && out.event.subject?.length).toBeLessThanOrEqual(300);
    expect(out.ok && out.event.subject).not.toContain("\n");
  });
});

describe("a quote header wrapped over two lines does not turn an out-of-office into a reply", () => {
  const ours = "Hi Manan, could you tell me whether this works for you? Can we talk on Monday?";
  const header = "On Thu, Dec 10, 2026 at 7:24 PM Manon Longname <manon.longname@example-company.com>\nwrote:";

  it.each([
    ["header on two lines, no quote markers", `I am out of the office until Monday.\n\n${header}\n${ours}`],
    ["header on three lines, with CRLF", `I am out of the office until Monday.\r\n\r\nOn Thu, Dec 10, 2026 at 7:24 PM Manon\r\n<manon@example.com>\r\nwrote:\r\n${ours}`],
  ])("%s", (_n, body) => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(true);
  });

  it("a real answer above the same wrapped header is still a reply", () => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", `Yes, Monday works. Send me a time.\n\n${header}\n${ours}`)).toBe(false);
  });

  it("a person's own sentence that starts with On and mentions wrote: is not cut", () => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", "On Monday I am out of office until noon, but yes please.\nCall me after, as Bob\nwrote:")).toBe(false);
  });
});

describe("a machine label behind 'Re:' is not enough on its own: the subject may be ours coming back", () => {
  const auto = looksLikeLemlistAutoReply;

  it.each([
    ["Re: A question about your auto-reply", "Yes, interested. Can we talk Tuesday?"],
    ["Re: A question about your auto-reply", "Tuesday works."],
    ["Re: A question about your auto-reply", undefined],
    ["Re: Auto: your fleet insurance renewal", "Please stop emailing me"],
    ["Re: Auto: your fleet insurance renewal", "Tuesday works."],
    ["Re: Auto: your fleet insurance renewal", undefined],
    ["Re: Declined: your renewal quote", "Tuesday works."],
    ["Re: Delivery failure: how clinics cut it", "Tuesday works."],
    ["Re: Undeliverable - the parcels you never see", "Tuesday works."],
    ["Re: Accepted - what happens next", "Tuesday works."],
    ["Re: Accepted", undefined],
    ["Re: Automatic reply: Quick question", "Yes, I'd love to talk, can we meet Friday?"],
    ["AW: Intro - Automatic reply", "Who gave you this address? Do not email me."],
  ])("counted: %s | %s", (subject, text) => {
    expect(auto(subject, text)).toBe(false);
    expect(parseLemlistEvent(reply({ subject, text })).ok).toBe(true);
  });

  it.each([
    ["Re: Out of Office: Intro", "I am out of the office until Monday."],
    ["Re: Out of Office AutoReply: Intro", "I am out of the office until Monday. For urgent matters call 555-0100."],
    ["Re: Automatic reply: Intro", undefined],
    ["Re: Automatic reply: Intro", "Thank you for your message. I will be back on Monday."],
    ["Re: Intro [Auto-Reply]", undefined],
    ["Re: Intro - Automatic reply", "I am on leave until the 20th."],
    ["Re: Automatic reply: Intro", `I am out of the office until Monday. ${"This message is confidential and intended only for its addressee. ".repeat(12)}`],
    ["Re: 自动回复: Intro", undefined],
  ])("still ignored: %s | %s", (subject, text) => {
    expect(auto(subject, text)).toBe(true);
    expect(parseLemlistEvent(reply({ subject, text }))).toEqual({ ok: false, reason: "out_of_office" });
  });

  it("with no reply prefix every machine label still ignores the message whatever it says", () => {
    for (const subject of ["Declined: Meeting", "Accepted: Meeting", "Delivery failure: Intro", "Undeliverable - Intro", "Auto: Jane is away", "Zoho Mail Auto-Reply", "Automatic reply: Intro"]) {
      expect([subject, auto(subject, "Yes, I'd love to talk, can we meet Friday?")]).toEqual([subject, true]);
    }
  });

  it("ENG-3401 AR (D7): a calendar accept or decline is a reply; the wording filter itself is unchanged, and the rest of the machine labels still drop", () => {
    for (const subject of ["Accepted: Meeting", "Declined: Meeting", "Tentative: Meeting", "[EXTERNAL] Accepted: Intro call"]) {
      expect(auto(subject, "Jane has accepted this invitation.")).toBe(true);
      const parsed = parseLemlistEvent(reply({ subject, text: "Jane has accepted this invitation." }));
      expect([subject, parsed.ok]).toEqual([subject, true]);
    }
    // Behind "Re:" the words are our own subject: not a calendar answer, the filter decides as before.
    expect(parseLemlistEvent(reply({ subject: "Re: Accepted", text: undefined })).ok).toBe(true);
    for (const subject of ["Delivery failure: Intro", "Automatic reply: Intro", "Zoho Mail Auto-Reply"]) {
      expect(parseLemlistEvent(reply({ subject, text: "Yes" }))).toEqual({ ok: false, reason: "out_of_office" });
    }
    // A daemon sender is still a bounce, calendar subject or not.
    expect(parseLemlistEvent(reply({ subject: "Declined: Meeting", leadEmail: "mailer-daemon@googlemail.com" }))).toEqual({ ok: false, reason: "bounce" });
  });
});

describe("a person's refusal or opt-out always counts, whatever absence line or signature follows it", () => {
  it.each([
    ["Re: x", "No thank you.\n\nJane\nPlease note I am out of the office on Fridays."],
    ["Re: x", "Not for us, thanks.\n--\nI am not available on Fridays."],
    ["Re: x", "Take us off your list. Our office will be closed until January."],
    ["Re: x", "No more emails. I am travelling until Friday."],
    ["Re: x", "no thanks\nI am on annual leave until Monday"],
    ["Re: x", "We'll pass. I'm on leave until Monday."],
    ["Re: x", "Pass, thanks. I am out of the office until Monday."],
    ["Re: x", "Remove us from your list. Our office is closed until January 4."],
    ["Re: x", "STOP\nI am away until the 20th."],
    ["Re: x", "No.\nI am out of the office on Fridays."],
    ["Re: x", "Not right now. I'm on parental leave until March."],
    ["Re: x", "We don't need this. I am out of the office until Monday."],
    ["Re: x", "We are all set. Our office will be closed until January."],
    ["Re: x", "Please, no further emails. I am travelling until Friday."],
    ["Re: x", "Delete my details. I am on leave until June."],
    ["Re: x", "Nein danke. Ich bin bis Montag nicht im Büro."],
    ["Re: x", "Non merci. Je suis absent du bureau jusqu'au 5 janvier."],
    ["Re: x", "No, gracias. Estoy fuera de la oficina hasta el lunes."],
    ["Re: Out of Office: Intro", "No thank you. I am out of the office on Fridays."],
    ["Re: Automatic reply: Intro", "Not for us. I am out of the office on Fridays."],
    ["Re: Automatic reply: Intro", `No thank you. I am out of the office until Monday. ${"This message is confidential and intended only for its addressee. ".repeat(12)}`],
    ["Thank you for your email", "Take us off your list."],
  ])("counted: %s | %s", (subject, text) => {
    expect(looksLikeLemlistAutoReply(subject, text)).toBe(false);
    expect(parseLemlistEvent(reply({ subject, text })).ok).toBe(true);
  });

  it.each([
    "I am out of the office until Monday. I will be no more than a day behind on email.",
    "I am on leave until 5 January and will reply no more than 48 hours after I return.",
    "I'm away until Monday and will have no more email access until then.",
    "I'm on holiday until the 20th. Please let me know if it is urgent and I will pass it on.",
    "I'm off until Monday. We will pass your message to the duty manager.",
    "I am out of the office until Monday. I will pass on this message to the team.",
    "I am out of the office until Monday. No need to resend your message.",
    "Our office is closed until 4 January. No further action is needed.",
    "I am out of the office and will not be back until Monday. This is not for urgent matters.",
    "I am out of the office until Monday. There is no stop in the service: contact reception.",
    "Thank you for your email. I am not in the office now and will return on Monday.",
    "This mailbox is no longer monitored. Do not send further messages to this address.",
    "This inbox is unattended. Please, no more emails to this mailbox.",
  ])("a notice stays a notice: %s", text => {
    expect(looksLikeLemlistAutoReply("Re: x", text)).toBe(true);
    expect(parseLemlistEvent(reply({ subject: "Re: x", text }))).toEqual({ ok: false, reason: "out_of_office" });
  });

  it("a machine's own statement is still ignored, whatever follows", () => {
    expect(looksLikeLemlistAutoReply("Automatic reply: Intro", "No thank you.")).toBe(true);
    expect(looksLikeLemlistAutoReply("Re: x", "This is an automatic reply. No more emails will be read until Monday.")).toBe(true);
  });

  it("the refusal check is linear on a hostile text", () => {
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      looksLikeLemlistAutoReply("Re: x", "no more ".repeat(500));
      looksLikeLemlistAutoReply("Re: x", ". ".repeat(2000));
      looksLikeLemlistAutoReply("Re: x", "x\n".repeat(2000));
      looksLikeLemlistAutoReply("Re: x", "not for ".repeat(500));
    }
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("a bottom-posted reply: nothing above the quote header, the person's words under the quoted block", () => {
  const header = "On Thu, Dec 10, 2026 at 7:24 PM Manan <manan@example-company.com> wrote:";
  const wrapped = "On Thu, Dec 10, 2026 at 7:24 PM Manon Longname <manon.longname@example-company.com>\nwrote:";
  const quoted = "> Hi Pat, could you tell me whether this works for you?\n> Can we talk on Monday?";

  it.each([
    ["under the quote", `${header}\n${quoted}\n\nPlease stop emailing me`],
    ["under a wrapped header, with CRLF", `${wrapped}\n${quoted}\n\nPlease stop emailing me`.replace(/\n/g, "\r\n")],
    ["between the quoted lines", `${header}\n> Can we talk on Monday?\nNo thanks.\n> Best, Manan`],
    ["a refusal with an absence line under it", `${header}\n${quoted}\n\nNot for us.\nI am out of the office on Fridays.`],
    ["a plain yes", `${header}\n${quoted}\nYes, Monday works.`],
  ])("counted: %s", (_n, text) => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", text)).toBe(false);
    expect(parseLemlistEvent(reply({ subject: "Re: Quick question", text }))).toMatchObject({ ok: true, event: { replyClass: "human_reply" } });
  });

  it("an HTML body whose quote markers are character references reads the same", () => {
    const html = "On Thu, Dec 10, 2026 at 7:24 PM Manan wrote:<br>&gt; Can we talk on Monday?<br><br>Please stop emailing me";
    expect(parseLemlistEvent(reply({ text: undefined, html })).ok).toBe(true);
  });

  it("an answer under a quoted thread longer than what is kept of a body is still read", () => {
    const long = `${header}\n${"> a quoted line of our own long email, repeated down the thread\n".repeat(120)}\nPlease stop emailing me`;
    expect(long.length).toBeGreaterThan(4000);
    expect(parseLemlistEvent(reply({ text: long }))).toMatchObject({ ok: true, event: { replyText: "Please stop emailing me" } });
    expect(parseLemlistEvent(reply({ text: `${header}\n${"> quoted\n".repeat(600)}` }))).toEqual({ ok: false, reason: "empty_reply" });
    const t0 = Date.now();
    parseLemlistEvent(reply({ text: `${header}\n${">\n".repeat(90_000)}` }));
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("an out-of-office written under the quote is still an out-of-office", () => {
    const text = `${header}\n${quoted}\n\nI am out of the office until Monday.`;
    expect(looksLikeLemlistAutoReply("Re: Quick question", text)).toBe(true);
    expect(parseLemlistEvent(reply({ subject: "Re: Quick question", text }))).toEqual({ ok: false, reason: "out_of_office" });
  });

  it("under a wrapped header with no quote markers the words cannot be told from ours, so it is still counted", () => {
    expect(parseLemlistEvent(reply({ text: `${wrapped}\nPlease stop emailing me` })).ok).toBe(true);
  });

  it("a top-posted text is still all that is read, and quoted history alone is still no reply", () => {
    expect(looksLikeLemlistAutoReply("Re: x", `I am out of the office until Monday.\n\n${header}\n${quoted}\n\nPlease stop emailing me`)).toBe(true);
    expect(parseLemlistEvent(reply({ text: `${header}\n${quoted}` }))).toEqual({ ok: false, reason: "empty_reply" });
    expect(parseLemlistEvent(reply({ text: `${header}\n${quoted}\n\n   \n` }))).toEqual({ ok: false, reason: "empty_reply" });
  });
});

describe("a notice's own lines are not a refusal; a person's refusal comes first", () => {
  const away = "I am out of the office until Monday 14 December.";
  const quoted = "\n\nOn Thu, Dec 10, 2026 at 7:24 PM Manon <m@example.com> wrote:\n> Please unsubscribe or reply stop.";

  it.each([
    "No. 5, Park Street",
    "Please do not send further emails until then.",
    "Please don't call me during this time.",
    "Please do not follow up before then.",
    "Please note: no further emails will be monitored until then.",
  ])("out-of-office followed by %s stays ignored", extra => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", `${away}\n${extra}`)).toBe(true);
    expect(looksLikeLemlistAutoReply("Re: Quick question", `${away}\n\n${extra}${quoted}`)).toBe(true);
    expect(looksLikeLemlistAutoReply(undefined, `${away}\n${extra}`)).toBe(true);
  });

  it.each([
    "No thank you.\nPlease note I am out of the office on Fridays.",
    "Not for us, thanks.\nI am not available on Fridays.",
    "Take us off your list. Our office will be closed until January.",
    "No more emails. I am travelling until Friday.",
    "Stop\nI am away from my desk on Fridays.",
    "No.\nI am out of the office on Fridays.",
  ])("a refusal that comes first counts: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(false);
  });

  it("an automatic reply behind Re: that hands urgent matters to an address stays ignored", () => {
    expect(looksLikeLemlistAutoReply("Re: Automatic reply: Quick question", "For urgent matters email me at jo@example.com.")).toBe(true);
  });
});

describe("the absence line is found in all the forms the body rules know", () => {
  it.each(["I am currently OOO until Monday.", "I'm on PTO until Monday.", "I'm out until Monday.", "I am not in the office until Monday."])("%s", away => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", `${away} Please don't call me during this time.`)).toBe(true);
  });

  it("an urgent hand-over is stripped only where it opens a line or a sentence", () => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", "I'm on leave until Monday so in my absence please email me the pricing and I'll look next week")).toBe(false);
    expect(looksLikeLemlistAutoReply("Re: Automatic reply: Quick question", "I am away\nFor urgent matters email me at jo@example.com")).toBe(true);
  });
});

describe("an acknowledgement or a departure line is not the writer being away", () => {
  it.each([
    "We have received your email. Not at this time, thank you.",
    "Sarah is no longer with the company. No more emails please.",
    "I'm out this time, no more emails please.",
  ])("the opt-out counts: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(false);
  });

  it.each([
    "I'm away until 4 January and for urgent matters please email us at team@acme.com.",
    "I'm out of the office until Monday - for urgent matters email us at team@acme.com.",
    "I am away until Monday. For Urgent Matters: email us at team@acme.com.",
  ])("the notice stays ignored: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(true);
  });
});

describe("an opt-out after an absence line, and a hand-over that names an address", () => {
  it.each(["I'm out until Monday. No more emails.", "I'm on PTO this week. No more emails please."])("counts: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(false);
  });

  it.each([
    "I am out of the office until Monday. If you need anything in my absence please email us at info@acme.com.",
    "I am out of the office until Monday. Please note for urgent matters you can email me at jo@acme.com.",
    "I am out of the office until Monday. No further emails will be monitored until then.",
  ])("stays ignored: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(true);
  });
});

describe("only a hand-over to the writer is part of the notice", () => {
  it.each([
    "I'm out until Monday so in my absence please send the pricing to Priya at priya@acme.com.",
    "I'm travelling until Friday so in my absence send the proposal to our CFO at cfo@acme.com.",
  ])("a request to send something to a colleague counts: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(false);
  });
});

describe("declining counts even after an absence line", () => {
  it.each([
    "I'm travelling this week. We'll pass.",
    "I'm travelling until Friday. Not right now, thanks.",
    "I'm away until Friday. I'll pass.",
  ])("counts: %s", body => {
    expect(looksLikeLemlistAutoReply("Re: Quick question", body)).toBe(false);
  });
});

describe("replyForAlert: only the person's own words", () => {
  it.each([
    ["a French Outlook header block", '<p>Oui.</p><div><p><b>De :</b> Manon &lt;x@y.com&gt;<br><b>Envoyé :</b> lundi<br><b>Objet :</b> Re: hi</p></div><p>OUR EMAIL</p>', "Oui."],
    ["a German original-message rule", "Ja, gerne.\n\n-----Ursprüngliche Nachricht-----\nOUR EMAIL", "Ja, gerne."],
    ["a Portuguese Gmail quote", '<div>Sim.</div><div class="gmail_quote"><div>Em seg., Manon escreveu:</div>OUR EMAIL</div>', "Sim."],
    ["an Outlook quote marked only by its border", '<div>Yes.</div><div style="border:none;border-top:solid #E1E1E1 1.0pt">OUR EMAIL</div>', "Yes."],
    ["letters that grow when lower-cased, before a quote block", "<p>İİİİ tamam.</p><blockquote>OUR EMAIL</blockquote>", "İİİİ tamam."],
    ["plain text with angle brackets", "We want <5 seats, not >50.", "We want <5 seats, not >50."],
    ["plain text that quotes an address in angle brackets", "We want <5 seats, not >50.\n\nOn Mon, 1 Dec 2026, Manon <m@x.com> wrote:\n> hi", "We want <5 seats, not >50."],
    ["a Gmail quote whose header no rule knows", '<div>Sim.</div><div class="gmail_quote"><div>cabeçalho</div>OUR EMAIL</div>', "Sim."],
    ["character references above a quote block", "I&#39;m in&nbsp;<blockquote>OUR EMAIL</blockquote>", "I'm in"],
  ])("reads %s", (_what, raw, words) => {
    expect(replyForAlert(raw)).toBe(words);
  });

  it("gives nothing when nothing stands above the quote", () => {
    expect(replyForAlert("<blockquote>OUR EMAIL</blockquote><p>below</p>")).toBeUndefined();
    expect(replyForAlert(undefined)).toBeUndefined();
  });

  it("a delivery that carries HTML keeps the quoted email out of the words the alert gets", () => {
    const parsed = parseLemlistEvent({ type: "emailsReplied", _id: "act_words0001", campaignId: "cam_abcd1234", leadEmail: "ann@x.com", html: "<div>Yes please.</div><blockquote><div>Manon, citado:</div>OUR EMAIL</blockquote>" });
    expect(parsed.ok && parsed.event.replyWords).toBe("Yes please.");
  });
});

// ENG-3401: the drip classifier reads Outlook's reply divider as quoted history (dripInboundReplyClassifier.ownText), but Lemlist's reader does not: an
// Outlook quote has no ">" lines, so an answer typed inside or below it cannot be told from our own mail, and a reply must never be lost for that
// ("empty_reply" is remembered as ignored for good). These are the results on main; they must not change.
describe("Outlook's reply divider in a Lemlist reply (stripQuotedText is unchanged for Lemlist)", () => {
  const DIVIDER = "_".repeat(32);
  const outlookHeader = `${DIVIDER}\r\nFrom: Manan Varma <manan@agentweb.com>\r\nSent: Saturday, December 20, 2026 9:00 AM\r\nTo: Ana <ana@acme.com>\r\nSubject: Quick question\r\n\r\nHi Ana,\r\nAre you free Tuesday?`;
  const counted = (text: string) => parseLemlistEvent(reply({ text }));

  it.each([
    ["(a) an answer typed inside the quote", `${outlookHeader}\r\nYES TUESDAY 3PM WORKS - ANA`],
    ["(b) a bottom-posted answer under the quote", `${outlookHeader}\r\n\r\nSure, call me Tuesday.`],
    ["(c) an image-only reply (the divider, the header block and our mail, nothing typed)", outlookHeader],
    ["(d) a divider and a header-like line the person typed", `${DIVIDER}\nSent: from my phone, will reply properly later - yes interested`],
    ["a divider on its own", DIVIDER],
  ])("%s is still a reply, not empty_reply", (_n, text) => {
    expect(counted(text)).toMatchObject({ ok: true, event: { kind: "reply", replyClass: "human_reply" } });
  });

  it("the words typed above the divider are kept as before, divider and all", () => {
    expect(counted(`Thanks, interested\r\n\r\n${outlookHeader}`)).toMatchObject({ ok: true, event: { replyClass: "human_reply", replyText: expect.stringContaining("Thanks, interested") } });
  });

  it("a reply whose text is Outlook's header block alone (an HTML-only mail, an <hr> and no divider) is read as before: a reply", () => {
    for (const text of ["From: Manan Varma <manan@agentweb.com>\nSent: Saturday, December 20, 2026 9:00 AM\nTo: Ana\nSubject: Quick question\n\nHi Ana", "From:\nManan Varma\nSent:\nSaturday\nTo:\nAna\nSubject:\nQuick question\n\nHi Ana,\nYES TUESDAY"]) {
      expect(counted(text)).toMatchObject({ ok: true, event: { kind: "reply", replyClass: "human_reply" } });
    }
  });

  it("quoted-only history with \">\" lines is still empty_reply", () => {
    expect(counted("> On Mon you wrote:\n> hello")).toEqual({ ok: false, reason: "empty_reply" });
  });
});

