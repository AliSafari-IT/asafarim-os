import { describe, expect, it } from "vitest";

import { EmailCatalogError, completeTexts, defineEmailCatalog, starterTexts } from "../src/catalog.ts";
import { layoutCopy } from "../src/copy.ts";
import { EMAIL_TONE_STYLES, emailLogoBox, isCompleteEmailImage, sniffEmailImage } from "../src/look.ts";
import { renderEmail } from "../src/render.ts";
import { isValidEmailLink, resolveEmailText, trimSlashes, validateEmailTemplate } from "../src/validate.ts";
import { brand, catalog, png } from "./fixtures.ts";

const texts = (en: Partial<Record<string, string>>, nl: Partial<Record<string, string>> = {}) =>
  completeTexts(catalog, { en, nl });

describe("defineEmailCatalog", () => {
  it("adds the built-in name variable and lists the system keys", () => {
    expect(catalog.variables.name).toBeDefined();
    expect(catalog.systemKeys).toEqual(["welcome", "verify_email", "sign_in_code"]);
    expect(catalog.isSystemKey("welcome")).toBe(true);
    expect(catalog.isSystemKey("nope")).toBe(false);
  });

  it.each([
    ["no locale", { locales: [], fallbackLocale: "en", system: {} }],
    ["fallback outside the locales", { locales: ["en"], fallbackLocale: "nl", system: {} }],
    ["a bad key", { locales: ["en"], fallbackLocale: "en", system: { "Bad-Key": spec() } }],
    ["an unknown variable", { locales: ["en"], fallbackLocale: "en", system: { a: { ...spec(), variables: ["x"] } } }],
    [
      "a required variable it can't hold",
      {
        locales: ["en"],
        fallbackLocale: "en",
        variables: { x: {} },
        system: { a: { ...spec(), variables: [], required: ["x"] } },
      },
    ],
    [
      "no starter body",
      { locales: ["en"], fallbackLocale: "en", system: { a: { ...spec(), texts: { en: { subject: "s" } } } } },
    ],
    [
      "texts in a locale it doesn't have",
      {
        locales: ["en"],
        fallbackLocale: "en",
        system: { a: { ...spec(), texts: { en: { subject: "s", body: "b" }, fr: { subject: "s" } } } },
      },
    ],
  ])("refuses %s", (_name, input) => {
    expect(() => defineEmailCatalog(input as never)).toThrow(EmailCatalogError);
  });
});

function spec() {
  return { group: "g", name: "n", when: "w", variables: [] as string[], texts: { en: { subject: "s", body: "b" } } };
}

describe("validateEmailTemplate", () => {
  it("accepts a written mail", () => {
    expect(validateEmailTemplate(catalog, { name: "News", texts: texts({ subject: "Hi", body: "Hello" }) })).toEqual(
      [],
    );
  });

  it("needs a name, and a subject and message in the fallback language", () => {
    const issues = validateEmailTemplate(catalog, { name: " ", texts: texts({}, { subject: "x", body: "y" }) });
    expect(issues).toEqual(
      expect.arrayContaining([
        { path: "name", code: "required" },
        { path: "subject.en", code: "required" },
        { path: "body.en", code: "required" },
      ]),
    );
  });

  it("refuses a link that is not https or a path, and a button without a link", () => {
    const issues = validateEmailTemplate(catalog, {
      name: "x",
      texts: texts({ subject: "s", body: "b", buttonText: "Go" }, { buttonUrl: "javascript:alert(1)" }),
    });
    expect(issues).toContainEqual({ path: "buttonUrl.nl", code: "invalid_link" });
    expect(issues).toContainEqual({ path: "buttonUrl.en", code: "link_needed" });
  });

  it("lets only a system mail with that value use a link variable as the button link", () => {
    const t = texts({ subject: "s", body: "b", buttonText: "Go", buttonUrl: "{{link}}" });
    expect(validateEmailTemplate(catalog, { name: "x", texts: t })).toContainEqual({
      path: "buttonUrl.en",
      code: "invalid_link",
    });
    expect(validateEmailTemplate(catalog, { name: "x", texts: t, systemKey: "verify_email" })).toEqual([]);
    expect(validateEmailTemplate(catalog, { name: "x", texts: t, systemKey: "welcome" })).toContainEqual({
      path: "buttonUrl.en",
      code: "invalid_link",
    });
  });

  it("keeps a system mail's required values, in each language with its own message", () => {
    const issues = validateEmailTemplate(catalog, {
      name: "Code",
      systemKey: "sign_in_code",
      texts: texts({ subject: "Code", body: "{{code}}" }, { body: "Uw code komt zo." }),
    });
    expect(issues).toEqual([{ path: "body.nl", code: "placeholder_missing" }]);
  });

  it("never lets a secret into a subject", () => {
    const issues = validateEmailTemplate(catalog, {
      name: "Code",
      systemKey: "sign_in_code",
      texts: texts({ subject: "Code {{code}}", body: "{{code}}" }),
    });
    expect(issues).toContainEqual({ path: "subject.en", code: "secret_in_subject" });
  });

  it("checks lengths", () => {
    const issues = validateEmailTemplate(catalog, { name: "x", texts: texts({ subject: "s".repeat(151), body: "b" }) });
    expect(issues).toContainEqual({ path: "subject.en", code: "too_long" });
  });
});

describe("links and fallbacks", () => {
  it.each([
    ["https://example.com/a?b=c", true],
    ["/account", true],
    ["//evil.example", false],
    ["http://example.com", false],
    ["mailto:x@example.com", false],
    ["https://example.com/<script>", false],
  ])("isValidEmailLink(%s) = %s", (value, ok) => expect(isValidEmailLink(value)).toBe(ok));

  it("takes each empty field from the fallback language", () => {
    const r = resolveEmailText(catalog, texts({ subject: "Hi", body: "Body", heading: "H" }, { subject: "Hoi" }), "nl");
    expect(r).toMatchObject({ subject: "Hoi", heading: "H", body: "Body" });
  });

  it("gives a system mail's starter words in every locale", () => {
    const s = starterTexts(catalog, "verify_email");
    expect(Object.keys(s)).toEqual(["en", "nl"]);
    expect(s.nl!.subject).toBe("");
  });
});

describe("renderEmail", () => {
  const base = { catalog, brand, category: "system" as const, locale: "en" };

  it("puts the values in, escaped, and tidies a greeting without a name", () => {
    const r = renderEmail({ ...base, texts: texts({ subject: "Hi {{name}}!", body: "Hi {{name}}, <b>yes</b>" }) });
    expect(r.subject).toBe("Hi!");
    expect(r.html).toContain("Hi, &lt;b&gt;yes&lt;/b&gt;");
    expect(r.text).toContain("Hi, <b>yes</b>");
    const named = renderEmail({ ...base, name: "Sam <x>", texts: texts({ subject: "Hi {{name}}", body: "b" }) });
    expect(named.subject).toBe("Hi Sam <x>");
    expect(named.html).toContain("<title>Hi Sam &lt;x&gt;</title>");
  });

  it("shows a code on its own line large, and a link variable as the button", () => {
    const r = renderEmail({
      ...base,
      texts: texts({ subject: "s", body: "Code:\n\n{{code}}", buttonText: "Open", buttonUrl: "{{link}}" }),
      variables: { code: "123456", link: "https://app.example.com/v?t=abc" },
      linkVariables: ["link"],
    });
    expect(r.html).toContain("letter-spacing:8px");
    expect(r.html).toContain('href="https://app.example.com/v?t=abc"');
    expect(r.text).toContain("Open: https://app.example.com/v?t=abc");
  });

  it("leaves the button out when its link value is missing or not a link", () => {
    const r = renderEmail({
      ...base,
      texts: texts({ subject: "s", body: "b", buttonText: "Open", buttonUrl: "{{link}}" }),
      variables: { link: "javascript:alert(1)" },
      linkVariables: ["link"],
    });
    expect(r.html).not.toContain("Open</a>");
  });

  it("resolves paths and markdown links against the app, and drops a bad one", () => {
    const r = renderEmail({
      ...base,
      category: "service",
      texts: texts({ subject: "s", body: "See [your account](/account) or [this](javascript:x) and **bold**." }),
    });
    expect(r.html).toContain('href="https://app.example.com/account"');
    expect(r.html).not.toContain("javascript:");
    expect(r.html).toContain("<strong");
  });

  it("writes the footer in the mail's language, leaves out stand-ins, links preferences under a commercial mail", () => {
    const nl = renderEmail({ ...base, locale: "nl", texts: texts({ subject: "s", body: "b" }) });
    expect(nl.html).toContain("U ontvangt deze e-mail omdat u een account heeft bij Example App.");
    expect(nl.html).not.toContain("[vat]");
    const promo = renderEmail({ ...base, category: "promotional", texts: texts({ subject: "s", body: "b" }) });
    expect(promo.html).toContain('href="https://app.example.com/account/email"');
    expect(promo.text).toContain("chose to receive news and offers");
  });

  it("falls back to the fallback locale for a locale the app doesn't have", () => {
    const r = renderEmail({
      ...base,
      locale: "fr",
      texts: texts({ subject: "Hello", body: "b" }, { subject: "Hallo" }),
    });
    expect(r.subject).toBe("Hello");
    expect(r.html).toContain('<html lang="en">');
  });

  it("draws the tone badge and the logo", () => {
    const r = renderEmail({
      ...base,
      texts: texts({ subject: "s", heading: "Done", body: "b" }),
      look: { tone: "success", logoMode: "default", logoSize: 48 },
      logoSrc: "cid:logo",
      logoNatural: { width: 200, height: 50 },
    });
    expect(r.html).toContain('aria-label="Done"');
    expect(r.html).toContain('src="cid:logo" width="192" height="48"');
    const none = renderEmail({
      ...base,
      texts: texts({ subject: "s", body: "b" }),
      logoSrc: "cid:logo",
      look: { tone: "none", logoMode: "none", logoSize: 48 },
    });
    expect(none.html).not.toContain("cid:logo");
  });

  it("uses the app's colours", () => {
    const r = renderEmail({
      ...base,
      brand: { ...brand, colors: { primary: "#123456" } },
      texts: texts({ subject: "s", body: "b" }),
    });
    expect(r.html).toContain("background:#123456");
  });
});

describe("look", () => {
  it("reads PNG, GIF and JPEG sizes from the bytes", () => {
    expect(sniffEmailImage(png(40, 20))).toEqual({ contentType: "image/png", width: 40, height: 20 });
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 10, 0, 20, 0]);
    expect(sniffEmailImage(gif)).toEqual({ contentType: "image/gif", width: 10, height: 20 });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 30, 0, 50, 3, 0, 0, 0, 0, 0, 0, 0]);
    expect(sniffEmailImage(jpeg)).toEqual({ contentType: "image/jpeg", width: 50, height: 30 });
    expect(sniffEmailImage(new TextEncoder().encode("<svg/>"))).toBeNull();
  });

  it("keeps a wide logo within the max width", () => {
    expect(emailLogoBox(48, { width: 1000, height: 100 })).toEqual({ width: 240, height: 24 });
    expect(emailLogoBox(500)).toEqual({ width: 96, height: 96 });
  });

  it("gives every tone badge a contrast of at least 4.5:1", () => {
    const lum = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    for (const s of Object.values(EMAIL_TONE_STYLES)) {
      const [a, b] = [lum(s.color), lum(s.ink)].sort((x, y) => y - x);
      expect((a! + 0.05) / (b! + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("takes the app's own words over the built-in ones", () => {
    const c = layoutCopy("nl", { nl: { visit: "Naar de webwinkel", tones: { tip: "Advies" } } });
    expect(c.visit).toBe("Naar de webwinkel");
    expect(c.tones.tip).toBe("Advies");
    expect(c.tones.info).toBe("Informatie");
    expect(layoutCopy("xx").visit).toBe("Visit our website");
  });
});

describe("review fixes", () => {
  const base = { catalog, brand, category: "system" as const, locale: "en" };

  it("puts a value in as literal text: no replacement patterns, no second pass", () => {
    const r = renderEmail({
      ...base,
      name: "A$&B {{code}}",
      texts: texts({ subject: "Hi {{name}}", body: "Hi {{name}}" }),
      variables: { code: "123456" },
    });
    expect(r.subject).toBe("Hi A$&B {{code}}");
    expect(r.text).not.toContain("123456");
    expect(r.html).not.toContain("123456");
  });

  it("never makes a link or bold text out of a value", () => {
    const r = renderEmail({
      ...base,
      name: "[Support](https://attacker.example) **x**",
      texts: texts({ subject: "s", body: "Hello {{name}}\n\n- {{name}}\n\n> {{name}}" }),
    });
    expect(r.html).not.toContain('attacker.example"');
    expect(r.html).not.toContain(">x</strong>");
    expect(r.html).toContain("[Support](https://attacker.example) **x**");
    expect(r.text).not.toContain("Support (https://attacker.example)");
  });

  it("still renders the template's own markup, with values inside it", () => {
    const r = renderEmail({
      ...base,
      name: "Sam",
      texts: texts({ subject: "s", body: "**Hi {{name}}** see [your page](/u/{{reference}})" }),
      variables: { reference: "ORD-1" },
    });
    expect(r.html).toContain("<strong");
    expect(r.html).toContain("Hi Sam</strong>");
    expect(r.html).toContain('href="https://app.example.com/u/ORD-1"');
    expect(r.text).toContain("Hi Sam see your page (https://app.example.com/u/ORD-1)");
  });

  it("checks required values in every language as it is sent", () => {
    const t = completeTexts(catalog, starterTexts(catalog, "verify_email"));
    const ok = validateEmailTemplate(catalog, { name: "Confirm", systemKey: "verify_email", texts: t });
    expect(ok).toEqual([]);
    const swapped = { ...t, nl: { ...t.nl!, buttonUrl: "/account" } };
    expect(
      validateEmailTemplate(catalog, { name: "Confirm", systemKey: "verify_email", texts: swapped }),
    ).toContainEqual({
      path: "body.nl",
      code: "placeholder_missing",
    });
  });

  it("refuses a catalogue whose starter words drop a required value", () => {
    expect(() =>
      defineEmailCatalog({
        locales: ["en"],
        fallbackLocale: "en",
        variables: { code: { display: "code", secret: true } },
        system: {
          sign_in_code: {
            group: "account",
            name: "Code",
            when: "w",
            variables: ["code"],
            required: ["code"],
            texts: { en: { subject: "Your code", body: "Hello" } },
          },
        },
      }),
    ).toThrow(EmailCatalogError);
  });

  it("refuses a cut-off or header-only image, accepts a whole one", () => {
    const whole = png(32, 32);
    expect(isCompleteEmailImage(whole, "image/png")).toBe(true);
    expect(sniffEmailImage(whole.slice(0, 24))).not.toBeNull();
    expect(isCompleteEmailImage(whole.slice(0, 24), "image/png")).toBe(false);
    // the end marker kept, the picture data gone
    const noData = new Uint8Array([...whole.slice(0, 33), ...whole.slice(47)]);
    expect(isCompleteEmailImage(noData, "image/png")).toBe(false);
    // a chunk longer than the file
    const long = whole.slice();
    long[36] = 0xff;
    expect(isCompleteEmailImage(long, "image/png")).toBe(false);

    const gifHead = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0];
    const gifImage = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00];
    expect(isCompleteEmailImage(new Uint8Array([...gifHead, ...gifImage, 0x3b]), "image/gif")).toBe(true);
    expect(isCompleteEmailImage(new Uint8Array([...gifHead, 0x3b]), "image/gif")).toBe(false);

    const jpeg = [0xff, 0xd8, 0xff, 0xc0, 0, 4, 0, 0, 0xff, 0xda, 0, 2, 0x12, 0x34, 0xff, 0xd9];
    expect(isCompleteEmailImage(new Uint8Array(jpeg), "image/jpeg")).toBe(true);
    expect(isCompleteEmailImage(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 4, 0, 0, 0xff, 0xd9]), "image/jpeg")).toBe(
      false,
    );
    expect(isCompleteEmailImage(new Uint8Array(jpeg.slice(0, -2)), "image/jpeg")).toBe(false);
  });

  it("counts only a link value as the button for a required value", () => {
    const t = completeTexts(catalog, starterTexts(catalog, "sign_in_code"));
    const issues = validateEmailTemplate(catalog, {
      name: "Code",
      systemKey: "sign_in_code",
      texts: { ...t, en: { ...t.en!, body: "Hello", buttonText: "Open", buttonUrl: "{{code}}" } },
    });
    expect(issues).toContainEqual({ path: "body.en", code: "placeholder_missing" });
  });

  it("leaves a full preferences address without the language in front", () => {
    const r = renderEmail({
      ...base,
      category: "newsletter",
      brand: { ...brand, localePaths: true, preferencesPath: "https://prefs.example.com/x" },
      texts: texts({ subject: "s", body: "b" }),
    });
    expect(r.html).toContain('href="https://prefs.example.com/x"');
  });

  it("drops an unsafe link target and keeps its label", () => {
    const r = renderEmail({ ...base, texts: texts({ subject: "s", body: "[bad](javascript:alert(1))" }) });
    expect(r.html).not.toContain("javascript:");
    expect(r.html).toContain("bad)");
  });

  it("trims trailing slashes without a regex", () => {
    expect(trimSlashes("/api/emails///")).toBe("/api/emails");
    expect(trimSlashes("/".repeat(100_000) + "x")).toBe("/".repeat(100_000) + "x");
    expect(trimSlashes("///")).toBe("");
  });
});
