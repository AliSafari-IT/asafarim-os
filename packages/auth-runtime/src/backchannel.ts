/**
 * The HTTP side of OIDC back-channel logout, shared by the plain Node adapter (`createNodeAuth`) and the Auth.js
 * adapter (`centralBackchannelLogoutHandler`), so every app answers identity the same way (AUTH-P2-R01 § 3):
 *
 *   - POST only (405 with `Allow: POST` otherwise); a form body of at most 16 KiB (413 beyond);
 *   - exactly one non-empty `logout_token` (400 otherwise);
 *   - the runtime validates it and writes the revocation to the SAME store as the app's sessions BEFORE 200 is sent;
 *   - 400 for an invalid or replayed token, 429 when a configured budget refuses, 503 for a retryable failure (identity's
 *     keys unreachable, the session store down, the runtime not configured); never a reason in the body;
 *   - `Cache-Control: no-store` on every answer. No browser session or CSRF token: the request is signed by identity.
 */
import { AuthRuntimeError, PayloadTooLargeError } from "./errors.js";
import type { SessionRuntime } from "./session.js";

/** The largest back-channel request body accepted (a logout token is well under 2 KiB). */
export const BACKCHANNEL_BODY_LIMIT = 16 * 1024;

export const NO_STORE = { "cache-control": "no-store" } as const;

/** Read a form body, refusing more than `limit` bytes whatever Content-Length claims. */
export async function readFormBody(request: Request, limit: number): Promise<URLSearchParams> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new PayloadTooLargeError();
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** The one value of `name`, or undefined when it is missing or repeated. */
export const singleValue = (form: URLSearchParams, name: string): string | undefined => {
  const all = form.getAll(name);
  return all.length === 1 ? all[0] : undefined;
};

/** The status a back-channel failure answers with: the error's own 400/413/429/503, any other 5xx → 503, else 400. */
export function backchannelFailureStatus(err: unknown): number {
  const status = err instanceof AuthRuntimeError ? err.status : 500;
  return [400, 413, 429, 503].includes(status) ? status : status >= 500 ? 503 : 400;
}

export interface BackchannelLogoutHandlerOptions {
  /** A bounded event for a refused request: the event name and, for a runtime error, its stable code. Never the token. */
  log?: (entry: { event: string; code?: string }) => void;
}

/**
 * A `Request → Response` handler for an app's back-channel logout route. `runtime` is called per request, so an app can
 * pass the SAME lazily created runtime its sign-in uses (one store, one prefix, one client id).
 */
export function backchannelLogoutHandler(
  runtime: () => Pick<SessionRuntime, "backchannelLogout">,
  opts: BackchannelLogoutHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "POST")
      return new Response("Method not allowed.", {
        status: 405,
        headers: { ...NO_STORE, allow: "POST", "content-type": "text/plain; charset=utf-8" },
      });
    try {
      const token = singleValue(await readFormBody(request, BACKCHANNEL_BODY_LIMIT), "logout_token");
      if (!token) return new Response(null, { status: 400, headers: NO_STORE });
      await runtime().backchannelLogout(token);
      return new Response(null, { status: 200, headers: NO_STORE });
    } catch (err) {
      opts.log?.({
        event: "auth.backchannel_failed",
        ...(err instanceof AuthRuntimeError ? { code: err.code } : {}),
      });
      // No detail about why a token was refused.
      return new Response(null, { status: backchannelFailureStatus(err), headers: NO_STORE });
    }
  };
}
