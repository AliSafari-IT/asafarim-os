/**
 * An app's e-mail catalogue: its languages, the values its mails may hold (`{{name}}`, `{{link}}`…) and its
 * automatic (system) mails. Each system mail has a fixed key the app sends it by (`welcome`, `verify_email`), the
 * values it may use, the ones it can never go without and its starter words, which the reader gets until someone
 * changes them in the app's admin area. Pure data and rules: no database, no I/O.
 *
 *   export const catalog = defineEmailCatalog({
 *     locales: ["en", "nl"], fallbackLocale: "en",
 *     variables: { link: { link: true, secret: true }, code: { display: "code", secret: true } },
 *     system: {
 *       welcome: { group: "account", name: "Welcome", when: "Right after sign-up.", variables: ["name"],
 *                  texts: { en: { subject: "Welcome, {{name}}", body: "…" } } },
 *     },
 *   });
 */
import type { EmailTone } from "./look.ts";
import { validateEmailTemplate } from "./validate.ts";

/** The words of one language. Every field is plain text; the body has a tiny markup (see `renderEmail`). */
export interface EmailLocaleText {
  readonly subject: string;
  /** The grey line an inbox shows after the subject; never shown in the mail itself. */
  readonly preheader: string;
  readonly heading: string;
  /**
   * The message. A blank line starts a new paragraph; lines starting with `- ` make a list, lines starting with `> `
   * a note; `**bold**`; `[label](https://…)` or `[label](/path)` for a link. `{{name}}` is the reader's name.
   */
  readonly body: string;
  readonly buttonText: string;
  /** `https://…`, a path (`/account`) resolved against the app's address, a link value (`{{link}}`), or "". */
  readonly buttonUrl: string;
}

export const EMAIL_TEXT_FIELDS = ["subject", "preheader", "heading", "body", "buttonText", "buttonUrl"] as const;

/** The texts of a template, by locale. */
export type EmailTexts = Readonly<Record<string, EmailLocaleText>>;

export const emptyEmailText = (): EmailLocaleText => ({
  subject: "",
  preheader: "",
  heading: "",
  body: "",
  buttonText: "",
  buttonUrl: "",
});

/** The kinds of template. `system` is the automatic mails of the catalogue; the others are written in the admin area. */
export const EMAIL_CATEGORIES = ["system", "service", "promotional", "newsletter"] as const;
export type EmailCategory = (typeof EMAIL_CATEGORIES)[number];
export const isEmailCategory = (value: unknown): value is EmailCategory =>
  typeof value === "string" && (EMAIL_CATEGORIES as readonly string[]).includes(value);

/** Commercial mails: they need the reader's consent, and their footer says how to unsubscribe. */
export const MARKETING_CATEGORIES: readonly EmailCategory[] = ["promotional", "newsletter"];
export const needsMarketingConsent = (category: EmailCategory): boolean => MARKETING_CATEGORIES.includes(category);

export interface EmailVariableSpec {
  /** What it holds, for the people writing mails (shown in the editor). */
  readonly description?: string;
  /** A link the app made: it may be a button's link (`buttonUrl: "{{link}}"`); without a value the button is left out. */
  readonly link?: boolean;
  /** Never in a subject (a code or a sign-in link would show in every inbox list and notification). */
  readonly secret?: boolean;
  /** `code`: on a paragraph of its own it is shown large (a sign-in code). */
  readonly display?: "code";
  /** A value for the preview. */
  readonly sample?: string;
}

export interface SystemEmailSpec<V extends string = string> {
  /** A heading in the admin list (`account`, `orders`). */
  readonly group: string;
  /** The name people see in the admin area. */
  readonly name: string;
  /** When the app sends it, for the people editing it. */
  readonly when: string;
  /** The values it may hold, beyond `{{name}}` (another `{{…}}` stays as typed). */
  readonly variables: readonly (V | "name")[];
  /** The values every language must keep: a mail without its code or link is useless. Default none. */
  readonly required?: readonly (V | "name")[];
  /** Whether it may be switched off in the admin area. Default true; false for security mails. */
  readonly canSwitchOff?: boolean;
  /** The starter tone. Default `none`. */
  readonly tone?: EmailTone;
  /** Why the reader gets it, in the footer: they have an account (default), or this address was given (`address`). */
  readonly reason?: "account" | "address";
  /** The starter words, by locale; a missing locale (or field) falls back to the fallback locale's. */
  readonly texts: Readonly<Record<string, Partial<EmailLocaleText>>>;
}

export interface EmailCatalogInput<K extends string, V extends string> {
  /** The languages mails are written in; the first is shown first in the editor. */
  readonly locales: readonly string[];
  /** The language a missing text comes from; one of `locales`. Its subject and body are required. */
  readonly fallbackLocale: string;
  /** The values beyond `name` (always there: the reader's name). */
  readonly variables?: Readonly<Record<V, EmailVariableSpec>>;
  readonly system: Readonly<Record<K, SystemEmailSpec<NoInfer<V>>>>;
}

export interface EmailCatalog<K extends string = string, V extends string = string> {
  readonly locales: readonly string[];
  readonly fallbackLocale: string;
  /** Every variable, `name` included. */
  readonly variables: Readonly<Record<string, EmailVariableSpec>>;
  readonly system: Readonly<Record<K, SystemEmailSpec<V>>>;
  readonly systemKeys: readonly K[];
  isSystemKey(value: string): value is K;
}

export class EmailCatalogError extends Error {
  constructor(message: string) {
    super(`email catalog: ${message}`);
    this.name = "EmailCatalogError";
  }
}

const KEY = /^[a-z][a-z0-9_]{0,63}$/;
const LOCALE = /^[a-z]{2,3}(-[A-Z]{2})?$/;

/** Checks and freezes an app's catalogue. Throws `EmailCatalogError` on a mistake, so the app fails at start. */
export function defineEmailCatalog<K extends string, V extends string = never>(
  input: EmailCatalogInput<K, V>,
): EmailCatalog<K, V> {
  const locales = [...input.locales];
  if (locales.length === 0) throw new EmailCatalogError("at least one locale");
  for (const l of locales) if (!LOCALE.test(l)) throw new EmailCatalogError(`bad locale "${l}"`);
  if (new Set(locales).size !== locales.length) throw new EmailCatalogError("duplicate locale");
  if (!locales.includes(input.fallbackLocale)) throw new EmailCatalogError("fallbackLocale must be one of locales");

  const variables: Record<string, EmailVariableSpec> = {
    name: { description: "The reader's name", sample: "Alex" },
  };
  for (const [v, spec] of Object.entries<EmailVariableSpec>(input.variables ?? ({} as Record<V, EmailVariableSpec>))) {
    if (!KEY.test(v)) throw new EmailCatalogError(`bad variable "${v}"`);
    if (v === "name") throw new EmailCatalogError(`"name" is built in`);
    variables[v] = Object.freeze({ ...spec });
  }

  const system = {} as Record<K, SystemEmailSpec<V>>;
  for (const [key, spec] of Object.entries<SystemEmailSpec<V>>(input.system)) {
    if (!KEY.test(key)) throw new EmailCatalogError(`bad system key "${key}"`);
    for (const v of [...spec.variables, ...(spec.required ?? [])]) {
      if (v !== "name" && !(v in variables)) throw new EmailCatalogError(`${key}: unknown variable "${v}"`);
    }
    for (const v of spec.required ?? []) {
      if (!spec.variables.includes(v)) throw new EmailCatalogError(`${key}: required "${v}" is not in its variables`);
    }
    for (const l of Object.keys(spec.texts)) {
      if (!locales.includes(l)) throw new EmailCatalogError(`${key}: texts for unknown locale "${l}"`);
    }
    const base = spec.texts[input.fallbackLocale];
    if (!base?.subject?.trim() || !base.body?.trim()) {
      throw new EmailCatalogError(`${key}: starter subject and body in ${input.fallbackLocale}`);
    }
    system[key as K] = Object.freeze({ ...spec });
  }
  const systemKeys = Object.keys(system) as K[];

  const catalog: EmailCatalog<K, V> = Object.freeze({
    locales: Object.freeze(locales),
    fallbackLocale: input.fallbackLocale,
    variables: Object.freeze(variables),
    system: Object.freeze(system),
    systemKeys: Object.freeze(systemKeys),
    isSystemKey: (value: string): value is K => (systemKeys as readonly string[]).includes(value),
  });
  // the starter words are sent until someone saves the template: they meet the same rules as a save
  // (a security mail without its code or link would otherwise go out)
  for (const key of systemKeys) {
    const spec = system[key];
    const issues = validateEmailTemplate(catalog, {
      name: spec.name,
      texts: completeTexts(catalog, spec.texts),
      systemKey: key,
    });
    if (issues.length > 0) {
      throw new EmailCatalogError(
        `${key}: starter words break the rules (${issues.map((i) => `${i.path} ${i.code}`).join(", ")})`,
      );
    }
  }
  return catalog;
}

/** Every locale of the catalogue present, each field "" when not given. */
export function completeTexts(
  catalog: Pick<EmailCatalog, "locales">,
  texts: Readonly<Record<string, Partial<EmailLocaleText>>> | undefined,
): Record<string, EmailLocaleText> {
  const out: Record<string, EmailLocaleText> = {};
  for (const l of catalog.locales) out[l] = { ...emptyEmailText(), ...(texts?.[l] ?? {}) };
  return out;
}

/** The starter words of a system mail, every locale present. */
export const starterTexts = (catalog: EmailCatalog, key: string): Record<string, EmailLocaleText> =>
  completeTexts(catalog, catalog.isSystemKey(key) ? catalog.system[key]!.texts : undefined);

/** The variables a template may use as a button link: the catalogue's link variables that this mail may hold. */
export function linkVariablesOf(catalog: EmailCatalog, systemKey: string | null | undefined): string[] {
  if (!systemKey || !catalog.isSystemKey(systemKey)) return [];
  return catalog.system[systemKey]!.variables.filter((v) => catalog.variables[v]?.link === true);
}

/** Sample values for every variable, for the preview. */
export function sampleVariables(catalog: EmailCatalog): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [v, spec] of Object.entries(catalog.variables)) {
    out[v] = spec.sample ?? (spec.link ? "https://example.com/" : spec.display === "code" ? "123456" : `[${v}]`);
  }
  return out;
}
