/**
 * The rules a template must meet before it is saved: lengths, links, the values an automatic mail can't go without,
 * and no secret in a subject. The admin form shows the same issues the server refuses with.
 */
import {
  EMAIL_TEXT_FIELDS,
  type EmailCatalog,
  type EmailLocaleText,
  type EmailTexts,
  emptyEmailText,
  linkVariablesOf,
} from "./catalog.ts";

export const EMAIL_LIMITS = {
  name: 120,
  subject: 150,
  preheader: 150,
  heading: 150,
  body: 5000,
  buttonText: 40,
  buttonUrl: 500,
} as const;

export type EmailIssueCode =
  | "required"
  | "too_long"
  | "invalid_link"
  | "link_needed"
  | "placeholder_missing"
  | "secret_in_subject"
  | "not_allowed";

export interface EmailIssue {
  /** `name`, `enabled`, `category`, `logoImageId`, or `<field>.<locale>` (`subject.en`, `buttonUrl.fr`). */
  readonly path: string;
  readonly code: EmailIssueCode;
}

/** A link a template may hold: `https://…` or a path of the app (`/account`), no spaces or markup. */
export function isValidEmailLink(value: string): boolean {
  if (value.length === 0 || value.length > EMAIL_LIMITS.buttonUrl) return false;
  if (/[\s<>"'`]/.test(value)) return false;
  if (value.startsWith("/")) return !value.startsWith("//") && !value.startsWith("/\\");
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/** A base path without its trailing slashes (no regex: linear on any input). */
export function trimSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}

export const placeholder = (variable: string): string => `{{${variable}}}`;

/** The link variable a button link stands for (`{{link}}`), when it is exactly one of `allowed`. */
export function linkVariableIn(buttonUrl: string, allowed: readonly string[]): string | null {
  const value = buttonUrl.trim();
  return allowed.find((v) => value === placeholder(v)) ?? null;
}

/** The text of one language, each empty field taken from the fallback language. */
export function resolveEmailText(
  catalog: Pick<EmailCatalog, "fallbackLocale" | "locales">,
  texts: EmailTexts,
  locale: string,
): EmailLocaleText {
  const base = texts[catalog.fallbackLocale] ?? emptyEmailText();
  const own = (catalog.locales.includes(locale) ? texts[locale] : undefined) ?? base;
  const pick = (field: keyof EmailLocaleText) => (own[field].trim() !== "" ? own[field].trim() : base[field].trim());
  return {
    subject: pick("subject"),
    preheader: pick("preheader"),
    heading: pick("heading"),
    body: own.body.trim() !== "" ? own.body : base.body,
    buttonText: pick("buttonText"),
    buttonUrl: pick("buttonUrl"),
  };
}

/** Trims every field and normalises line ends: what is stored. */
export function cleanTexts(catalog: Pick<EmailCatalog, "locales">, texts: EmailTexts): Record<string, EmailLocaleText> {
  const out: Record<string, EmailLocaleText> = {};
  for (const l of catalog.locales) {
    const t = texts[l] ?? emptyEmailText();
    out[l] = {
      subject: t.subject.trim(),
      preheader: t.preheader.trim(),
      heading: t.heading.trim(),
      body: t.body.replace(/\r\n?/g, "\n").trim(),
      buttonText: t.buttonText.trim(),
      buttonUrl: t.buttonUrl.trim(),
    };
  }
  return out;
}

/**
 * The problems of a template as it was typed; empty when it may be saved. An automatic mail (`systemKey`) may use its
 * link values as the button link, and must keep its required values in the fallback language and in each language
 * with its own message.
 */
export function validateEmailTemplate(
  catalog: EmailCatalog,
  input: { readonly name: string; readonly texts: EmailTexts; readonly systemKey?: string | null | undefined },
): EmailIssue[] {
  const systemKey = input.systemKey && catalog.isSystemKey(input.systemKey) ? input.systemKey : null;
  const spec = systemKey ? catalog.system[systemKey] : null;
  const links = linkVariablesOf(catalog, systemKey);
  const secrets = Object.entries(catalog.variables)
    .filter(([, s]) => s.secret)
    .map(([v]) => v);
  const issues: EmailIssue[] = [];

  const name = input.name.trim();
  if (name.length === 0) issues.push({ path: "name", code: "required" });
  else if (name.length > EMAIL_LIMITS.name) issues.push({ path: "name", code: "too_long" });

  for (const locale of catalog.locales) {
    const text = input.texts[locale] ?? emptyEmailText();
    for (const field of EMAIL_TEXT_FIELDS) {
      if (field !== "buttonUrl" && text[field].length > EMAIL_LIMITS[field]) {
        issues.push({ path: `${field}.${locale}`, code: "too_long" });
      }
    }
    const url = text.buttonUrl.trim();
    if (url !== "" && !isValidEmailLink(url) && linkVariableIn(url, links) === null) {
      issues.push({ path: `buttonUrl.${locale}`, code: "invalid_link" });
    }
    if (secrets.some((v) => text.subject.includes(placeholder(v)))) {
      issues.push({ path: `subject.${locale}`, code: "secret_in_subject" });
    }
  }

  const fb = catalog.fallbackLocale;
  const base = input.texts[fb] ?? emptyEmailText();
  if (base.subject.trim() === "") issues.push({ path: `subject.${fb}`, code: "required" });
  if (base.body.trim() === "") issues.push({ path: `body.${fb}`, code: "required" });

  // a button needs somewhere to go: the link of its language, or the fallback language's
  for (const locale of catalog.locales) {
    const resolved = resolveEmailText(catalog, input.texts, locale);
    if (resolved.buttonText !== "" && resolved.buttonUrl === "") {
      issues.push({ path: `buttonUrl.${locale}`, code: "link_needed" });
    }
  }

  // what an automatic mail can never go without, in every language as it is sent (its own words, or
  // the fallback language's where a field is empty): a language may not keep the fallback's message
  // and swap its button link away from `{{link}}`
  for (const locale of catalog.locales) {
    if (!spec) break;
    const resolved = resolveEmailText(catalog, input.texts, locale);
    for (const variable of spec.required ?? []) {
      const inBody = resolved.body.includes(placeholder(variable));
      // only a link value can stand in as the button (`{{link}}`); a `{{reference}}` must be in the words
      const asButton =
        links.includes(variable) &&
        resolved.buttonText !== "" &&
        linkVariableIn(resolved.buttonUrl, [variable]) !== null;
      if (!inBody && !asButton) {
        issues.push({ path: `body.${locale}`, code: "placeholder_missing" });
        break;
      }
    }
  }
  return issues;
}
