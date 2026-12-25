/**
 * One branded layout for every mail of an app: the editor's preview and the sender use the same function, so what
 * the admin sees is what the reader gets. Table-based with inline styles (the only layout every mail client
 * renders), 600 px wide, fluid below.
 */
import { type EmailCatalog, type EmailCategory, type EmailTexts, needsMarketingConsent } from "./catalog.ts";
import { type EmailLayoutCopyOverride, layoutCopy } from "./copy.ts";
import { DEFAULT_EMAIL_LOOK, EMAIL_TONE_STYLES, type EmailLook, emailLogoBox } from "./look.ts";
import { EMAIL_LIMITS, isValidEmailLink, linkVariableIn, placeholder, resolveEmailText } from "./validate.ts";

export interface EmailColors {
  /** The band, the heading, links and the button. */
  readonly primary: string;
  /** The short bar under the app's name. */
  readonly accent: string;
  readonly ink: string;
  readonly muted: string;
  /** Behind the card. */
  readonly surface: string;
  readonly line: string;
  /** The text on the band and the button. */
  readonly onPrimary: string;
  /** The light tint of a `> ` note in a mail without a tone. */
  readonly primarySoft: string;
  /** The word at the right of the band (`EmailBrand.bandLabel`). */
  readonly bandLabel: string;
}

export const DEFAULT_EMAIL_COLORS: EmailColors = {
  primary: "#0f4c6e",
  accent: "#f59e0b",
  ink: "#15212b",
  muted: "#4b5b69",
  surface: "#f4f7fa",
  line: "#dde5ec",
  onPrimary: "#ffffff",
  primarySoft: "#eaf2f7",
  bandLabel: "#cfe0ec",
};

/** The app's details for the footer; a `[stand-in]` value is left out. */
export interface EmailFooter {
  readonly street?: string;
  readonly postalCode?: string;
  readonly city?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly vatNumber?: string;
}

/** The app's default logo, sent inside the mail. */
export interface EmailLogo {
  readonly contentType: "image/png" | "image/jpeg" | "image/gif";
  /** The bytes, base64. */
  readonly base64: string;
  readonly width: number;
  readonly height: number;
  readonly filename?: string;
}

export interface EmailBrand {
  /** The app's name, in the band and the footer. */
  readonly name: string;
  /** The app's origin (`https://resumatch.asafarim.com`): paths in mails and the footer links resolve against it. */
  readonly homeUrl?: string;
  /** Whether the app's pages live under the language (`/nl/…`): the home and preferences links then get it. */
  readonly localePaths?: boolean;
  /** The page to change e-mail preferences (`/account/email`), linked under commercial mails. */
  readonly preferencesPath?: string;
  readonly colors?: Partial<EmailColors>;
  /** A word at the right of the band when there is no logo image (`{ nl: "Apotheek" }`). */
  readonly bandLabel?: Readonly<Record<string, string>>;
  readonly footer?: EmailFooter;
  /** The layout's own words, by locale, over the built-in ones. */
  readonly copy?: Readonly<Record<string, EmailLayoutCopyOverride>>;
  readonly logo?: EmailLogo;
}

export interface RenderEmailInput {
  readonly catalog: EmailCatalog;
  readonly brand: EmailBrand;
  readonly category: EmailCategory;
  readonly locale: string;
  readonly texts: EmailTexts;
  /** The reader's name; "" when unknown (the greeting then has no name). */
  readonly name?: string;
  /** The values of the mail (`{{code}}`, `{{link}}`…); `{{name}}` is `name`. */
  readonly variables?: Readonly<Record<string, string | undefined>>;
  /** The variables that may be the button's link (a system mail's link variables). */
  readonly linkVariables?: readonly string[];
  /** The logo in the band: `cid:…` in a sent mail, a `data:` URL in the preview. */
  readonly logoSrc?: string;
  /** The logo picture's own size in pixels, to keep its shape; without it the logo is square. */
  readonly logoNatural?: { readonly width: number; readonly height: number };
  readonly look?: EmailLook;
  /** Why the reader gets it (footer): `account` (the default), or `address`. */
  readonly reason?: "account" | "address";
}

export interface RenderedEmail {
  readonly subject: string;
  readonly preheader: string;
  readonly text: string;
  readonly html: string;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

const oneLine = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();

/**
 * Puts the values in, in ONE pass over the template: a value is inserted as literal text, never read as
 * a placeholder (`{{code}}` in a name stays `{{code}}`) or a replacement pattern (`$&`). Then tidies a
 * greeting left without a name (`Hi ,` → `Hi,`); both steps are linear in the length.
 */
function personalise(value: string, values: Readonly<Record<string, string>>): string {
  const out = value.replace(/\{\{([a-z][a-z0-9_]{0,63})\}\}/g, (match, variable: string) =>
    Object.hasOwn(values, variable) ? (values[variable] ?? "") : match,
  );
  return out.replace(/ {2,}/g, " ").replace(/ ([,!.?])/g, "$1");
}

/** A link the app made (a reset link, a tracking page): http(s), no spaces or markup. */
function trustedLink(value: string): string | null {
  return /^https?:\/\/[^\s<>"'`]+$/.test(value) && value.length <= 2000 ? value : null;
}

/** A link target for the mail: absolute https as is, a path against the app; `null` when neither. */
function resolveLink(target: string, homeUrl: string | undefined): string | null {
  if (!isValidEmailLink(target)) return null;
  if (!target.startsWith("/")) return target;
  if (!homeUrl) return null;
  try {
    return new URL(target, new URL(homeUrl).origin).toString();
  } catch {
    return null;
  }
}

type Block =
  | { readonly kind: "p"; readonly lines: readonly string[] }
  | { readonly kind: "ul"; readonly items: readonly string[] }
  /** Lines starting with `> `: a note in a tinted box (the tone's colour). */
  | { readonly kind: "note"; readonly lines: readonly string[] }
  /** A code variable (`{{code}}`) on a paragraph of its own: shown large. */
  | { readonly kind: "code"; readonly variable: string };

function blocks(body: string, codeVariables: readonly string[]): Block[] {
  const out: Block[] = [];
  for (const chunk of body.replace(/\r\n?/g, "\n").split(/\n\s*\n/)) {
    const lines = chunk
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    if (lines.length === 0) continue;
    const code = lines.length === 1 ? codeVariables.find((v) => lines[0] === placeholder(v)) : undefined;
    if (code) {
      out.push({ kind: "code", variable: code });
      continue;
    }
    // consecutive lines of one kind make one block: a paragraph, a list or a note
    let kind: "p" | "ul" | "note" | null = null;
    let current: string[] = [];
    const flush = () => {
      if (kind === "ul") out.push({ kind, items: current });
      else if (kind !== null && current.length > 0) out.push({ kind, lines: current });
      kind = null;
      current = [];
    };
    for (const line of lines) {
      const next = /^[-*•] +/.test(line) ? "ul" : /^> ?/.test(line) ? "note" : "p";
      if (next !== kind) flush();
      kind = next;
      current.push(next === "ul" ? line.replace(/^[-*•] +/, "") : next === "note" ? line.replace(/^> ?/, "") : line);
    }
    flush();
  }
  return out;
}

type Inline =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "link"; readonly label: string; readonly target: string }
  | { readonly kind: "bold"; readonly parts: readonly Inline[] };

/** `[label](target)`; the label holds no bracket, so a run of `[` is scanned once (linear). */
const LINK = /\[([^[\]]+)\]\(([^)\s]+)\)/g;

function parseLinks(line: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  for (const m of line.matchAll(LINK)) {
    if (m.index > at) out.push({ kind: "text", text: line.slice(at, m.index) });
    out.push({ kind: "link", label: m[1] ?? "", target: m[2] ?? "" });
    at = m.index + m[0].length;
  }
  if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
  return out;
}

/**
 * The markup of a TEMPLATE line (`**bold**`, `[label](link)`), found before any value is put in: a
 * value (a name like `[Support](https://…)`) can never become a link or bold text of its own.
 */
function parseInline(line: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  for (const m of line.matchAll(/\*\*(.+?)\*\*/g)) {
    if (m.index > at) out.push(...parseLinks(line.slice(at, m.index)));
    out.push({ kind: "bold", parts: parseLinks(m[1] ?? "") });
    at = m.index + m[0].length;
  }
  if (at < line.length) out.push(...parseLinks(line.slice(at)));
  return out;
}

type Values = Readonly<Record<string, string>>;

/** Inline markup to HTML; every value escaped as plain text. */
function inlineHtml(line: string, values: Values, homeUrl: string | undefined, c: EmailColors): string {
  const html = (parts: readonly Inline[]): string =>
    parts
      .map((part) => {
        if (part.kind === "text") return escapeHtml(personalise(part.text, values));
        if (part.kind === "bold") return `<strong style="color:${c.ink};">${html(part.parts)}</strong>`;
        const label = escapeHtml(personalise(part.label, values));
        const href = resolveLink(personalise(part.target, values), homeUrl);
        return href
          ? `<a href="${escapeHtml(href)}" style="color:${c.primary};text-decoration:underline;">${label}</a>`
          : label;
      })
      .join("");
  return html(parseInline(line));
}

/** Inline markup to plain text: `**x**` → `x`, `[label](link)` → `label (link)`. */
function inlineText(line: string, values: Values, homeUrl: string | undefined): string {
  const text = (parts: readonly Inline[]): string =>
    parts
      .map((part) => {
        if (part.kind === "text") return personalise(part.text, values);
        if (part.kind === "bold") return text(part.parts);
        const label = personalise(part.label, values);
        const href = resolveLink(personalise(part.target, values), homeUrl);
        return href ? `${label} (${href})` : label;
      })
      .join("");
  return text(parseInline(line));
}

/** A footer value worth printing: not empty, not a `[stand-in]`. */
const real = (value: string | undefined): string | null => {
  const v = oneLine(value ?? "");
  return v === "" || /\[[^[\]]*\]/.test(v) ? null : v;
};

function headingHtml(
  heading: string,
  tone: (typeof EMAIL_TONE_STYLES)[keyof typeof EMAIL_TONE_STYLES] | null,
  label: string,
  c: EmailColors,
): string {
  const h1 = heading
    ? `<h1 style="margin:0;font-size:26px;line-height:1.25;font-weight:bold;color:${c.primary};">${escapeHtml(heading)}</h1>`
    : "";
  if (!tone) return h1 ? h1.replace("margin:0;", "margin:0 0 20px;") : "";
  const font = tone.serif ? "Georgia,'Times New Roman',serif;font-style:italic" : "Arial,Helvetica,sans-serif";
  const badge = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right"><tr><td role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" width="44" height="44" align="center" valign="middle" bgcolor="${tone.color}" style="width:44px;height:44px;border-radius:22px;background:${tone.color};color:${tone.ink};font-family:${font};font-size:24px;line-height:44px;font-weight:bold;text-align:center;mso-line-height-rule:exactly;">${tone.glyph}</td></tr></table>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 20px;"><tr><td valign="middle">${h1}</td><td valign="middle" align="right" width="60" style="width:60px;padding-left:16px;">${badge}</td></tr></table>`;
}

/** The subject, plain text and HTML of one mail. */
export function renderEmail(input: RenderEmailInput): RenderedEmail {
  const { catalog, brand } = input;
  const c: EmailColors = { ...DEFAULT_EMAIL_COLORS, ...(brand.colors ?? {}) };
  const locale = catalog.locales.includes(input.locale) ? input.locale : catalog.fallbackLocale;
  const text = resolveEmailText(catalog, input.texts, locale);
  const name = oneLine(input.name ?? "");
  const values: Record<string, string> = {};
  for (const v of Object.keys(catalog.variables)) values[v] = oneLine(input.variables?.[v] ?? "");
  values.name = name;
  const codeVariables = Object.entries(catalog.variables)
    .filter(([, s]) => s.display === "code")
    .map(([v]) => v);
  const appName = real(brand.name) ?? "";
  const copy = layoutCopy(locale, brand.copy);
  const marketing = needsMarketingConsent(input.category);
  const home = brand.homeUrl;
  // the app's own paths get the language in front; a full address is left as given
  const localePath = (path: string) =>
    brand.localePaths && path.startsWith("/") ? `/${locale}${path === "/" ? "" : path}` : path;

  const subject = oneLine(personalise(text.subject, values)).slice(0, EMAIL_LIMITS.subject);
  const preheader = oneLine(personalise(text.preheader, values));
  const heading = oneLine(personalise(text.heading, values));
  // the blocks and the inline markup are found in the template, before any value is put in
  const body = blocks(text.body, codeVariables);
  const look = input.look ?? DEFAULT_EMAIL_LOOK;
  const tone = look.tone === "none" ? null : EMAIL_TONE_STYLES[look.tone];
  const toneLabel = look.tone === "none" ? "" : copy.tones[look.tone];
  const note = tone ?? { color: c.primary, soft: c.primarySoft };
  const logoSrc = look.logoMode === "none" ? undefined : input.logoSrc;
  const logoBox = emailLogoBox(look.logoSize, input.logoNatural);
  // a button to a link the app made (`{{link}}`) is left out when the mail has none
  const linkVariable = linkVariableIn(text.buttonUrl, input.linkVariables ?? []);
  const buttonHref =
    text.buttonText === ""
      ? null
      : linkVariable
        ? trustedLink(values[linkVariable] ?? "")
        : resolveLink(personalise(text.buttonUrl, values), home);
  const button = buttonHref ? { label: oneLine(personalise(text.buttonText, values)), href: buttonHref } : null;
  const homeLink = home ? resolveLink(localePath("/"), home) : null;
  const preferences = marketing && brand.preferencesPath ? resolveLink(localePath(brand.preferencesPath), home) : null;

  const f = brand.footer ?? {};
  const address = [real(f.street), [real(f.postalCode), real(f.city)].filter(Boolean).join(" ") || null].filter(
    (v): v is string => !!v,
  );
  const contact = [real(f.phone), real(f.email)].filter((v): v is string => !!v);
  const vat = real(f.vatNumber);
  const reason = marketing
    ? copy.marketing(appName)
    : input.reason === "address"
      ? copy.address(appName)
      : copy.account(appName);

  // ---- plain text
  const textLines: string[] = [];
  if (heading) textLines.push(heading, "");
  for (const block of body) {
    if (block.kind === "p") textLines.push(block.lines.map((l) => inlineText(l, values, home)).join("\n"), "");
    else if (block.kind === "ul") textLines.push(...block.items.map((i) => `• ${inlineText(i, values, home)}`), "");
    else if (block.kind === "note") textLines.push(...block.lines.map((l) => `| ${inlineText(l, values, home)}`), "");
    else textLines.push(`    ${values[block.variable] ?? ""}`, "");
  }
  if (button) textLines.push(`${button.label}: ${button.href}`, "");
  textLines.push("—", appName);
  if (address.length > 0) textLines.push(address.join(", "));
  if (contact.length > 0) textLines.push(contact.join(" · "));
  if (vat) textLines.push(`${copy.vat} ${vat}`);
  textLines.push("", reason);
  if (preferences) textLines.push(`${copy.preferences}: ${preferences}`);
  textLines.push("");
  const plain = textLines.join("\n");

  // ---- HTML
  const para = (inner: string) =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:${c.ink};">${inner}</p>`;
  const bodyHtml = body
    .map((block) =>
      block.kind === "code"
        ? `<p style="margin:4px 0 20px;"><span style="display:inline-block;padding:12px 20px;border-radius:12px;background:${c.surface};border:1px solid ${c.line};font-family:'Courier New',Courier,monospace;font-size:30px;font-weight:bold;letter-spacing:8px;color:${c.primary};">${escapeHtml(values[block.variable] ?? "")}</span></p>`
        : block.kind === "p"
          ? para(block.lines.map((l) => inlineHtml(l, values, home, c)).join("<br>"))
          : block.kind === "note"
            ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:4px 0 20px;"><tr><td bgcolor="${note.soft}" style="background:${note.soft};border-left:4px solid ${note.color};border-radius:8px;padding:14px 16px;font-size:16px;line-height:1.6;color:${c.ink};">${block.lines.map((l) => inlineHtml(l, values, home, c)).join("<br>")}</td></tr></table>`
            : [
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px;">',
                ...block.items.map(
                  (item) =>
                    `<tr><td valign="top" width="28" style="padding:4px 0;"><span style="display:inline-block;width:20px;height:20px;line-height:20px;border-radius:10px;background:${c.primary};color:${c.onPrimary};font-size:12px;font-weight:bold;text-align:center;">&#10003;</span></td><td style="padding:4px 0 4px 8px;font-size:16px;line-height:1.5;color:${c.ink};">${inlineHtml(item, values, home, c)}</td></tr>`,
                ),
                "</table>",
              ].join(""),
    )
    .join("\n");

  const buttonHtml = button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 8px;"><tr><td align="center" bgcolor="${c.primary}" style="border-radius:999px;background:${c.primary};"><a href="${escapeHtml(button.href)}" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:bold;color:${c.onPrimary};text-decoration:none;border-radius:999px;">${escapeHtml(button.label)}</a></td></tr></table>`
    : "";

  const footerLines = [
    `<strong style="color:${c.ink};">${escapeHtml(appName)}</strong>`,
    ...(address.length > 0 ? [escapeHtml(address.join(", "))] : []),
    ...(contact.length > 0 ? [escapeHtml(contact.join(" · "))] : []),
    ...(vat ? [`${escapeHtml(copy.vat)} ${escapeHtml(vat)}`] : []),
  ].join("<br>");

  const bandLabel = brand.bandLabel?.[locale] ?? brand.bandLabel?.[catalog.fallbackLocale] ?? "";
  const bandRight = logoSrc
    ? `<td align="right" valign="middle" width="${logoBox.width}" style="width:${logoBox.width}px;padding-left:16px;"><img src="${escapeHtml(logoSrc)}" width="${logoBox.width}" height="${logoBox.height}" alt="${escapeHtml(appName)}" style="display:block;width:${logoBox.width}px;height:${logoBox.height}px;border:0;outline:none;text-decoration:none;border-radius:${Math.round(logoBox.height / 4)}px;"></td>`
    : look.logoMode === "none" || bandLabel === ""
      ? ""
      : `<td align="right" style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:${c.bandLabel};">${escapeHtml(bandLabel)}</td>`;

  const html = [
    "<!doctype html>",
    `<html lang="${escapeHtml(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(subject)}</title></head>`,
    `<body style="margin:0;padding:0;background:${c.surface};-webkit-text-size-adjust:100%;">`,
    // the inbox preview line, hidden in the mail
    preheader
      ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>`
      : "",
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${c.surface};"><tr><td align="center" style="padding:24px 12px;">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:100%;max-width:600px;font-family:Arial,Helvetica,sans-serif;">`,
    // header band
    `<tr><td style="background:${c.primary};border-radius:16px 16px 0 0;padding:28px 32px 24px;">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td valign="middle" style="font-size:22px;font-weight:bold;letter-spacing:0.5px;color:${c.onPrimary};">${
      homeLink
        ? `<a href="${escapeHtml(homeLink)}" style="color:${c.onPrimary};text-decoration:none;">${escapeHtml(appName)}</a>`
        : escapeHtml(appName)
    }</td>${bandRight}</tr></table>`,
    `<div style="margin-top:18px;width:48px;height:4px;border-radius:2px;background:${c.accent};line-height:4px;font-size:0;">&nbsp;</div>`,
    "</td></tr>",
    // content card; a mail with a tone gets a thin bar of its colour on top
    `<tr><td style="background:#ffffff;padding:32px 32px 24px;border-left:1px solid ${c.line};border-right:1px solid ${c.line};${tone ? `border-top:4px solid ${tone.color};` : ""}">`,
    headingHtml(heading, tone, toneLabel, c),
    bodyHtml,
    buttonHtml,
    "</td></tr>",
    // footer
    `<tr><td style="background:#ffffff;border:1px solid ${c.line};border-top:none;border-radius:0 0 16px 16px;padding:0 32px 28px;">`,
    `<div style="border-top:1px solid ${c.line};padding-top:20px;font-size:13px;line-height:1.6;color:${c.muted};">${footerLines}</div>`,
    "</td></tr>",
    `<tr><td style="padding:18px 32px 0;font-size:12px;line-height:1.6;color:${c.muted};text-align:center;">`,
    escapeHtml(reason),
    preferences
      ? `<br><a href="${escapeHtml(preferences)}" style="color:${c.primary};text-decoration:underline;">${escapeHtml(copy.preferences)}</a>`
      : "",
    homeLink
      ? `${preferences ? " · " : "<br>"}<a href="${escapeHtml(homeLink)}" style="color:${c.primary};text-decoration:underline;">${escapeHtml(copy.visit)}</a>`
      : "",
    "</td></tr>",
    "</table>",
    "</td></tr></table>",
    "</body></html>",
  ]
    .filter((part) => part !== "")
    .join("\n");

  return { subject, preheader, text: plain, html };
}
