/** Standard primitives only (node:crypto): random tokens, SHA-256, HMAC-SHA-256, constant-time compare. */
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/** An opaque random token for a cookie: 32 bytes, base64url. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** The database key of a cookie token: its SHA-256. A stolen table row can't be replayed as a cookie. */
export function tokenId(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** HMAC-SHA-256 over the parts, unambiguously joined. */
export function hmac(secret: string, ...parts: string[]): string {
  const h = createHmac("sha256", secret);
  for (const p of parts) h.update(`${p.length}:${p};`);
  return h.digest("hex");
}

/** Six digits from a CSPRNG, leading zeros kept. */
export function sixDigitCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** A cookie token as the browser sent it: base64url, 43 characters for 32 bytes. */
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
