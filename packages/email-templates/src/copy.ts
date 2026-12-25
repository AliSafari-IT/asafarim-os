/**
 * The words the layout itself writes (footer, tone badges), in the languages the package knows. An app with another
 * language, or other words (a shop says "Visit the webshop"), gives them in `EmailBrand.copy`.
 */
import type { EmailTone } from "./look.ts";

export interface EmailLayoutCopy {
  /** Footer of a mail to someone with an account. */
  readonly account: (app: string) => string;
  /** Footer of a mail to an address given to the app (no account needed). */
  readonly address: (app: string) => string;
  /** Footer of a commercial mail. */
  readonly marketing: (app: string) => string;
  /** The link to the e-mail preferences, under a commercial mail. */
  readonly preferences: string;
  /** The link to the app's home page. */
  readonly visit: string;
  /** The word before a VAT number. */
  readonly vat: string;
  /** What a screen reader says for each tone badge. */
  readonly tones: Readonly<Record<Exclude<EmailTone, "none">, string>>;
}

export const BUILT_IN_COPY: Readonly<Record<string, EmailLayoutCopy>> = {
  en: {
    account: (app) => `You receive this e-mail because you have an account with ${app}.`,
    address: (app) => `You receive this e-mail because this address was given to ${app}.`,
    marketing: (app) => `You receive this e-mail because you chose to receive news and offers from ${app}.`,
    preferences: "Change your e-mail preferences or unsubscribe",
    visit: "Visit our website",
    vat: "VAT",
    tones: {
      info: "Information",
      success: "Done",
      tip: "Tip",
      offer: "Offer",
      warning: "Warning",
      danger: "Important",
      failure: "Failed",
    },
  },
  nl: {
    account: (app) => `U ontvangt deze e-mail omdat u een account heeft bij ${app}.`,
    address: (app) => `U ontvangt deze e-mail omdat dit e-mailadres werd opgegeven bij ${app}.`,
    marketing: (app) => `U ontvangt deze e-mail omdat u heeft gekozen voor nieuws en aanbiedingen van ${app}.`,
    preferences: "E-mailvoorkeuren wijzigen of uitschrijven",
    visit: "Naar de website",
    vat: "Btw",
    tones: {
      info: "Informatie",
      success: "Gelukt",
      tip: "Tip",
      offer: "Aanbieding",
      warning: "Let op",
      danger: "Belangrijk",
      failure: "Niet gelukt",
    },
  },
  fr: {
    account: (app) => `Vous recevez cet e-mail parce que vous avez un compte chez ${app}.`,
    address: (app) => `Vous recevez cet e-mail parce que cette adresse a été indiquée chez ${app}.`,
    marketing: (app) =>
      `Vous recevez cet e-mail parce que vous avez choisi de recevoir les nouvelles et offres de ${app}.`,
    preferences: "Modifier vos préférences ou vous désinscrire",
    visit: "Vers le site",
    vat: "TVA",
    tones: {
      info: "Information",
      success: "Réussi",
      tip: "Conseil",
      offer: "Offre",
      warning: "Attention",
      danger: "Important",
      failure: "Échec",
    },
  },
  de: {
    account: (app) => `Sie erhalten diese E-Mail, weil Sie ein Konto bei ${app} haben.`,
    address: (app) => `Sie erhalten diese E-Mail, weil diese Adresse bei ${app} angegeben wurde.`,
    marketing: (app) => `Sie erhalten diese E-Mail, weil Sie Neuigkeiten und Angebote von ${app} erhalten möchten.`,
    preferences: "E-Mail-Einstellungen ändern oder abmelden",
    visit: "Zur Website",
    vat: "MwSt.",
    tones: {
      info: "Information",
      success: "Erfolgreich",
      tip: "Tipp",
      offer: "Angebot",
      warning: "Achtung",
      danger: "Wichtig",
      failure: "Fehlgeschlagen",
    },
  },
};

/** An app's own layout words for one locale: any of them, tone labels one by one. */
export type EmailLayoutCopyOverride = Partial<Omit<EmailLayoutCopy, "tones">> & {
  readonly tones?: Partial<EmailLayoutCopy["tones"]>;
};

/** The layout's words for a locale: the app's own over the built-in ones; English for a locale the package lacks. */
export function layoutCopy(
  locale: string,
  overrides?: Readonly<Record<string, EmailLayoutCopyOverride>>,
): EmailLayoutCopy {
  const base = BUILT_IN_COPY[locale] ?? BUILT_IN_COPY.en!;
  const own = overrides?.[locale];
  if (!own) return base;
  return { ...base, ...own, tones: { ...base.tones, ...(own.tones ?? {}) } };
}
