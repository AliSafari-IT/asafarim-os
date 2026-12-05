/** Fetch-API helpers: JSON responses, cookies, the same-origin check, the client IP and safe return paths. */
import { isIP } from "node:net";

export function json(status: number, body: unknown, cookies: readonly string[] = []): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}

export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function setCookie(name: string, value: string, maxAgeSec: number, secure: boolean): string {
  return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function clearCookie(name: string, secure: boolean): string {
  return setCookie(name, "", 0, secure);
}

/**
 * CSRF: a state-changing request must come from the app's own pages. `Origin` must equal the app origin; a browser
 * that sends no Origin must say `Sec-Fetch-Site: same-origin`. Anything else is refused.
 */
export function sameOrigin(request: Request, origin: string): boolean {
  const o = request.headers.get("origin");
  if (o !== null) return o === origin;
  return request.headers.get("sec-fetch-site") === "same-origin";
}

/** Right-most X-Forwarded-For entry: the one the trusted proxy (Caddy) appended. Only with `trustProxy`. */
export function clientIp(request: Request, trustProxy: boolean): string | null {
  if (!trustProxy) return null;
  const xff = request.headers.get("x-forwarded-for");
  if (!xff) return null;
  const last = xff.split(",").pop()?.trim() ?? "";
  return isIP(last) ? last : null;
}

/** A local path to return to after sign-in, or "/" when the value isn't one (no other origin, no `//host`). */
export function safeReturnPath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 512) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  try {
    const u = new URL(raw, "https://app.invalid");
    if (u.origin !== "https://app.invalid") return "/";
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return "/";
  }
}

const MAX_BODY = 16 * 1024;

/** The JSON body of a POST, at most 16 KiB, or null. A larger body is refused without reading it all. */
export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json")) return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_BODY) return null;
  let text = "";
  if (request.body) {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  }
  try {
    const v: unknown = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
