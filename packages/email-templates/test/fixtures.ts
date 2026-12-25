import { defineEmailCatalog } from "../src/catalog.ts";
import type { EmailBrand } from "../src/render.ts";

export const catalog = defineEmailCatalog({
  locales: ["en", "nl"],
  fallbackLocale: "en",
  variables: {
    link: { link: true, secret: true, description: "The confirmation link" },
    code: { display: "code", secret: true },
    reference: { sample: "ORD-1" },
  },
  system: {
    welcome: {
      group: "account",
      name: "Welcome",
      when: "Right after a new account is created.",
      variables: ["name"],
      tone: "success",
      texts: {
        en: { subject: "Welcome, {{name}}", heading: "Welcome", body: "Hi {{name}},\n\nGood to have you." },
        nl: { subject: "Welkom, {{name}}", body: "Dag {{name}},\n\nFijn dat u er bent." },
      },
    },
    verify_email: {
      group: "account",
      name: "Confirm e-mail address",
      when: "After sign-up.",
      variables: ["name", "link"],
      required: ["link"],
      canSwitchOff: false,
      texts: {
        en: { subject: "Confirm your address", body: "Click below.", buttonText: "Confirm", buttonUrl: "{{link}}" },
      },
    },
    sign_in_code: {
      group: "account",
      name: "Sign-in code",
      when: "When someone signs in.",
      variables: ["code"],
      required: ["code"],
      canSwitchOff: false,
      reason: "address",
      texts: { en: { subject: "Your code", body: "Your code:\n\n{{code}}\n\nIt is valid for 10 minutes." } },
    },
  },
});

/** A PNG's chunk structure: signature, `IHDR` (the sizes), one `IDAT`, `IEND` (CRCs are not read). */
export function png(width = 32, height = 32): Uint8Array {
  const b = new Uint8Array(8 + 25 + 14 + 12);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  b.set([0, 0, 0, 2, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c], 33); // IDAT, 2 bytes of data
  b.set([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], 47);
  return b;
}

export const brand: EmailBrand = {
  name: "Example App",
  homeUrl: "https://app.example.com",
  preferencesPath: "/account/email",
  footer: { city: "Brussels", vatNumber: "[vat]" },
  logo: { contentType: "image/png", base64: Buffer.from(png()).toString("base64"), width: 32, height: 32 },
};
