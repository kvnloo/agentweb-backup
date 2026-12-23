import { looksLikeLemlistAutoReply, parseLemlistEvent } from "../lemlistEvents";

/**
 * Round 3 (C4): the filter against EVERY string of the independent reviewers' tables, not only the first 168, with the verdict for each.
 *
 *   R = a person's reply: must COUNT.   A = an automatic reply or notice: must be IGNORED.   Row shape: [expected, subject, text].
 *
 * Tables (as the reviewers wrote them; campaign subjects come back as "Re: <our subject>"):
 *   MINE_TABLE  109 rows: real replies that mention leave, holidays, out-of-office and auto-replies in every way a person might, and the notices a mailbox
 *               produces (66 real replies, 43 automatic).
 *   OOO_TABLE    26 rows: real-world out-of-office templates, all automatic.
 *   SUBJECT_TABLE 34 rows: subjects with no body (30 automatic, 4 real).
 *   SPEC_TABLE   the strings the coordinator named for this round.
 * The first 168 (samples and the subject-echo table) stay in lemlistEvents.test.ts. Every one of these rows has the verdict of its label EXCEPT the two
 * subject-only rows in SUBJECT_AMBIGUOUS, which are counted on purpose (see there).
 */
type Row = ["R" | "A", string | undefined, string | undefined];

const MINE_TABLE: Row[] = [
  ["R", "Re: Staff cover", "We already have a locum agency covering staff on leave."],
  ["R", "Re: Staff cover", "Thanks, but we handle out-of-office coverage in-house."],
  ["R", "Re: Staff cover", "OOO tracking sounds useful, but we use BambooHR."],
  ["R", "Re: Staff cover", "Your out-of-office feature is exactly what we need"],
  ["R", "Re: Staff cover", "Out of office coverage is not a priority for us right now."],
  ["R", "Re: Staff cover", "We are closed for the holidays and will review in January."],
  ["R", "Re: Staff cover", "Our practice is closed for the holidays, ping me in January."],
  ["R", "Re: Staff cover", "Not interested. I'm on vacation so please stop emailing."],
  ["R", "Re: Staff cover", "Sick leave cover is our biggest cost. Tell me more."],
  ["R", "Re: Staff cover", "Annual leave planning is handled by our practice manager, Sarah. Please email her."],
  ["R", "Re: Staff cover", "Interested! I am on holiday this week though."],
  ["R", "Re: Staff cover", "No thanks."],
  ["R", "Re: Staff cover", "Stop"],
  ["R", "Re: Staff cover", "Remove"],
  ["R", "Re: Staff cover", "Call me"],
  ["R", "Re: Staff cover", "Yes"],
  ["R", "Re: Staff cover", "Not now"],
  ["R", "Re: Staff cover", "Maybe later"],
  ["R", "Re: Staff cover", "Wrong person"],
  ["R", "Re: Staff cover", "Please send info."],
  ["R", "Re: Staff cover", "We don't use automatic replies for patient email, so this doesn't apply to us."],
  ["R", "Re: Staff cover", "Automatic reply handling is built into our EHR already."],
  ["R", "Re: Staff cover", "I read your note about holiday cover. We are fully staffed."],
  ["R", "Re: Staff cover", "Sorry I was away from my desk. Yes, I'd like a call Thursday."],
  ["R", "Re: Staff cover", "Thanks for reaching out. We have no need for this."],
  ["R", "Re: Staff cover", "I'll be on leave from the 20th, so if you want to talk it has to be this week."],
  ["R", "Re: Staff cover", "Sounds interesting. I'm out of the office but back Monday."],
  ["R", "Re: Staff cover", "Who is this? I'm out of office and your email woke my phone."],
  ["R", "Re: Staff cover", "I received your email while I was out of the office. Please do not email me again."],
  ["R", "Re: Staff cover", "absence management is something we outsource"],
  ["R", "Re: Staff cover", "We are not accepting vendors until after the holidays."],
  ["R", "Re: Staff cover", "Thanks. We have reviewed and decided to pass. Happy holidays."],
  ["R", "Re: Staff cover", "Happy Holidays to you too! Not for us."],
  ["R", "Re: Staff cover", "Out of the office coverage - not our area"],
  ["R", "Re: Staff cover", "Let's chat in the new year. Enjoy the holidays!"],
  ["R", "Re: Staff cover", "I've forwarded this to our HR lead who is on leave until January."],
  ["R", "Re: Staff cover", "Our HR manager is out of the office until the 14th. She is the right person; follow up then."],
  ["R", "Re: Staff cover", "Parental leave is the main issue for us; do you cover that?"],
  ["R", "Re: Staff cover", "Maternity leave cover is what we need. Send a quote."],
  ["R", "Re: Staff cover", "I am no longer interested, thanks."],
  ["R", "Re: Staff cover", "I no longer need this."],
  ["R", "Re: Staff cover", "Marketing automation is not for us."],
  ["R", "Re: Staff cover", "Auto-reply emails are a pain. Are you able to filter those?"],
  ["R", "Re: Staff cover", "Thanks for your email. I've received it, will review and get back to you next week."],
  ["R", "Re: Staff cover", "Got it, I'll respond when I'm back at my desk tomorrow."],
  ["R", "Re: Staff cover", "Gracias, me interesa. Estoy de vacaciones pero podemos hablar el lunes, ¿te parece?"],
  ["R", "Re: Staff cover", "Danke, kein Interesse."],
  ["R", "Re: Staff cover", "Merci, pas intéressé."],
  ["R", "Re: Staff cover", "Obrigado, tenho interesse. Podemos falar amanhã?"],
  ["R", "Re: Staff cover", "Bedankt, geen interesse."],
  ["R", "Re: Staff cover", "Grazie, non siamo interessati."],
  ["R", "Re: Staff cover", "Ich bin interessiert, rufen Sie mich bitte an."],
  ["R", "Re: Staff cover", "Je suis absent la semaine prochaine, mais appelez-moi jeudi."],
  ["R", "Re: Absence cover for GP practices", undefined],
  ["R", "RE: OOO rota software", undefined],
  ["R", "AW: Abwesenheitsmanagement für Ihre Praxis", undefined],
  ["R", "Re: Vacation cover for nurses", undefined],
  ["R", "Re: Holiday staffing", undefined],
  ["R", "Re: Your out of office replies", undefined],
  ["R", "Re: Automatic reply handling", undefined],
  ["R", "Re: Auto-reply for your clinic website", undefined],
  ["R", "Fwd: Out-of-Office coverage", undefined],
  ["R", "Re: On leave? We cover it", undefined],
  ["R", "Re: Away from the office? We can help", undefined],
  ["R", "RE: Re: Re: Quick question", undefined],
  ["R", undefined, "Thanks!"],
  ["A", "Automatic reply: Staff cover", "I am out of the office until 12/14. For urgent matters contact reception."],
  ["A", "Out of Office: Staff cover", "Thank you for your email. I'm out of the office with no access to email until January 4."],
  ["A", "Re: Staff cover", "Thank you for contacting us. I am currently on annual leave and will return on 5 January. For urgent matters please call 0123 456789."],
  ["A", "Re: Staff cover", "Hi, thanks for your message. I'm on vacation from Dec 20 to Jan 3 and will reply when I'm back."],
  ["A", "Re: Staff cover", "I am currently away on holiday and will respond to your email on my return on Monday 15th."],
  ["A", "Re: Staff cover", "I'm out of the office on maternity leave until June 2027. Please contact Sarah Jones at sarah@x.com."],
  ["A", "Re: Staff cover", "Thanks for your email. I'm currently on parental leave with no email access."],
  ["A", "Re: Staff cover", "Please be advised that our office will be closed from 23 December to 2 January."],
  ["A", "Re: Staff cover", "The practice is closed over the Christmas period, reopening on 2 January."],
  ["A", "Re: Staff cover", "We are closed for the holidays and will reopen on January 2."],
  ["A", "Re: Staff cover", "I am traveling with limited connectivity until the 18th."],
  ["A", "Re: Staff cover", "I will be out of office until Monday. Regards, Tom"],
  ["A", "Re: Staff cover", "Away until Dec 14."],
  ["A", "Re: Staff cover", "Out until Monday"],
  ["A", "Re: Staff cover", "On vacation until Jan 2"],
  ["A", "Re: Staff cover", "This mailbox is no longer monitored."],
  ["A", "Re: Staff cover", "Hello, I no longer work at Acme Clinics. Please contact info@acme.com."],
  ["A", "Re: Staff cover", "John Smith has left the company. Please direct your enquiry to info@acme.com."],
  ["A", "Re: Staff cover", "I have left the organisation. For anything related to the practice please contact the manager."],
  ["A", "Re: Staff cover", "Thank you for contacting Acme Support. Your request has been received and a ticket has been created. Ticket #48213."],
  ["A", "[Ticket #48213] Staff cover", "Thanks for contacting us. We have received your request and will respond within 24 hours."],
  ["A", "Re: Staff cover", "Thanks for contacting us! A member of our team will get back to you within one business day."],
  ["A", "Re: Staff cover", "Your message has been received. This is an automated confirmation."],
  ["A", "Re: Staff cover", "This is an automated message. Please do not reply to this email."],
  ["A", "Re: Staff cover", "Do not reply to this email. This mailbox is not monitored."],
  ["A", "Re: Staff cover", "Thank you for your inquiry. This inbox is unattended."],
  ["A", "Zoho Mail Auto-Reply", "I'm out of office until Friday."],
  ["A", "Vacation Auto-Reply: Staff cover", "I'm away."],
  ["A", "Auto: Staff cover", "I will return on Monday"],
  ["A", "Out of Office AutoReply: Staff cover", undefined],
  ["A", "Re: Staff cover", "Je suis actuellement absent du bureau jusqu'au 5 janvier."],
  ["A", "Re: Staff cover", "Estoy fuera de la oficina hasta el lunes 14."],
  ["A", "Re: Staff cover", "Ich bin bis zum 5. Januar nicht im Büro und habe nur eingeschränkten Zugriff auf meine E-Mails."],
  ["A", "Re: Staff cover", "Sono fuori sede fino al 7 gennaio."],
  ["A", "Re: Staff cover", "Ik ben tot 5 januari niet aanwezig."],
  ["A", "Re: Staff cover", "Estou de férias até dia 10."],
  ["A", "Re: Staff cover", "Jag är på semester till den 8 januari."],
  ["A", "Delivery Status Notification (Failure)", "Your message wasn't delivered to x@y.com because the address couldn't be found."],
  ["A", "Undelivered Mail Returned to Sender", "This is the mail system at host mx.x.com. I'm sorry to have to inform you that your message could not be delivered to one or more recipients."],
  ["A", "Mail Delivery Failed: returning message to sender", "Delivery to the following recipient failed permanently."],
  ["A", "Re: Staff cover", "Hi, I'm currently attending a conference with limited access to my email, and will respond on my return."],
  ["A", "Re: Staff cover", "<div>Hi,</div><div>I'm out of the office until Monday, 14 Dec.</div><div>Best, Pat</div>"],
  ["A", "Re: Staff cover", "Thanks for your email.\n\nI am out of the office and will return on 14 Dec.\n\nOn Tue, Dec 8, 2026 at 9:10 AM Keensight <hello@keensight.com> wrote:\n> Hi Pat, covering your clinic when staff are on leave"],
];

const OOO_BODIES: string[] = [
  "Thank you for your email. I am out of the office until Monday 14 December with limited access to email. For urgent matters, please call 0161 555 0100.",
  "I am currently out of the office and will return on 4 January. If your matter is urgent, please contact Sarah on sarah@x.com.",
  "Hi, I'm on annual leave until 20 Dec. I will have no access to email. For urgent enquiries please call reception on 0161 555 0100.",
  "Thanks for your message. I'm away until Monday. Please make sure to copy my colleague Tom on urgent items.",
  "I am out of the office until 14/12. I'll be happy to help when I return.",
  "I'm on holiday until the 20th. Please let me know if it is urgent and I will pass it on.",
  "Thank you for your message. I am away from the office on leave until Wed 16 Dec. Please contact the surgery on 01234 567890 if urgent.",
  "I am currently out of the office. If you need immediate assistance, please call our main line.",
  "Hello. I'm out of the office on a training course and will respond on Thursday. Thanks for your patience.",
  "Dear sender, I am on leave until 5 Jan. Please send urgent requests to my colleague.",
  "I will be out of office from 21 Dec until 4 Jan and will answer your email on my return. Merry Christmas!",
  "Hi there, I'm currently on holiday with no access to my emails. I'll get back to you as soon as I'm back on the 4th.",
  "I'm out of the office today, back tomorrow. For anything urgent, call me on my mobile 07700 900123.",
  "Thank you for contacting Dr Patel's practice. Dr Patel is on leave until 12 January. In an emergency, please call 999.",
  "The office is closed until 4 January 2027. We wish you a happy new year.",
  "Please note I am out of the office until Jan 4. I will reply upon my return.",
  "I'm away from my desk at the moment but will reply as soon as I can.",
  "Currently out of the office. Back on Monday. Please call my colleague for anything pressing.",
  "I am out of the office with restricted email access until Dec 18th. Kind regards, Amy",
  "Hello! Thank you for your email. I'm out of the office and will return Dec 14th. If this is urgent, please call me.",
  "Sorry I missed you. I'm out of the office until Tuesday. Please do get in touch when I'm back.",
  "I'm off until the 5th. Thanks, Jim",
  "I am out for the holidays until January 3rd.",
  "Thanks for reaching out. Our team is out of the office for the holidays, returning January 4. Please reach out again then.",
  "Out of the office, back 14/12/2026",
  "Annual leave until Monday, no email access. Thanks",
];

const SUBJECT_TABLE: Row[] = [
  ["A", "[EXTERNAL] Automatic reply: Intro", undefined],
  ["A", "[External] Automatic Reply: Intro", undefined],
  ["A", "***SPAM*** Automatic reply: Intro", undefined],
  ["A", "Re: [EXTERNAL] Out of Office: Intro", undefined],
  ["A", "EXTERNAL: Automatic reply: Intro", undefined],
  ["A", "[Secure] Auto-Reply: Intro", undefined],
  ["A", "Re: Out of Office", undefined],
  ["A", "Out of Office", undefined],
  ["A", "OOO", undefined],
  ["A", "Out of office until Monday", undefined],
  ["A", "Re: OOO until 14 Dec", undefined],
  ["A", "Re: Intro [Auto-Reply]", undefined],
  ["A", "Re: Intro - Automatic reply", undefined],
  ["A", "Auto Reply", undefined],
  ["A", "AutoReply", undefined],
  ["A", "Automatic Reply", undefined],
  ["A", "Automated response", undefined],
  ["A", "Automated reply: Intro", undefined],
  ["A", "Thank you for your email", undefined],
  ["A", "We have received your enquiry", undefined],
  ["A", "Your request has been received", undefined],
  ["A", "Re: Intro (Ticket #1234)", undefined],
  ["A", "Annual leave", undefined],
  ["A", "On annual leave", undefined],
  ["A", "Holiday notice", undefined],
  ["A", "Re: Office closure over Christmas", undefined],
  ["A", "Christmas opening hours", undefined],
  ["A", "Out of the office: back 4 Jan", undefined],
  ["A", "Away until January", undefined],
  ["A", "Vacation notice", undefined],
  ["R", "Re: Intro", undefined],
  ["R", "Re: Out of office coverage for your practice", undefined],
  ["R", "Re: Automatic reply tools", undefined],
  ["R", "Re: Autoreply for your inbox", undefined],
];

/**
 * Subjects the reviewer labelled automatic that the filter COUNTS, on purpose ("when in doubt, count"):
 *  - "Re: Intro (Ticket #1234)": a help desk's acknowledgement, but also how a person at a company that runs a help desk answers through it, and a
 *    pause for a real answer lost is worse than an acknowledgement counted. The same acknowledgement WITH a body is recognised from the body.
 *  - "Re: Office closure over Christmas": with its "Re:" it cannot be told from the echo of a campaign subject about office closures.
 * The same generic subjects WITHOUT a reply prefix ("Annual leave", "Holiday notice", "Thank you for your email", "Your request has been received") are ignored.
 */
const SUBJECT_AMBIGUOUS = new Set(["Re: Intro (Ticket #1234)", "Re: Office closure over Christmas"]);

const SPEC_REAL: Array<[string, string | undefined, string | undefined]> = [
  ["a feature that is called out-of-office", "Re: x", "Your out-of-office feature is exactly what we need"],
  ["a topical mention", "Re: x", "Out of office coverage is not a priority for us right now."],
  ["a topical mention with a dash", "Re: x", "Out of the office coverage - not our area"],
  ["conversation first, absence second", "Re: x", "Sounds interesting. I'm out of the office but back Monday."],
  ["a person scheduling around their leave", "Re: x", "I'll be on leave from the 20th, so if you want to talk it has to be this week."],
  ["a third person's leave, a hand-off to them", "Re: x", "Our HR manager is out of the office until the 14th. She is the right person; follow up then."],
  ["French: absent next week, call me Thursday", "Re: x", "Je suis absent la semaine prochaine, mais appelez-moi jeudi."],
  ["away at a conference, asking for pricing", "Re: x", "We are currently away at a conference but this sounds interesting. Send over pricing."],
  ["travelling, asking us to email next week", "Re: x", "I'm traveling. Please email me next week about this."],
];

const SPEC_AUTO: Array<[string, string | undefined, string | undefined]> = [
  ["out until a date, limited access, urgent hand-off", "Re: x", "Thank you for your email. I am out of the office until Monday 14 December with limited access to email. For urgent matters, please call 0161 555 0100."],
  ["a return date and 'happy to help when I return'", "Re: x", "I am out of the office until 14/12. I'll be happy to help when I return."],
  ["a fragment, a return day and a hand-off to a colleague", "Re: x", "Currently out of the office. Back on Monday. Please call my colleague for anything pressing."],
  ["annual leave with an urgent hand-off", "Re: x", "Thank you for contacting us. I am currently on annual leave until 5 January. For urgent matters please call 0123 456789."],
  ["a departure notice", "Re: x", "John Smith has left the company. Please direct your enquiry to info@acme.com."],
  ["an acknowledgement", "Re: x", "Thanks for contacting us! A member of our team will get back to you within one business day."],
  ["an unattended inbox", "Re: x", "Thank you for your inquiry. This inbox is unattended."],
  ["a mailbox nobody reads", "Re: x", "This mailbox is no longer monitored."],
  ["closed for the holidays, reopening", "Re: x", "We are closed for the holidays and will reopen on January 2."],
  ["a fragment: leave until, no access", "Re: x", "Annual leave until Monday, no email access."],
  ["a fragment: away until", "Re: x", "Away until Dec 14."],
  ["a bounce subject", "Undelivered Mail Returned to Sender", undefined],
  ["a gateway tag in front of a machine label", "[EXTERNAL] Automatic reply: Intro", undefined],
  ["a spam tag in front of a machine label", "***SPAM*** Automatic reply: Intro", undefined],
  ["an 'automated response' label", "Automated response: Intro", undefined],
  ["an 'automated reply' label", "Automated reply: Intro", undefined],
];

const event = (subject: string | undefined, text: string | undefined) => ({
  _id: "act_abcdef123456", type: "emailsReplied", campaignId: "cam_abc123def456", leadId: "lea_abc123def456", leadEmail: "jane@acme.com", createdAt: "2026-12-10T10:00:00.000Z",
  ...(subject !== undefined ? { subject } : {}), ...(text !== undefined ? { text } : {}),
});
/** True when the reply is counted (parseLemlistEvent accepts it); false when it is dropped as an out-of-office. */
const counted = (subject: string | undefined, text: string | undefined): boolean => {
  const parsed = parseLemlistEvent(event(subject, text), { expectedType: "emailsReplied" });
  expect(parsed.ok || parsed.reason === "out_of_office").toBe(true); // nothing else may drop these
  return parsed.ok;
};

const label = (i: number, [e, s, t]: Row) => `${String(i).padStart(3, "0")} ${e}: ${(s ?? "(no subject)").slice(0, 44)} | ${(t ?? "(no text)").slice(0, 70).replace(/\n/g, " ")}`;
const verdict = (rows: Row[]) => ({
  realCounted: rows.filter(([e, s, t]) => e === "R" && counted(s, t)).length, real: rows.filter(r => r[0] === "R").length,
  autoIgnored: rows.filter(([e, s, t]) => e === "A" && !counted(s, t)).length, auto: rows.filter(r => r[0] === "A").length,
});

describe("the filter against the reviewers' second round of tables (C4)", () => {
  describe("the 109-row table of real replies about leave and out-of-office, and the notices a mailbox sends", () => {
    it("has 66 real replies and 43 automatic ones", () => {
      expect(MINE_TABLE.filter(r => r[0] === "R")).toHaveLength(66);
      expect(MINE_TABLE.filter(r => r[0] === "A")).toHaveLength(43);
    });
    it.each(MINE_TABLE.map((r, i) => [label(i, r), ...r] as [string, "R" | "A", string | undefined, string | undefined]))("%s", (_name, expected, subject, text) => {
      expect(looksLikeLemlistAutoReply(subject, text)).toBe(expected === "A");
      expect(counted(subject, text)).toBe(expected === "R");
    });
    it("counts: 66/66 real replies counted, 43/43 automatic ones ignored", () => {
      expect(verdict(MINE_TABLE)).toEqual({ realCounted: 66, real: 66, autoIgnored: 43, auto: 43 });
    });
  });

  describe("the 26 out-of-office templates as the body of a plain 'Re:' reply (no label anywhere)", () => {
    it.each(OOO_BODIES.map((t, i) => [`${String(i).padStart(2, "0")} ${t.slice(0, 80)}`, t] as [string, string]))("%s", (_name, body) => {
      expect(looksLikeLemlistAutoReply("Re: Staff cover", body)).toBe(true);
      expect(counted("Re: Staff cover", body)).toBe(false);
    });
    it("counts: 26/26 ignored", () => {
      expect(OOO_BODIES.filter(t => !counted("Re: Staff cover", t))).toHaveLength(26);
    });
  });

  describe("the 34 subjects with no body", () => {
    const rows = SUBJECT_TABLE.map((r, i) => [label(i, r), ...r] as [string, "R" | "A", string | undefined, string | undefined]);
    it.each(rows.filter(r => !SUBJECT_AMBIGUOUS.has(r[2] as string)))("%s", (_name, expected, subject, text) => {
      expect(looksLikeLemlistAutoReply(subject, text)).toBe(expected === "A");
    });
    it.each(rows.filter(r => SUBJECT_AMBIGUOUS.has(r[2] as string)))("documented as ambiguous, and counted: %s", (_name, _expected, subject, text) => {
      expect(looksLikeLemlistAutoReply(subject, text)).toBe(false);
      expect(counted(subject, text)).toBe(true);
    });
    it("counts: 4/4 real subjects counted, 28/30 automatic ones ignored (the two ambiguous ones are counted)", () => {
      expect(verdict(SUBJECT_TABLE)).toEqual({ realCounted: 4, real: 4, autoIgnored: 28, auto: 30 });
    });
  });

  describe("the strings named for this round", () => {
    it.each(SPEC_REAL)("MUST COUNT: %s", (_name, subject, text) => {
      expect(looksLikeLemlistAutoReply(subject, text)).toBe(false);
      expect(counted(subject, text)).toBe(true);
    });
    it.each(SPEC_AUTO)("MUST BE IGNORED: %s", (_name, subject, text) => {
      expect(looksLikeLemlistAutoReply(subject, text)).toBe(true);
      expect(counted(subject, text)).toBe(false);
    });
  });

  describe("subjects with no reply prefix that are nothing but a generic notice are ignored; with a prefix they are a campaign subject coming back", () => {
    it.each(["Annual leave", "Holiday notice", "Vacation notice", "Christmas opening hours", "Thank you for your email", "We have received your enquiry", "Your request has been received", "[EXTERNAL] Annual leave"])("ignored: %s", subject => {
      expect(looksLikeLemlistAutoReply(subject, undefined)).toBe(true);
    });
    it.each(["Re: Annual leave", "Re: Holiday notice", "Re: Thank you for your email", "Fwd: Your request has been received", "Annual leave planning for clinics", "Annual leave"])("counted when a person answers it or it is not only a notice: %s", subject => {
      expect(looksLikeLemlistAutoReply(subject, subject === "Annual leave" ? "Yes, let's talk about this." : undefined)).toBe(false);
    });
  });

  describe("gateway tags and reply prefixes in front of a machine label, in any order", () => {
    it.each(["[EXTERNAL] Automatic reply: Intro", "[External] Automatic Reply: Intro", "***SPAM*** Automatic reply: Intro", "(External) Automatic reply: Intro", "EXTERNAL: Automatic reply: Intro", "[Secure] Auto-Reply: Intro", "CAUTION: Automatic reply: Intro", "[SPAM] [EXTERNAL] Automated response: Intro", "Automated response", "Automated reply: Intro"])("%s", subject => {
      expect(looksLikeLemlistAutoReply(subject, "Yes, I'd love to talk, can we meet Friday?")).toBe(true);
    });
    it.each(["[EXTERNAL] Re: Automatic reply: Intro", "Re: [External] Automated response: Intro"])("behind a reply prefix the same label needs a text that is empty or a notice: %s", subject => {
      expect(looksLikeLemlistAutoReply(subject, "Yes, I'd love to talk, can we meet Friday?")).toBe(false);
      expect(looksLikeLemlistAutoReply(subject, "I am out of the office until Monday.")).toBe(true);
      expect(looksLikeLemlistAutoReply(subject, undefined)).toBe(true);
    });
    it("a weak subject label behind a tag is a notice only when the body is one: 'Re: [EXTERNAL] Out of Office: Intro'", () => {
      expect(looksLikeLemlistAutoReply("Re: [EXTERNAL] Out of Office: Intro", undefined)).toBe(true);
      expect(looksLikeLemlistAutoReply("Re: [EXTERNAL] Out of Office: Intro", "I am out of the office until Monday.")).toBe(true);
      expect(looksLikeLemlistAutoReply("Re: [EXTERNAL] Out of Office: Intro", "Yes, I'd love to talk, can we meet Friday?")).toBe(false);
    });
    it.each(["[EXTERNAL] Re: Automatic reply tools for clinics", "[EXTERNAL] Intro", "(OOO) tracking software", "[Ticket #4821] Intro", "Re: Automated replies for clinics"])("a tag in front of something that is not a label changes nothing: %s", subject => {
      expect(looksLikeLemlistAutoReply(subject, "interested")).toBe(false);
    });
  });

  it("the gateway-tag and prefix stripping is linear on a hostile subject", () => {
    const t0 = Date.now();
    for (let i = 0; i < 30; i++) {
      looksLikeLemlistAutoReply("[EXTERNAL] ".repeat(400) + "Re: ".repeat(400) + "x", undefined);
      looksLikeLemlistAutoReply("***SPAM*** ".repeat(300), "I am out of the office until Monday ".repeat(30));
      looksLikeLemlistAutoReply("(" .repeat(500) + "[".repeat(500), "Out of the office ".repeat(40));
    }
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe("the retuned body rules, one at a time (C4)", () => {
  const auto = (text: string, subject = "Re: x") => looksLikeLemlistAutoReply(subject, text);

  it("a weak cue is the writer's OWN absence: 'I am / I'll be / we are / our team is / our office will be' + away, out of office, on leave, travelling, attending a conference...", () => {
    for (const text of ["I am out of the office until Monday.", "I'm on leave until the 20th.", "I'll be away until January.", "We are travelling until Friday.", "Our team is out of the office for the holidays, returning January 4.", "Our office will be closed from 23 December to 2 January.", "I'm currently attending a conference with limited access to my email.", "I am OOO until the 5th."]) {
      expect([text, auto(text)]).toEqual([text, true]);
    }
  });

  it("a topical or third-person mention is a real reply", () => {
    for (const text of ["Your out-of-office feature is exactly what we need", "Our out-of-office policy is strict.", "OOO tracking sounds useful, but we use BambooHR.", "Annual leave planning is handled by our practice manager, Sarah.", "Sick leave cover is our biggest cost.", "I've forwarded this to our HR lead who is on leave until January.", "Our HR manager is out of the office until the 14th. She is the right person; follow up then.", "Parental leave is the main issue for us.", "We are closed for the holidays and will review in January."]) {
      expect([text, auto(text)]).toEqual([text, false]);
    }
  });

  it("'I'm out' and 'off' on their own are a person declining, not an absence; with a time after them they are", () => {
    for (const text of ["I'm out.", "Out.", "Off the record, this is not for us.", "Out of curiosity, who gave you my address", "Away from the topic but: we signed with a competitor last week."]) expect([text, auto(text)]).toEqual([text, false]);
    for (const text of ["I'm out until Monday.", "Out until Monday", "Away until Dec 14.", "Off until the 5th.", "I am out for the holidays until January 3rd."]) expect([text, auto(text)]).toEqual([text, true]);
  });

  it("conversational markers keep a message a reply however much absence it states", () => {
    const away = "I am out of the office until Monday.";
    for (const talk of ["Sounds interesting.", "Send over pricing.", "Please email me next week.", "I'm interested.", "Let's talk when I'm back.", "Would you call then", "Not interested.", "We can talk Friday.", "Please remove me.", "Tell me more.", "Happy to chat then.", "I've forwarded this to Sarah.", "Please send details."]) {
      expect([talk, auto(`${away} ${talk}`)]).toEqual([talk, false]);
    }
  });

  it("each conversational marker on its own keeps a notice a reply: prices, quotes, demos, proposals, a request to reply, schedule or send material", () => {
    const away = "I am out of the office until Monday.";
    for (const talk of ["Pricing is what I need.", "I need a quote.", "A demo would help.", "Send the proposal.", "Please reply with your availability.", "Please schedule a call.", "Please book a slot.", "Please resend.", "Send the brochure.", "Forward your case studies.", "Send the deck.", "I want to see how it works.", "We want to talk about this."]) {
      expect([talk, auto(`${away} ${talk}`)]).toEqual([talk, false]);
    }
  });

  it("each kind of notice cue on its own: a stated return, a return promise, no access to email, a ticket reference", () => {
    for (const text of ["I'll be back on Monday 14th.", "We will be returning on 4 January.", "I'm returning on Monday 14th.", "We are back on the 4th.", "Thanks for your email. I will reply upon my return.", "Please note I will have no access to email.", "Without access to email until further notice.", "Ticket #48213 has been opened for you.", "Your reference no. 48213 was logged."]) {
      expect([text, auto(text)]).toEqual([text, true]);
    }
  });

  it("hand-offs are a notice when a return is stated, and an answer when it is not", () => {
    for (const handOff of ["For urgent matters please call 0161 555 0100.", "Please call my colleague.", "Call me on my mobile.", "Let me know if it is urgent.", "I'll be happy to help when I return.", "Please make sure to copy my colleague Tom."]) {
      expect([handOff, auto(`I am out of the office until Monday. ${handOff}`)]).toEqual([handOff, true]);
    }
    for (const handOff of ["Call me on my mobile.", "Let me know if it is urgent.", "Feel free to get in touch."]) {
      expect([handOff, auto(`I am out of the office. ${handOff}`)]).toEqual([handOff, false]);
    }
    expect(auto("I am currently out of the office. If you need immediate assistance, please call our main line.")).toBe(true);
  });

  it("a closure is a notice when it says when it ends", () => {
    expect(auto("We are closed for the holidays and will reopen on January 2.")).toBe(true);
    expect(auto("The practice is closed over the Christmas period, reopening on 2 January.")).toBe(true);
    expect(auto("Our practice is closed for the holidays, ping me in January.")).toBe(false);
    expect(auto("We're closed until Jan 4. Stop emailing us.")).toBe(false);
  });

  it("mailbox, departure and acknowledgement notices", () => {
    for (const text of ["This mailbox is no longer monitored.", "Do not reply to this email. This mailbox is not monitored.", "Thank you for your inquiry. This inbox is unattended.", "John Smith has left the company. Please direct your enquiry to info@acme.com.", "I have left the organisation. Please contact the manager.", "I no longer work at Acme.", "Thanks for contacting us! A member of our team will get back to you within one business day.", "We have received your request and will respond within 24 hours.", "Thank you for contacting Acme Support. Your request has been received and a ticket has been created. Ticket #48213."]) {
      expect([text, auto(text)]).toEqual([text, true]);
    }
    for (const text of ["I am no longer interested, thanks.", "I no longer need this.", "I am no longer with the company, please remove me from this list.", "The person you want has left the company, try Anna.", "Thanks for your email. I've received it, will review and get back to you next week.", "This mailbox is monitored by me, call me."]) {
      expect([text, auto(text)]).toEqual([text, false]);
    }
  });

  it("someone answering for another person who is away: only in the frame of a thank-you for contacting them", () => {
    expect(auto("Thank you for contacting Dr Patel's practice. Dr Patel is on leave until 12 January. In an emergency, please call 999.")).toBe(true);
    expect(auto("Dr Patel is on leave until 12 January.")).toBe(false);
  });

  it("real replies that start by saying where the writer is stay replies when they go on to talk", () => {
    for (const text of ["I'm travelling for work this week but this looks relevant. Please send details.", "We're closed for the holidays until January 4, then I'm happy to take a look.", "I'm on leave until the 20th. After that, I'd love to see a demo.", "Out for lunch. Not interested anyway.", "I'm on holiday until the 5th, then let's schedule a call.", "Away from my desk right now. Interested though.", "I am out of the office, sorry for the delay; yes I'd like a quote.", "Hi - not at the office at the moment, but call me on 0777 and we can talk.", "Please send the proposal. I'm out until Monday.", "We are away on a team retreat next week, but let's find time after.", "I'm out of the office until Friday. Forwarding this to my colleague Dana who handles this.", "I'm on vacation, let me loop in Sarah."]) {
      expect([text, auto(text)]).toEqual([text, false]);
    }
  });

  it("and the usual notices in other shapes stay ignored", () => {
    for (const text of ["I am out of the office until Monday. I will respond to emails upon my return.", "Hello, I'm on annual leave from 14 to 18 Dec. For urgent queries contact support@acme.com", "Thank you for your message. We are currently closed and will reopen on Monday.", "I'm currently out of the office and will be back on 3 January 2027.", "Our offices are closed from 24 December until 2 January.", "Thank you for contacting Acme. This is an unmonitored mailbox.", "Hi, I am out of office till 12th. Regards", "I'm away on business until Thursday. Will reply when back.", "Ich bin vom 14.12. bis 18.12. nicht im Büro.", "Je suis en congé jusqu'au 4 janvier.", "I will respond to your email when I return on Monday.", "Out of the office, back 14/12/2026", "Taking time off until Jan 4."]) {
      expect([text, auto(text)]).toEqual([text, true]);
    }
  });

  it("is linear on hostile bodies for the new patterns", () => {
    const t0 = Date.now();
    for (let i = 0; i < 40; i++) {
      auto("I am " + "currently now still also ".repeat(30) + "out");
      auto("our team is ".repeat(60) + "out of the office");
      auto(". Hi, thanks ".repeat(50) + "Out");
      auto("we are closed ".repeat(40) + "x");
      auto("thank you for contacting " + "a. ".repeat(150) + "is on leave");
    }
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
