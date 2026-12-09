/**
 * `@asafarim/app-auth/server`: one installation's authentication, inside the app.
 *
 *   const auth = createAppAuth({ origin: "https://testora.cloud", appName: "Testora", db: pool, secret, mailer });
 *   // app/api/auth/[...auth]/route.ts: export const { GET, POST } = routeHandlers(auth)   (./next)
 *   const user = await auth.userFromRequest(request);   // { id, email, fresh } | null
 *
 * Every step runs on the app's origin: the browser talks only to these handlers; the code e-mail goes out through the
 * app's own mailer; passkeys are created for the app's own host. No other service is involved.
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { SmtpClient, type SmtpSecurity } from "@asafarim/smtp";

import { type AppAuthConfig, LOCALES, type Locale, type Mailer, type ResolvedConfig, resolveConfig } from "./config.ts";
import { TOKEN, hmac, randomToken, sameHex, sixDigitCode, tokenId } from "./crypto.ts";
import { codeMessage, normalizeEmail } from "./email.ts";
import { clearCookie, clientIp, json, readCookie, readJson, safeReturnPath, sameOrigin, setCookie } from "./http.ts";
import { type PasskeyRow, type PurgeCounts, type SessionMethod, type SessionRow, createStore } from "./store.ts";
export type { PurgeCounts } from "./store.ts";

export { AppAuthConfigError, DEFAULT_LIMITS, LOCALES } from "./config.ts";
export type { AppAuthConfig, Limits, Locale, Logger, MailMessage, Mailer, Queryable, SecurityEvent } from "./config.ts";

/**
 * The signed-in user as the app sees it. `fresh`: signed in within `session.freshMinutes` (in `signIn: "passkey"` mode:
 * a passkey check that recent). `method`: how this session signed in. `passkeyCheckedAt`: when this session last proved
 * a passkey (epoch ms), null if never.
 */
export interface AuthUser {
  id: string;
  email: string;
  fresh: boolean;
  method: "code" | "passkey";
  passkeyCheckedAt: number | null;
}

/** An enrolment session (`signIn: "passkey"` mode): this person may add a first passkey, and nothing else. */
export interface EnrolmentUser {
  id: string;
  email: string;
  expiresAt: number;
}

/** Options of a session lookup (`userFromRequest`, `userFromToken`, …). */
export interface LookupOptions {
  /**
   * Default true: a lookup counts as activity and keeps the session alive (its idle clock restarts, at most every
   * 5 minutes). False: the session is checked, idle limit included, but this lookup never keeps it alive. Pass false
   * for requests the person did not make themselves (prefetches, polling, a layout's own check).
   */
  touch?: boolean;
}

export interface AppAuth {
  /** Handles `GET`/`POST {basePath}/…`; any other path answers 404. */
  handle(request: Request): Promise<Response>;
  /** The signed-in user, or null (also for an enrolment session, which is not signed in). */
  userFromRequest(request: Request, options?: LookupOptions): Promise<AuthUser | null>;
  /** For frameworks that hand over cookies, not a Request (Next.js server components). */
  userFromToken(token: string | undefined, options?: LookupOptions): Promise<AuthUser | null>;
  /** The enrolment session of this request (`signIn: "passkey"` mode), or null. */
  enrolmentFromRequest(request: Request, options?: LookupOptions): Promise<EnrolmentUser | null>;
  enrolmentFromToken(token: string | undefined, options?: LookupOptions): Promise<EnrolmentUser | null>;
  /** Deletes expired codes, challenges, sessions and limit windows, and audit rows past retention. Also runs hourly. */
  purge(): Promise<PurgeCounts>;
  /** Ends every session of this user in this app (an admin action, or after an account change). */
  revokeUser(userId: string): Promise<number>;
  readonly cookieNames: Readonly<{ session: string; pending: string; challenge: string }>;
  readonly basePath: string;
  /** True in `signIn: "passkey"` mode. */
  readonly passkeyOnly: boolean;
}

const CODE_TTL_MS = 10 * 60_000;
/** How long an enrolment session lasts (`signIn: "passkey"` mode). */
const ENROLMENT_MS = 15 * 60_000;
const TEN_MIN = 600;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAppAuth(config: AppAuthConfig): AppAuth {
  const c = resolveConfig(config);
  const store = createStore(c);
  // D3: the last successful check per session, used only while the database is unreachable.
  const lastGood = new Map<string, { row: SessionRow; checkedAt: number }>();

  const localeOf = (v: unknown): Locale =>
    (LOCALES as readonly string[]).includes(String(v)) ? (v as Locale) : c.defaultLocale;

  function sessionCookie(token: string, expiresAt: number) {
    return setCookie(c.cookies.session, token, (expiresAt - c.now()) / 1000, c.secure);
  }

  async function startSession(userId: string, method: SessionMethod, previous: string | undefined) {
    if (previous && TOKEN.test(previous)) await store.revokeSession(tokenId(previous)); // rotation: no fixation
    const token = randomToken();
    const expiresAt = await store.createSession(
      tokenId(token),
      userId,
      method,
      method === "enrolment" ? ENROLMENT_MS : undefined,
    );
    return sessionCookie(token, expiresAt);
  }

  async function check(token: string | undefined, touch = true): Promise<(SessionRow & { id: string }) | null> {
    if (!token || !TOKEN.test(token)) return null;
    const id = tokenId(token);
    const now = c.now();
    let row: SessionRow | null;
    try {
      row = await store.session(id);
    } catch (err) {
      const cached = lastGood.get(id);
      if (cached && now - cached.checkedAt <= c.outageGraceMs && now < cached.row.expiresAt) {
        c.log.warn("app_auth.store_unavailable_grace", { error: (err as Error).name });
        return { ...cached.row, id };
      }
      lastGood.delete(id);
      c.log.error("app_auth.store_unavailable", { error: (err as Error).name });
      return null;
    }
    const valid = row && !row.revoked && !row.disabled && now < row.expiresAt && now - row.lastSeenAt <= c.idleMs;
    if (!row || !valid) {
      lastGood.delete(id);
      return null;
    }
    if (lastGood.size > 10_000) lastGood.clear();
    lastGood.set(id, { row, checkedAt: now });
    if (touch && now - row.lastSeenAt > 5 * 60_000) void store.touchSession(id).catch(() => {});
    return { ...row, id };
  }

  /** Recent enough for sensitive changes: a sign-in, or in passkey-only mode a passkey check, within `freshMinutes`. */
  const isFresh = (s: SessionRow) =>
    c.passkeyOnly
      ? s.passkeyCheckedAt !== null && c.now() - s.passkeyCheckedAt <= c.freshMs
      : c.now() - s.authenticatedAt <= c.freshMs;

  const asUser = (s: SessionRow): AuthUser | null =>
    s.method === "enrolment"
      ? null
      : {
          id: s.userId,
          email: s.email,
          fresh: isFresh(s),
          method: s.method,
          passkeyCheckedAt: s.passkeyCheckedAt,
        };

  const asEnrolment = (s: SessionRow): EnrolmentUser | null =>
    s.method === "enrolment" ? { id: s.userId, email: s.email, expiresAt: s.expiresAt } : null;

  async function limited(kind: string, value: string | null, max: number, windowSec: number) {
    if (value === null) return null;
    const r = await store.hit(kind, value, max, windowSec);
    return r.ok ? null : r.retryAfter;
  }

  const tooMany = (retryAfter: number) => json(429, { error: "rate_limited", retryAfter });

  // --- e-mail codes

  // Mail health, shared by every address: after a failed send, every request is told "try again later" for a minute,
  // known address or not, so the answer never depends on whether the address has an account.
  let mailDownUntil = 0;

  /**
   * Sends one code e-mail in the background, after the response. The global daily budget is counted here, only for an
   * e-mail actually sent: requests for unknown addresses never use it up (#475 review B1).
   */
  async function deliver(
    id: string,
    email: string,
    code: string,
    kind: "signin" | "register",
    locale: Locale,
    userId?: string,
  ) {
    try {
      const retry = await limited("send-global", "all", c.limits.sendGlobalPerDay, 86_400);
      if (retry !== null) {
        await store.consumeCode(id);
        c.log.warn("app_auth.global_send_budget_spent", {});
        void store.audit("code.send", "refused_send-global", userId);
        return;
      }
      const m = codeMessage(locale, c.appName, code, kind, c.host);
      await c.mailer.send({
        to: email,
        subject: m.subject,
        text: m.text,
        code,
        kind,
        locale,
        expiresInMinutes: CODE_TTL_MS / 60_000,
      });
      void store.audit("code.send", "sent", userId);
    } catch (err) {
      mailDownUntil = c.now() + 60_000;
      await store.consumeCode(id).catch(() => {});
      c.log.error("app_auth.mail_failed", { error: (err as Error).name });
      void store.audit("code.send", "mail_failed", userId);
    }
  }

  async function emailStart(request: Request, body: Record<string, unknown>): Promise<Response> {
    const email = normalizeEmail(body.email);
    if (!email) return json(400, { error: "invalid_email" });
    const purpose = body.intent === "register" ? "register" : "signin";
    const locale = localeOf(body.locale);
    const ip = clientIp(request, c.trustProxy);
    const L = c.limits;
    if (c.now() < mailDownUntil) return json(503, { error: "mail_unavailable" });
    // Spent global budget: refused for everyone alike. It is only read here; `deliver` counts real sends.
    const global = await store.peek("send-global", "all", 86_400);
    if (global.hits >= L.sendGlobalPerDay) {
      void store.audit("code.send", "refused_send-global");
      return tooMany(global.retryAfter);
    }
    // The same limits for every address, known or not: the answer must not tell them apart.
    for (const [kind, value, max, win] of [
      ["send-ip", ip, L.sendPerIp, TEN_MIN],
      ["send-cooldown", email, 1, L.sendCooldownSeconds],
      ["send-hour", email, L.sendPerHour, 3600],
      ["send-day", email, L.sendPerDay, 86_400],
    ] as const) {
      const retry = await limited(kind, value, max, win);
      if (retry !== null) {
        void store.audit("code.send", `refused_${kind}`);
        return tooMany(retry);
      }
    }
    const user = await store.userByEmail(email);
    // Who gets a code: an active account (sign in, or "register" for an address that already has one), or a new
    // address when sign-up is open. In passkey-only mode an account gets one only while it has no passkey (to enrol
    // one). Nobody else, but the response is the same.
    // The passkey count is read for every address (a nil id when unknown), so timing doesn't tell accounts apart.
    const passkeys = c.passkeyOnly ? await store.passkeyCount(user?.id ?? NIL_UUID) : 0;
    const send = user ? !user.disabled && passkeys === 0 : purpose === "register" && c.allowSignup;
    const kind: "signin" | "register" = user ? "signin" : "register";
    const token = randomToken();
    const id = tokenId(token);
    const code = sixDigitCode();
    // Earlier codes for this address stay valid: a stranger asking for a code must not void the one its owner is
    // typing (#475 review). The per-address limits bound how many are live; a redeemed code voids the rest.
    await store.insertCode(id, email, purpose, hmac(c.secret, "code", id, send ? code : randomToken()), CODE_TTL_MS);
    // The e-mail goes out after the response, so known and unknown addresses take the same time (#475 review B2).
    if (send) c.defer(deliver(id, email, code, kind, locale, user?.id));
    else void store.audit("code.send", "not_sent");
    return json(202, { ok: true, expiresIn: CODE_TTL_MS / 1000 }, [
      setCookie(c.cookies.pending, token, CODE_TTL_MS / 1000, c.secure),
    ]);
  }

  async function emailVerify(request: Request, body: Record<string, unknown>): Promise<Response> {
    const ip = clientIp(request, c.trustProxy);
    const retry = await limited("verify-ip", ip, c.limits.verifyPerIp, TEN_MIN);
    if (retry !== null) return tooMany(retry);
    const token = readCookie(request.headers.get("cookie"), c.cookies.pending);
    if (!token || !TOKEN.test(token)) return json(400, { error: "no_pending_code" });
    const code = typeof body.code === "string" ? body.code.replace(/\s/g, "") : "";
    if (!/^\d{6}$/.test(code)) return json(400, { error: "invalid_code" });
    const id = tokenId(token);
    const attempt = await store.attemptCode(id, c.limits.codeAttempts);
    if (!attempt.ok) {
      void store.audit("code.verify", attempt.reason);
      const status = attempt.reason === "too_many" ? 429 : 400;
      return json(status, { error: attempt.reason === "unknown" ? "no_pending_code" : attempt.reason }, [
        clearCookie(c.cookies.pending, c.secure),
      ]);
    }
    const match = attempt.codeHash !== null && sameHex(hmac(c.secret, "code", id, code), attempt.codeHash);
    if (!match) {
      const left = c.limits.codeAttempts - attempt.attempts;
      if (left <= 0) await store.consumeCode(id);
      void store.audit("code.verify", "wrong");
      return json(400, { error: "invalid_code", attemptsLeft: Math.max(0, left) });
    }
    if (!(await store.redeemCode(id))) return json(400, { error: "used" });
    await store.voidCodes(attempt.email);
    const existing = await store.userByEmail(attempt.email);
    if (existing?.disabled) {
      void store.audit("signin", "disabled", existing.id);
      return json(403, { error: "not_allowed" });
    }
    if (!existing && !c.allowSignup) return json(403, { error: "not_allowed" });
    // Passkey-only: a code never signs in an account that has a passkey (it got no code; this is a race).
    if (c.passkeyOnly && existing && (await store.passkeyCount(existing.id)) > 0) {
      void store.audit("signin", "code_refused_has_passkey", existing.id);
      return json(403, { error: "not_allowed" }, [clearCookie(c.cookies.pending, c.secure)]);
    }
    const { user, created } = await store.ensureUser(attempt.email);
    const method = c.passkeyOnly ? "enrolment" : "code";
    void store.audit(created ? "signup" : "signin", method, user.id);
    const cookie = await startSession(user.id, method, readCookie(request.headers.get("cookie"), c.cookies.session));
    return json(
      200,
      {
        user: { id: user.id, email: user.email },
        created,
        enrolment: c.passkeyOnly,
        returnTo: safeReturnPath(body.returnTo),
      },
      [cookie, clearCookie(c.cookies.pending, c.secure)],
    );
  }

  // --- passkeys

  async function passkeyLoginOptions(request: Request): Promise<Response> {
    const ip = clientIp(request, c.trustProxy);
    const retry = await limited("verify-ip", ip, c.limits.verifyPerIp, TEN_MIN);
    if (retry !== null) return tooMany(retry);
    const options = await generateAuthenticationOptions({ rpID: c.rpId, userVerification: "required" });
    const token = randomToken();
    await store.insertChallenge(tokenId(token), "passkey_login", options.challenge, null);
    return json(200, { options }, [setCookie(c.cookies.challenge, token, 300, c.secure)]);
  }

  /**
   * Verifies a passkey assertion against a challenge (user verification required) and moves the passkey's counter.
   * Returns the passkey, or null after auditing why. `owner`: the assertion must come from this user's passkey.
   */
  async function assertion(
    challenge: string,
    body: Record<string, unknown>,
    event: string,
    owner?: string,
  ): Promise<PasskeyRow | null> {
    const response = body.response as { id?: unknown } | undefined;
    const credentialId = typeof response?.id === "string" ? response.id : "";
    const key = credentialId ? await store.passkeyByCredential(credentialId) : null;
    if (!key || (owner !== undefined && key.userId !== owner)) {
      void store.audit(event, "unknown_credential", owner);
      return null;
    }
    try {
      const v = await verifyAuthenticationResponse({
        response: body.response as Parameters<typeof verifyAuthenticationResponse>[0]["response"],
        expectedChallenge: challenge,
        expectedOrigin: c.origin,
        expectedRPID: c.rpId,
        credential: {
          id: key.credentialId,
          publicKey: key.publicKey as Uint8Array<ArrayBuffer>,
          counter: key.counter,
          transports: key.transports,
        },
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error("not verified");
      await store.usePasskey(key.id, v.authenticationInfo.newCounter);
      return key;
    } catch (err) {
      c.log.warn("app_auth.passkey_failed", { error: (err as Error).name });
      void store.audit(event, "failed", key.userId);
      return null;
    }
  }

  async function passkeyLoginVerify(request: Request, body: Record<string, unknown>): Promise<Response> {
    const token = readCookie(request.headers.get("cookie"), c.cookies.challenge);
    const clear = clearCookie(c.cookies.challenge, c.secure);
    if (!token || !TOKEN.test(token)) return json(400, { error: "no_challenge" });
    const ch = await store.takeChallenge(tokenId(token), "passkey_login");
    if (!ch) return json(400, { error: "challenge_expired" }, [clear]);
    const key = await assertion(ch.challenge, body, "passkey.signin");
    if (!key) return json(400, { error: "passkey_failed" }, [clear]);
    const user = await store.userById(key.userId);
    if (!user || user.disabled) return json(403, { error: "not_allowed" }, [clear]);
    void store.audit("signin", "passkey", user.id);
    const cookie = await startSession(user.id, "passkey", readCookie(request.headers.get("cookie"), c.cookies.session));
    return json(200, { user: { id: user.id, email: user.email }, returnTo: safeReturnPath(body.returnTo) }, [
      cookie,
      clear,
    ]);
  }

  /** Step-up: options to re-check one of the signed-in user's own passkeys on the current session. */
  async function passkeyConfirmOptions(request: Request, session: SessionRow): Promise<Response> {
    const ip = clientIp(request, c.trustProxy);
    const retry = await limited("verify-ip", ip, c.limits.verifyPerIp, TEN_MIN);
    if (retry !== null) return tooMany(retry);
    const keys = await store.passkeys(session.userId);
    if (keys.length === 0) return json(409, { error: "no_passkey" });
    const options = await generateAuthenticationOptions({
      rpID: c.rpId,
      userVerification: "required",
      allowCredentials: keys.map((k) => ({ id: k.credentialId, transports: k.transports })),
    });
    const token = randomToken();
    await store.insertChallenge(tokenId(token), "passkey_confirm", options.challenge, session.userId);
    return json(200, { options }, [setCookie(c.cookies.challenge, token, 300, c.secure)]);
  }

  async function passkeyConfirmVerify(
    request: Request,
    session: SessionRow & { id: string },
    body: Record<string, unknown>,
  ): Promise<Response> {
    const token = readCookie(request.headers.get("cookie"), c.cookies.challenge);
    const clear = clearCookie(c.cookies.challenge, c.secure);
    if (!token || !TOKEN.test(token)) return json(400, { error: "no_challenge" });
    const ch = await store.takeChallenge(tokenId(token), "passkey_confirm");
    if (!ch || ch.userId !== session.userId) return json(400, { error: "challenge_expired" }, [clear]);
    const key = await assertion(ch.challenge, body, "passkey.confirm", session.userId);
    if (!key) return json(400, { error: "passkey_failed" }, [clear]);
    await store.markPasskeyChecked(session.id);
    lastGood.delete(session.id);
    void store.audit("passkey.confirm", "ok", session.userId);
    return json(200, { ok: true, passkeyCheckedAt: c.now() }, [clear]);
  }

  async function passkeyRegisterOptions(session: SessionRow): Promise<Response> {
    const existing = await store.passkeys(session.userId);
    const options = await generateRegistrationOptions({
      rpName: c.appName,
      rpID: c.rpId,
      userName: session.email,
      userID: new TextEncoder().encode(session.userId),
      attestationType: "none",
      excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    const token = randomToken();
    await store.insertChallenge(tokenId(token), "passkey_register", options.challenge, session.userId);
    return json(200, { options }, [setCookie(c.cookies.challenge, token, 300, c.secure)]);
  }

  async function passkeyRegisterVerify(
    request: Request,
    session: SessionRow & { id: string },
    body: Record<string, unknown>,
  ) {
    const token = readCookie(request.headers.get("cookie"), c.cookies.challenge);
    const clear = clearCookie(c.cookies.challenge, c.secure);
    if (!token || !TOKEN.test(token)) return json(400, { error: "no_challenge" });
    const ch = await store.takeChallenge(tokenId(token), "passkey_register");
    if (!ch || ch.userId !== session.userId) return json(400, { error: "challenge_expired" }, [clear]);
    let id: string;
    let name: string;
    try {
      const v = await verifyRegistrationResponse({
        response: body.response as Parameters<typeof verifyRegistrationResponse>[0]["response"],
        expectedChallenge: ch.challenge,
        expectedOrigin: c.origin,
        expectedRPID: c.rpId,
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error("not verified");
      const info = v.registrationInfo;
      name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "Passkey";
      id = await store.addPasskey({
        userId: session.userId,
        credentialId: info.credential.id,
        publicKey: info.credential.publicKey,
        counter: info.credential.counter,
        transports: info.credential.transports ?? [],
        deviceType: info.credentialDeviceType,
        backedUp: info.credentialBackedUp,
        name,
      });
    } catch (err) {
      c.log.warn("app_auth.passkey_register_failed", { error: (err as Error).name });
      void store.audit("passkey.add", "failed", session.userId);
      return json(400, { error: "passkey_failed" }, [clear]);
    }
    const enrolment = session.method === "enrolment";
    try {
      await c.onSecurityEvent({ type: "passkey.added", userId: session.userId, passkeyId: id, enrolment });
    } catch (err) {
      // The app could not record it: the passkey must not exist without its audit entry.
      await store.dropPasskey(id);
      c.log.error("app_auth.security_event_failed", { event: "passkey.added", error: (err as Error).name });
      void store.audit("passkey.add", "event_failed", session.userId);
      return json(503, { error: "unavailable" }, [clear]);
    }
    void store.audit("passkey.add", "ok", session.userId);
    if (!enrolment) return json(200, { passkey: { id, name } }, [clear]);
    // The enrolment session has done its one job: it ends, and the person signs in with the new passkey.
    await store.revokeSession(session.id);
    lastGood.delete(session.id);
    return json(200, { passkey: { id, name }, signInRequired: true }, [
      clear,
      clearCookie(c.cookies.session, c.secure),
    ]);
  }

  // --- the router

  // Expired rows are removed at most once an hour, in the background of a request.
  let lastPurge = 0;
  function maybePurge() {
    const now = c.now();
    if (now - lastPurge < 3600_000) return;
    lastPurge = now;
    void store
      .purge(c.auditRetentionMs)
      .catch((err) => c.log.warn("app_auth.purge_failed", { error: (err as Error).name }));
  }

  async function handle(request: Request): Promise<Response> {
    maybePurge();
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${c.basePath}/`)) return json(404, { error: "not_found" });
    const route = url.pathname.slice(c.basePath.length);
    const method = request.method.toUpperCase();
    try {
      if (method === "GET" && route === "/session") {
        const s = await check(readCookie(request.headers.get("cookie"), c.cookies.session));
        const enrolment = s ? asEnrolment(s) : null;
        return json(200, {
          user: s ? asUser(s) : null,
          ...(enrolment ? { enrolment: { email: enrolment.email, expiresAt: enrolment.expiresAt } } : {}),
        });
      }
      if (method === "GET" && route === "/passkeys") {
        const s = await check(readCookie(request.headers.get("cookie"), c.cookies.session));
        if (!s || s.method === "enrolment") return json(401, { error: "signed_out" });
        const list = await store.passkeys(s.userId);
        return json(200, {
          passkeys: list.map((p) => ({
            id: p.id,
            name: p.name,
            createdAt: new Date(p.createdAt).toISOString(),
            lastUsedAt: p.lastUsedAt === null ? null : new Date(p.lastUsedAt).toISOString(),
            backedUp: p.backedUp,
          })),
        });
      }
      if (method !== "POST") return json(405, { error: "method_not_allowed" });
      if (!sameOrigin(request, c.origin)) return json(403, { error: "cross_origin" });
      const body = await readJson(request);
      if (!body) return json(415, { error: "json_required" });

      switch (route) {
        case "/email/start":
          return await emailStart(request, body);
        case "/email/verify":
          return await emailVerify(request, body);
        case "/passkey/login/options":
          return await passkeyLoginOptions(request);
        case "/passkey/login/verify":
          return await passkeyLoginVerify(request, body);
      }

      const token = readCookie(request.headers.get("cookie"), c.cookies.session);
      const s = await check(token);
      if (!s) return json(401, { error: "signed_out" });
      if (s.method === "enrolment") {
        // An enrolment session may add a first passkey, or sign out; nothing else.
        if (route === "/passkey/register/options" || route === "/passkey/register/verify") {
          if ((await store.passkeyCount(s.userId)) > 0) return json(403, { error: "already_enrolled" });
          return route === "/passkey/register/options"
            ? await passkeyRegisterOptions(s)
            : await passkeyRegisterVerify(request, s, body);
        }
        if (route !== "/logout") return json(403, { error: "enrolment_only" });
      }
      const fresh = isFresh(s);
      switch (route) {
        case "/logout": {
          if (body.everywhere === true) {
            const n = await store.revokeUserSessions(s.userId);
            void store.audit("signout", `everywhere_${n}`, s.userId);
          } else {
            await store.revokeSession(s.id);
            void store.audit("signout", "local", s.userId);
          }
          lastGood.delete(s.id);
          return json(200, { ok: true }, [clearCookie(c.cookies.session, c.secure)]);
        }
        case "/passkey/register/options":
          if (!fresh) return json(403, { error: "fresh_required" });
          return await passkeyRegisterOptions(s);
        case "/passkey/register/verify":
          if (!fresh) return json(403, { error: "fresh_required" });
          return await passkeyRegisterVerify(request, s, body);
        case "/passkey/confirm/options":
          return await passkeyConfirmOptions(request, s);
        case "/passkey/confirm/verify":
          return await passkeyConfirmVerify(request, s, body);
        case "/passkeys/rename": {
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
          if (!name || typeof body.id !== "string") return json(400, { error: "invalid_request" });
          const ok = await store.renamePasskey(s.userId, body.id, name).catch(() => false);
          return ok ? json(200, { ok: true }) : json(404, { error: "not_found" });
        }
        case "/passkeys/delete": {
          if (!fresh) return json(403, { error: "fresh_required" });
          const passkeyId = body.id;
          if (typeof passkeyId !== "string" || !UUID.test(passkeyId)) return json(400, { error: "invalid_request" });
          // The app's event runs before the delete; if it throws, nothing is deleted (503 below).
          const result = await store.removePasskey(s.userId, passkeyId, c.passkeyOnly, () =>
            c.onSecurityEvent({ type: "passkey.removed", userId: s.userId, passkeyId }),
          );
          if (result === "last_passkey") return json(409, { error: "last_passkey" });
          if (result === "not_found") return json(404, { error: "not_found" });
          void store.audit("passkey.remove", "ok", s.userId);
          return json(200, { ok: true });
        }
      }
      return json(404, { error: "not_found" });
    } catch (err) {
      if (route === "/passkeys/delete") {
        c.log.error("app_auth.security_event_failed", { event: "passkey.removed", error: (err as Error).name });
      }
      c.log.error("app_auth.handler_failed", { route, error: (err as Error).name });
      return json(503, { error: "unavailable" });
    }
  }

  return {
    handle,
    async userFromRequest(request, options) {
      const s = await check(readCookie(request.headers.get("cookie"), c.cookies.session), options?.touch);
      return s ? asUser(s) : null;
    },
    async userFromToken(token, options) {
      const s = await check(token, options?.touch);
      return s ? asUser(s) : null;
    },
    async enrolmentFromRequest(request, options) {
      const s = await check(readCookie(request.headers.get("cookie"), c.cookies.session), options?.touch);
      return s ? asEnrolment(s) : null;
    },
    async enrolmentFromToken(token, options) {
      const s = await check(token, options?.touch);
      return s ? asEnrolment(s) : null;
    },
    revokeUser: (userId) => store.revokeUserSessions(userId),
    purge: () => store.purge(c.auditRetentionMs),
    cookieNames: c.cookies,
    basePath: c.basePath,
    passkeyOnly: c.passkeyOnly,
  };
}

/** A `Mailer` over the app's own SMTP server, with `@asafarim/smtp` (TLS or STARTTLS, certificates verified). */
export function smtpMailer(o: {
  host: string;
  port: number;
  security: SmtpSecurity;
  user?: string;
  password?: string;
  /** `Testora <no-reply@testora.cloud>` */
  from: string;
  /** The name announced in EHLO: the app's host. */
  heloName: string;
  ca?: string | Buffer;
}): Mailer {
  const client = new SmtpClient({
    host: o.host,
    port: o.port,
    security: o.security,
    user: o.user,
    password: o.password,
    heloName: o.heloName,
    ca: o.ca,
  });
  return {
    async send(m) {
      await client.send({ from: o.from, to: [m.to], subject: m.subject, text: m.text });
    },
  };
}

export type { ResolvedConfig };
