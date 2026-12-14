import { logIds, logSafe, redactEmails } from "../lemlistLogSafe";

describe("logSafe: a value from outside, as one short printable log token", () => {
  it("no line break or other control character survives, so a value cannot forge a log line", () => {
    for (const evil of ["a\nb", "a\r\nb", "a\u2028b", "a\u2029b", "a\u0085b", "a\u0000b", "a\u001b[31mb", "a\tb", "a\u007fb"]) {
      const out = logSafe(evil);
      expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
      expect(out.replace(/\s+/g, " ")).toMatch(/^a.{0,10}b$/);
    }
    expect(logSafe("cam_x\n[LemlistWebhook] type=emailsReplied ignored=none event=FORGED")).not.toContain("\n");
  });

  it("text-direction overrides and zero-width characters are dropped to a space", () => {
    expect(logSafe("ab\u202ecd")).toBe("ab cd");
    expect(logSafe("a\u200bb")).toBe("a b");
    expect(logSafe("\ufeffabc")).toBe("abc");
  });

  it("is cut at 80 characters by default, or the given maximum, and trimmed", () => {
    expect(logSafe("x".repeat(500))).toHaveLength(80);
    expect(logSafe("x".repeat(500), 10)).toBe("xxxxxxxxxx");
    expect(logSafe("   padded   ")).toBe("padded");
    expect(logSafe("a    b")).toBe("a b");
  });

  it("turns anything else into text, and nothing into an empty string", () => {
    expect(logSafe(undefined)).toBe("");
    expect(logSafe(null)).toBe("");
    expect(logSafe(42)).toBe("42");
    expect(logSafe({ toString: () => "obj\nect" })).toBe("obj ect");
  });

  it("logIds joins safe ids with commas, and says '-' for none", () => {
    expect(logIds(["cam_a", "cam_b\nforged"])).toBe("cam_a,cam_b forged");
    expect(logIds([])).toBe("-");
    expect(logIds([undefined, "", "  "])).toBe("-");
  });
});

describe("redactEmails: no address in a log line, however it is written", () => {
  it.each([
    ["ann@x.com", "[email]"],
    ["ann@münchen.de", "[email]"],
    ["ann%40m%C3%BCnchen.de", "[email]"],
    ["o'brien@x.com", "[email]"],
    ["o'brien%40x.com", "[email]"],
    ["jöhn.døe+tag@exämple.рф", "[email]"],
    ["ann%2540x.com", "[email]"],
    ["ann@localhost", "[email]"],
    ["li2@163.com", "[email]"],
    ["Lemlist GET /leads/ann%40x.com failed (500)", "Lemlist GET /leads/[email] failed (500)"],
    ["GET /leads/o'brien@x.com?version=v2 failed", "GET /leads/[email]?version=v2 failed"],
    ['no lead "ann@x.com", <bob@y.org> or (c@z.io); try again', 'no lead "[email]", <[email]> or ([email]); try again'],
  ])("%s", (input, expected) => {
    expect(redactEmails(input)).toBe(expected);
  });

  it("leaves text with no address as it is, and does nothing the second time", () => {
    for (const plain of ["Lemlist GET /campaigns/cam_abc123 failed (404): Campaign not found", "50% off @ 5pm", "", "a%4 0b"]) expect(redactEmails(plain)).toBe(plain);
    expect(redactEmails(redactEmails("to ann@x.com now"))).toBe("to [email] now");
  });

  it("stays fast on a very long run with no address in it", () => {
    const t0 = Date.now();
    expect(redactEmails("a".repeat(500_000))).toHaveLength(500_000);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
