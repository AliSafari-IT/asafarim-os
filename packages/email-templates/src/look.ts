/**
 * How an e-mail looks, beyond its words: the logo in the band (which one, how big) and the tone of the message, shown
 * as a small round badge at the right of the heading (and in the colour of a `> ` note) so the reader feels at a
 * glance whether the mail is good news, a warning or a failure. Pure rules: no database, no I/O.
 *
 * The badges are drawn with HTML and one plain character each, never an image: they show in every mail client, also
 * one that holds back pictures, and need no attachment. No mail client turns these characters into a coloured emoji
 * (✓ U+2713, ★ U+2605, ✕ U+2715).
 */

export const EMAIL_TONES = ["none", "info", "success", "tip", "offer", "warning", "danger", "failure"] as const;
export type EmailTone = (typeof EMAIL_TONES)[number];
export const isEmailTone = (value: unknown): value is EmailTone =>
  typeof value === "string" && (EMAIL_TONES as readonly string[]).includes(value);

/**
 * - `default`: the app's own logo (`EmailBrand.logo`);
 * - `custom`: an image uploaded to the app's e-mail templates;
 * - `none`: no logo, the band shows the app's name only.
 */
export const EMAIL_LOGO_MODES = ["default", "custom", "none"] as const;
export type EmailLogoMode = (typeof EMAIL_LOGO_MODES)[number];
export const isEmailLogoMode = (value: unknown): value is EmailLogoMode =>
  typeof value === "string" && (EMAIL_LOGO_MODES as readonly string[]).includes(value);

/** The logo's height in the mail, in CSS pixels. */
export const EMAIL_LOGO_SIZE = { min: 24, max: 96, step: 4, default: 48 } as const;
/** A wide logo (a word mark) is never wider than this, so the app's name keeps room. */
export const EMAIL_LOGO_MAX_WIDTH = 240;

export const clampEmailLogoSize = (value: unknown): number => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : Number.NaN;
  if (Number.isNaN(n)) return EMAIL_LOGO_SIZE.default;
  return Math.min(EMAIL_LOGO_SIZE.max, Math.max(EMAIL_LOGO_SIZE.min, n));
};

export interface EmailLook {
  readonly tone: EmailTone;
  readonly logoMode: EmailLogoMode;
  /** The logo's height in pixels, `EMAIL_LOGO_SIZE.min` to `max`. */
  readonly logoSize: number;
}

export const DEFAULT_EMAIL_LOOK: EmailLook = { tone: "none", logoMode: "default", logoSize: EMAIL_LOGO_SIZE.default };

/** The box a logo is shown in: `size` high, as wide as its shape asks, at most the max width. */
export function emailLogoBox(
  size: number,
  natural?: { readonly width: number; readonly height: number } | null,
): { readonly width: number; readonly height: number } {
  const height = clampEmailLogoSize(size);
  if (!natural || natural.width <= 0 || natural.height <= 0) return { width: height, height };
  const width = Math.round((height * natural.width) / natural.height);
  if (width <= EMAIL_LOGO_MAX_WIDTH) return { width: Math.max(1, width), height };
  return {
    width: EMAIL_LOGO_MAX_WIDTH,
    height: Math.max(1, Math.round((EMAIL_LOGO_MAX_WIDTH * natural.height) / natural.width)),
  };
}

export interface EmailToneStyle {
  /** The character in the badge, as an HTML entity or a plain character. */
  readonly glyph: string;
  /** The badge's fill, and the bar of a `> ` note. */
  readonly color: string;
  /** The character's colour on the fill. */
  readonly ink: string;
  /** The background of a `> ` note. */
  readonly soft: string;
  /** A serif `i` reads as "information"; the other characters are set in Arial. */
  readonly serif?: boolean;
}

// Inlined colours: a mail client reads no stylesheet. Each fill has a contrast of at least 4.5:1 with its character
// (WCAG AA), checked in the tests.
export const EMAIL_TONE_STYLES: Readonly<Record<Exclude<EmailTone, "none">, EmailToneStyle>> = {
  info: { glyph: "i", color: "#1d6296", ink: "#ffffff", soft: "#e8f1f8", serif: true },
  success: { glyph: "&#10003;", color: "#1d7a45", ink: "#ffffff", soft: "#e7f4ec" },
  tip: { glyph: "&#9733;", color: "#0f6b64", ink: "#ffffff", soft: "#e5f3f1" },
  offer: { glyph: "%", color: "#9b2f69", ink: "#ffffff", soft: "#f8eaf1" },
  warning: { glyph: "!", color: "#f59e0b", ink: "#15212b", soft: "#fef5e1" },
  danger: { glyph: "!", color: "#b42318", ink: "#ffffff", soft: "#fdeceb" },
  failure: { glyph: "&#10005;", color: "#b42318", ink: "#ffffff", soft: "#fdeceb" },
};

/** An image that may be uploaded as a logo. */
export const EMAIL_IMAGE_LIMITS = {
  /** Mail clients and inboxes like small mails: a logo never needs more. */
  bytes: 512 * 1024,
  minSide: 16,
  maxSide: 2000,
  filename: 120,
} as const;

/** The image types every mail client shows (no SVG, no WebP: Gmail and Outlook drop them). */
export const EMAIL_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif"] as const;
export type EmailImageType = (typeof EMAIL_IMAGE_TYPES)[number];

export interface SniffedEmailImage {
  readonly contentType: EmailImageType;
  readonly width: number;
  readonly height: number;
}

/**
 * What the bytes are (PNG, JPEG or GIF) and how big the picture is, read from the file itself, never from the name or
 * the type the browser gave. `null` for anything else or a cut-off file.
 */
export function sniffEmailImage(bytes: Uint8Array): SniffedEmailImage | null {
  const at = (i: number) => bytes[i] ?? -1;
  const be16 = (i: number) => (at(i) << 8) | at(i + 1);
  const be32 = (i: number) => ((at(i) << 24) >>> 0) + (at(i + 1) << 16) + (at(i + 2) << 8) + at(i + 3);
  // PNG: signature, then the IHDR chunk with width and height
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((b, i) => at(i) === b)) {
    if (bytes.length < 24 || String.fromCharCode(at(12), at(13), at(14), at(15)) !== "IHDR") return null;
    return { contentType: "image/png", width: be32(16), height: be32(20) };
  }
  // GIF: "GIF87a" / "GIF89a", then the screen size, little-endian
  const head = String.fromCharCode(at(0), at(1), at(2), at(3), at(4), at(5));
  if (head === "GIF87a" || head === "GIF89a") {
    if (bytes.length < 10) return null;
    return { contentType: "image/gif", width: at(6) | (at(7) << 8), height: at(8) | (at(9) << 8) };
  }
  // JPEG: walk the markers to the first frame header (SOF0–SOF15 but DHT, JPG and DAC)
  if (at(0) === 0xff && at(1) === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (at(i) !== 0xff) return null;
      const marker = at(i + 1);
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const length = be16(i + 2);
      if (length < 2) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { contentType: "image/jpeg", width: be16(i + 7), height: be16(i + 5) };
      }
      i += 2 + length;
    }
    return null;
  }
  return null;
}

/**
 * Whether the bytes are a whole file of that type, not only its header: a PNG ends with its `IEND`
 * chunk, a GIF with its trailer (`;`), a JPEG with its end-of-image marker. A cut-off upload would
 * show as a broken picture in every mail.
 */
export function isCompleteEmailImage(bytes: Uint8Array, contentType: EmailImageType): boolean {
  const n = bytes.length;
  const tail = (sig: readonly number[]) => n >= sig.length && sig.every((b, i) => bytes[n - sig.length + i] === b);
  if (contentType === "image/png") return tail([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  if (contentType === "image/gif") return tail([0x3b]);
  // a JPEG may carry padding after its end marker; look for it near the end
  for (let i = n - 2; i >= Math.max(2, n - 64); i--) if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return true;
  return false;
}

/** A file name fit to show staff and to name the attachment: no path, no markup, short. */
export function cleanEmailImageName(name: string, contentType: EmailImageType): string {
  const base = (name.split(/[\\/]/).pop() ?? "")
    .replace(/[^\p{L}\p{N} ._()-]+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, EMAIL_IMAGE_LIMITS.filename - 5);
  const ext = contentType === "image/png" ? ".png" : contentType === "image/gif" ? ".gif" : ".jpg";
  const stem = base.replace(/\.(png|jpe?g|gif)$/i, "");
  return `${stem === "" ? "logo" : stem}${ext}`;
}
