import { isLemlistLeadField, LEMLIST_LEAD_FIELDS, readSequenceVariables } from "../lemlistSequenceVariables";

const steps = (...pairs: Array<[string | undefined, string | undefined]>) => pairs.map(([subject, message]) => ({ subject, message }));

describe("readSequenceVariables: what a campaign's emails need from a contact", () => {
  it("reads {{variable}} from every step's subject and message, once each, and lists the lead fields it needs in a fixed order", () => {
    const v = readSequenceVariables(steps(
      ["Quick question, {{firstName}}", "<p>Hi {{firstName}},</p><p>I saw {{companyName}} hiring. {{companyName}} again.</p>"],
      [undefined, "<p>{{ jobTitle }} at {{companyName}}: still interested, {{firstName}}?</p>"],
      ["Re: {{lastName}}", undefined],
    ));
    expect(v.used.sort()).toEqual(["companyName", "firstName", "jobTitle", "lastName"]);
    expect(v.required).toEqual(["firstName", "lastName", "companyName", "jobTitle"]); // LEMLIST_LEAD_FIELDS order, not the order of use
    expect(v.unchecked).toEqual([]);
    expect(v.nearMisses).toEqual([]);
  });

  it("knows exactly the fields AgentWeb sends", () => {
    expect([...LEMLIST_LEAD_FIELDS]).toEqual(["firstName", "lastName", "companyName", "jobTitle", "phone", "linkedinUrl", "companyDomain"]);
    expect(isLemlistLeadField("firstName")).toBe(true);
    for (const no of ["email", "FirstName", "icebreaker", "", 5, undefined]) expect(isLemlistLeadField(no)).toBe(false);
  });

  it("a variable with a fallback does not make the field required (the fallback renders when it is empty), but is still listed as used", () => {
    const v = readSequenceVariables(steps(["Hello {{firstName|there}}", "<p>{{ companyName | your team }}</p> {{jobTitle}}"]));
    expect(v.required).toEqual(["jobTitle"]);
    expect(v.used.sort()).toEqual(["companyName", "firstName", "jobTitle"]);
  });

  it("names it cannot check are warned about, not required: custom variables and anything Lemlist fills itself", () => {
    const v = readSequenceVariables(steps(["{{icebreaker}}", "<p>{{sendersFirstName}} and {{unsubscribe}}, hi {{firstName}}</p>"]));
    expect(v.required).toEqual(["firstName"]);
    expect(v.unchecked.sort()).toEqual(["icebreaker", "sendersFirstName", "unsubscribe"]);
  });

  it("the same name in another case is a probable typo (Lemlist may render it empty), never a requirement", () => {
    const v = readSequenceVariables(steps(["Hi {{firstname}} / {{FirstName}}", "{{COMPANYNAME}}"]));
    expect(v.nearMisses.sort()).toEqual(["COMPANYNAME", "FirstName", "firstname"]);
    expect(v.required).toEqual([]);
    expect(v.unchecked).toEqual([]);
  });

  it("{{email}} is sent for every contact: used, never required of one, never reported as unknown; another case of it is a probable typo", () => {
    expect(readSequenceVariables(steps(["{{email}}", "<p>We wrote to {{ email }}</p>"]))).toEqual({ used: ["email"], required: [], unchecked: [], nearMisses: [] });
    expect(readSequenceVariables(steps(["{{Email}}", undefined]))).toMatchObject({ unchecked: [], nearMisses: ["Email"] });
  });

  it("block helpers, comments, partials and things that are not names are not variables", () => {
    const v = readSequenceVariables(steps([undefined, "{{#if firstName}}x{{/if}} {{else}} {{! a comment }} {{> partial}} {{^none}} {{ 1 + 2 }} {{a b}} {{}} {{@index}}"]));
    expect(v.used).toEqual([]);
    expect(v.required).toEqual([]);
  });

  it("steps with no text (a LinkedIn visit, a call) and empty input need nothing; braces that never close are ignored; a hostile body is read in linear time", () => {
    expect(readSequenceVariables([])).toEqual({ used: [], required: [], unchecked: [], nearMisses: [] });
    expect(readSequenceVariables(steps([undefined, undefined], ["", ""]))).toEqual({ used: [], required: [], unchecked: [], nearMisses: [] });
    expect(readSequenceVariables(steps(["{{firstName", "firstName}} {{{"]))).toEqual({ used: [], required: [], unchecked: [], nearMisses: [] });
    const t0 = Date.now();
    readSequenceVariables(steps(["{{".repeat(100_000), `{{${"a".repeat(100_000)}`]));
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("whitespace inside the braces is allowed, and triple braces still name the variable", () => {
    expect(readSequenceVariables(steps(["{{   firstName   }}", "{{{companyName}}}"])).required).toEqual(["firstName", "companyName"]);
  });

  describe("a variable guarded by itself cannot leave a gap", () => {
    const required = (message: string) => readSequenceVariables([{ message }]).required;

    it.each([
      "{{#if firstName}}Hi {{firstName}},{{else}}Hi there,{{/if}}",
      "{{#if firstName}}Hi {{firstName}},{{/if}}",
      "{% if firstName %}Hi {{firstName}},{% endif %}",
      "{%- if firstName -%}Hi {{ firstName }},{%- else -%}Hello,{%- endif -%}",
      '{% if firstName != "" %}Hi {{firstName}}{% endif %}',
      "{% if firstName != blank %}Hi {{firstName}}{% endif %}",
      "{{#unless firstName}}Hi there{{else}}Hi {{firstName}}{{/unless}}",
      "{% unless firstName %}Hi there{% else %}Hi {{firstName}}{% endunless %}",
      "{% if companyName %}{% if firstName %}{{firstName}} at {{companyName}}{% endif %}{% endif %}",
      "{% if lastName %}x{% elsif firstName %}{{firstName}}{% else %}there{% endif %}",
      "Hi {{firstName|there}}",
      'Hi {{ firstName | default: "y" }}',
    ])("%s requires nothing", message => {
      expect(required(message)).toEqual([]);
      expect(readSequenceVariables([{ message }]).used).toContain("firstName");
    });

    it.each([
      ["outside the block as well", "{% if firstName %}Hi {{firstName}}{% endif %} Bye {{firstName}}"],
      ["in the else branch of its own if", "{% if firstName %}x{% else %}Hi {{firstName}}{% endif %}"],
      ["in the else branch, Handlebars", "{{#if firstName}}x{{else}}{{firstName}}{{/if}}"],
      ["in the first branch of its own unless", "{% unless firstName %}{{firstName}}{% endunless %}"],
      ["guarded by another variable", "{% if companyName %}{{firstName}}{% endif %}"],
      ["guarded by either of two", "{% if firstName or companyName %}{{firstName}}{% endif %}"],
      ["an 'or' beside an 'and'", "{% if companyName or lastName and firstName %}{{firstName}}{% endif %}"],
      ["compared with a value", '{% if firstName == "Bob" %}{{firstName}}{% endif %}'],
      ["a block never closed", "{% if firstName %}{{firstName}}"],
      ["a close of the wrong kind", "{% if firstName %}{{firstName}}{% endunless %}"],
      ["after an elsif for another variable", "{% if firstName %}x{% elsif lastName %}{{firstName}}{% endif %}"],
    ])("%s: still required", (_why, message) => {
      expect(required(message)).toContain("firstName");
    });

    it("a block of one step's message does not guard the subject or another step", () => {
      expect(readSequenceVariables([{ subject: "{{firstName}}", message: "{% if firstName %}{{firstName}}{% endif %}" }]).required).toEqual(["firstName"]);
      expect(readSequenceVariables([{ message: "{% if firstName %}" }, { message: "{{firstName}}{% endif %}" }]).required).toEqual(["firstName"]);
    });

    it("both is guarded by 'and'; the other variables inside a block are still checked", () => {
      expect(required("{% if firstName and lastName %}{{firstName}} {{lastName}}{% endif %}")).toEqual([]);
      expect(required("{% if companyName %}{{companyName}} is hiring a {{jobTitle}}{% endif %}")).toEqual(["jobTitle"]);
    });

    it("a custom variable or a misspelling that cannot leave a gap is not reported; the same one bare is", () => {
      const safe = readSequenceVariables([{ message: "{% if icebreaker %}{{icebreaker}}{% endif %} {{ps|bye}} {{firstname|there}}" }]);
      expect(safe).toMatchObject({ required: [], unchecked: [], nearMisses: [] });
      expect(safe.used.sort()).toEqual(["firstname", "icebreaker", "ps"]);
      expect(readSequenceVariables([{ message: "{% if icebreaker %}x{% endif %} {{icebreaker}} {{firstname}}" }])).toMatchObject({ unchecked: ["icebreaker"], nearMisses: ["firstname"] });
    });

    it("thousands of nested or unclosed blocks are read quickly", () => {
      const t0 = Date.now();
      readSequenceVariables([{ message: "{% if a %}".repeat(5_000) + "{{a}}".repeat(5_000) + "{% endif %}".repeat(5_000) }, { message: "{%".repeat(100_000) }]);
      expect(Date.now() - t0).toBeLessThan(500);
    });
  });
});

describe("variables Lemlist documents that it fills in itself", () => {
  // help.lemlist.com, "Set up your email signature" and "How to use variables to personalize emails" (the sender variables are a fixed list).
  const FILLED = ["signature", "sender.name", "sender.firstName", "sender.lastName", "sender.jobTitle", "sender.customLink", "sender.phone", "sender.mobile", "sender.contactEmail"];

  it("are listed as used, but are neither required of a contact nor reported as unchecked or misspelled", () => {
    const vars = readSequenceVariables([{ subject: "From {{sender.firstName}}", message: FILLED.map(n => `{{${n}}}`).join(" ") }]);
    expect(vars.used.sort()).toEqual([...FILLED].sort());
    expect(vars).toMatchObject({ required: [], unchecked: [], nearMisses: [] });
  });

  // Seen live 2026-12-14: with "Add an unsubscribe link to new emails" on, Lemlist itself appends <a href="{{unsubscribeUrl}}">unsubscribe</a> to every step.
  it("includes the unsubscribe link Lemlist writes into the email itself", () => {
    const vars = readSequenceVariables([{ message: 'Hi {{firstName}},<br><br>Thanks<div><a href="{{unsubscribeUrl}}">unsubscribe</a></div>' }]);
    expect(vars).toMatchObject({ required: ["firstName"], unchecked: [], nearMisses: [] });
  });

  it("only the exact documented names: anything else is still reported", () => {
    const vars = readSequenceVariables([{ message: "{{Signature}} {{sender}} {{sender.nickname}} {{Sender.name}} {{senderName}} {{icebreaker}}" }]);
    expect(vars.unchecked).toEqual(["Signature", "sender", "sender.nickname", "Sender.name", "senderName", "icebreaker"]);
  });
});
