/**
 * The OIDC client: discovery, authorization code flow with PKCE (S256), state and nonce, exact redirect URI, ID-token
 * validation, refresh, userinfo, RP-initiated logout URLs, and signed back-channel logout token validation.
 *
 * All protocol and crypto work is done by `openid-client` (and `jose` for the logout token). Nothing here implements a
 * signature check, a PKCE derivation or a JWT parser.
 */
import * as jose from "jose";
import * as client from "openid-client";
import {
  AuthorizationError,
  IdentityUnavailableError,
  InvalidConfigError,
  InvalidStateError,
  LogoutTokenInvalidError,
  type LogoutTokenTiming,
  ProviderRejectedError,
  TokenValidationError,
  type TokenValidationReason,
} from "./errors.js";
import { CLOCK_TOLERANCE_SEC } from "./bounds.js";
import { endSessionUrl } from "./origin.js";
import type { IdentityKey, ProviderClaims, ValidatedIdentity } from "./types.js";

export const BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";

export interface OidcClientOptions {
  /** The issuer, exactly as the provider publishes it (for example `https://id.asafarim.site`). */
  issuer: string;
  clientId: string;
  /** Omit for a public client (PKCE only). */
  clientSecret?: string;
  /** Exact, configured. Never derived from a request. */
  redirectUri: string;
  /** Default `["openid", "email", "profile", "offline_access"]`. `offline_access` makes the provider issue a refresh token. */
  scope?: readonly string[];
  /** Expected ID token signature algorithm. Default `ES256` (what core/identity signs with). */
  idTokenSigningAlg?: string;
  /** Accepted logout token algorithms. Default `["ES256"]`. `none` and symmetric algorithms are always refused. */
  logoutTokenAlgorithms?: readonly string[];
  /** Back-channel logout tokens older than this are refused. Default 120 000. */
  logoutTokenMaxAgeMs?: number;
  /** Default `post_logout_redirect_uri` for the end-session URL. Must be registered with the provider. */
  postLogoutRedirectUri?: string;
  /** Per-request timeout towards the provider. Default 5 000. */
  timeoutMs?: number;
  /** Permit an `http:` issuer. Only for local development and tests; refused for any non-loopback host. */
  allowInsecureHttp?: boolean;
  /** Replace the HTTP transport (tests, proxies). Receives the same arguments as `fetch`. */
  fetch?: typeof fetch;
  /**
   * The clock (ms) for the checks THIS adapter performs with jose: the ID token's extra signature check (`exp`, `nbf`)
   * and the whole back-channel logout token check (`iat` age and future, `exp`, `nbf`). Default `Date.now`; pass the
   * runtime's `deps.now` so both agree. It does NOT move openid-client's own checks during the code exchange and refresh
   * (`exp`, `nbf`, `auth_time` + `max_age`), which always use the wall clock. All use {@link CLOCK_TOLERANCE_SEC}.
   */
  now?: () => number;
}

export interface AuthorizationRequest {
  state: string;
  nonce: string;
  codeChallenge: string;
  /** Seconds. Always sent, so the ID token carries `auth_time`. */
  maxAge?: number;
  prompt?: readonly ("none" | "login" | "consent" | "select_account")[];
  uiLocales?: string;
  /** App-chosen, allow-listed authorization parameters. The runtime does not invent provider parameters. */
  extra?: Readonly<Record<string, string>>;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Seconds. */
  expiresIn: number;
}

export interface UserinfoResult {
  sub: string;
  email?: string;
  /**
   * Every claim the provider returned, `sub` already checked against the session (#443). Optional so other
   * `OidcClient` implementations keep compiling; when absent the runtime uses `{ sub }`, which grants nothing.
   */
  claims?: ProviderClaims;
}

export interface LogoutTokenClaims {
  jti: string;
  /** Seconds. */
  iat: number;
  sid?: string;
  sub?: string;
}

export interface OidcClient {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  newPkce(): Promise<{ verifier: string; challenge: string }>;
  newState(): string;
  newNonce(): string;
  authorizationUrl(r: AuthorizationRequest): Promise<URL>;
  /** Exchange the code from the callback. `callbackUrl` must be the configured redirect URI plus the response parameters. */
  exchange(
    callbackUrl: URL,
    checks: { state: string; nonce: string; verifier: string; maxAge?: number },
  ): Promise<ValidatedIdentity>;
  refresh(refreshToken: string, expectedSub: string): Promise<TokenSet>;
  userinfo(accessToken: string, expectedSub: string): Promise<UserinfoResult>;
  /** The provider's end-session URL (discovery), else the conventional `<issuer>/session/end`. Never throws. */
  endSessionUrl(o?: { postLogoutRedirectUri?: string | null }): Promise<string>;
  validateLogoutToken(token: string): Promise<LogoutTokenClaims>;
}

const DEFAULT_SCOPE = ["openid", "email", "profile", "offline_access"] as const;
const FORBIDDEN_ALGS = new Set(["none", "HS256", "HS384", "HS512"]);
const MAX_TOKEN_LENGTH = 16 * 1024;

function isLoopback(u: URL): boolean {
  return (
    u.hostname === "localhost" ||
    u.hostname === "127.0.0.1" ||
    u.hostname === "[::1]" ||
    u.hostname.endsWith(".localhost")
  );
}

/** Duck-typed so the mapping does not depend on which package exports an error class. */
interface OauthErrorShape {
  name?: string;
  code?: string;
  status?: number;
  error?: string;
  cause?: { claim?: string; code?: string; status?: number; error?: string } | unknown;
}

function claimReason(e: OauthErrorShape): TokenValidationReason {
  // openid-client wraps oauth4webapi's OperationProcessingError, whose own `cause` carries the claim name.
  const wrapped = (e.cause ?? {}) as { claim?: string; cause?: { claim?: string } };
  switch (wrapped.cause?.claim ?? wrapped.claim) {
    case "iss":
      return "issuer";
    case "aud":
    case "azp":
      return "audience";
    case "nonce":
      return "nonce";
    case "auth_time":
      return "auth_time";
    case "exp":
    case "iat":
    case "nbf":
      return "expired";
    default:
      return "claims";
  }
}

/** Map anything the library throws to a typed error without carrying its message (which can contain request data). */
export function mapProviderError(err: unknown): Error {
  const e = (err ?? {}) as OauthErrorShape;
  // Matched on oauth4webapi's `code`, never only on `name`: the library sets `name` from `this.constructor.name`,
  // which a minifying bundler (a Next.js production build) renames. A revoked token's 401 challenge then looked like
  // an unknown error, i.e. an Identity outage, and a signed-out app kept its session in an "unavailable" state.
  if (e.code === "OAUTH_AUTHORIZATION_RESPONSE_ERROR" || e.name === "AuthorizationResponseError")
    return new AuthorizationError(safeOauthCode(e.error));
  if (e.code === "OAUTH_RESPONSE_BODY_ERROR" || e.name === "ResponseBodyError") {
    const status = typeof e.status === "number" ? e.status : 0;
    if (status >= 500 || status === 0) return new IdentityUnavailableError();
    if (e.error === "invalid_grant") return new ProviderRejectedError("invalid_grant");
    if (e.error === "invalid_client") return new ProviderRejectedError("client_rejected");
    return new ProviderRejectedError("invalid_token");
  }
  if (e.code === "OAUTH_WWW_AUTHENTICATE_CHALLENGE" || e.name === "WWWAuthenticateChallengeError")
    return new ProviderRejectedError("invalid_token");
  const code = e.code ?? "";
  if (code === "OAUTH_JWT_TIMESTAMP_CHECK_FAILED") return new TokenValidationError("expired");
  if (code === "OAUTH_JWT_CLAIM_COMPARISON_FAILED") return new TokenValidationError(claimReason(e));
  if (
    code === "OAUTH_JWT_VALIDATION_FAILED" ||
    code === "OAUTH_JWKS_ERROR" ||
    code === "OAUTH_SIGNATURE_VERIFICATION_FAILED"
  )
    return new TokenValidationError("signature");
  if (code === "OAUTH_UNSUPPORTED_OPERATION" || code === "OAUTH_JWT_ALG_NOT_ALLOWED")
    return new TokenValidationError("alg");
  if (
    code === "OAUTH_PARAMETER_MISSING" ||
    code === "OAUTH_INVALID_RESPONSE" ||
    code === "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED"
  )
    return new TokenValidationError("claims");
  if (e.name === "AbortError" || e.name === "TimeoutError" || err instanceof TypeError)
    return new IdentityUnavailableError();
  // Unknown: a transport problem is more likely than a protocol one when nothing else matched.
  return new IdentityUnavailableError();
}

const OAUTH_ERROR_CODES = new Set([
  "access_denied",
  "login_required",
  "consent_required",
  "interaction_required",
  "account_selection_required",
  "invalid_request",
  "unauthorized_client",
  "unsupported_response_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
]);
function safeOauthCode(code: unknown): string {
  return typeof code === "string" && OAUTH_ERROR_CODES.has(code) ? code : "provider_error";
}

export function createOidcClient(opts: OidcClientOptions): OidcClient {
  let issuerUrl: URL;
  let redirect: URL;
  try {
    issuerUrl = new URL(opts.issuer);
    redirect = new URL(opts.redirectUri);
  } catch {
    throw new InvalidConfigError("issuer and redirectUri must be absolute URLs");
  }
  if (!opts.clientId) throw new InvalidConfigError("clientId is required");
  for (const [label, u] of [
    ["issuer", issuerUrl],
    ["redirectUri", redirect],
  ] as const) {
    if (u.username || u.password) throw new InvalidConfigError(`${label} must not contain credentials`);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && opts.allowInsecureHttp && isLoopback(u)))
      throw new InvalidConfigError(`${label} must be https (http only for loopback with allowInsecureHttp)`);
  }
  if (redirect.search || redirect.hash) throw new InvalidConfigError("redirectUri must not carry a query or fragment");
  const issuer = opts.issuer.replace(/\/$/, "");
  const scope = [...(opts.scope ?? DEFAULT_SCOPE)];
  if (!scope.includes("openid")) throw new InvalidConfigError("scope must include openid");
  const idTokenAlg = opts.idTokenSigningAlg ?? "ES256";
  const logoutAlgs = [...(opts.logoutTokenAlgorithms ?? ["ES256"])];
  if (logoutAlgs.length === 0 || logoutAlgs.some((a) => FORBIDDEN_ALGS.has(a)))
    throw new InvalidConfigError("logoutTokenAlgorithms must be asymmetric");
  const timeoutMs = opts.timeoutMs ?? 5000;
  const logoutMaxAgeSec = Math.ceil((opts.logoutTokenMaxAgeMs ?? 120_000) / 1000);
  const now = opts.now ?? Date.now;
  const nowSec = () => Math.floor(now() / 1000);

  const customFetch = opts.fetch
    ? (url: string, o: client.CustomFetchOptions) =>
        opts.fetch!(url, {
          method: o.method,
          headers: o.headers,
          body: o.body as unknown as RequestInit["body"],
          redirect: o.redirect,
          signal: o.signal,
        } as RequestInit)
    : undefined;

  let cached: { config: client.Configuration; at: number } | undefined;
  let inflight: Promise<client.Configuration> | undefined;
  let jwks: ReturnType<typeof jose.createRemoteJWKSet> | undefined;

  async function configuration(): Promise<client.Configuration> {
    if (cached && Date.now() - cached.at < 3600_000) return cached.config;
    inflight ??= (async () => {
      try {
        const config = await client.discovery(
          issuerUrl,
          opts.clientId,
          // P1d: openid-client's own exp / nbf / auth_time + max_age checks use the same tolerance (its default is 30 s).
          { id_token_signed_response_alg: idTokenAlg, [client.clockTolerance]: CLOCK_TOLERANCE_SEC },
          opts.clientSecret ? client.ClientSecretBasic(opts.clientSecret) : client.None(),
          {
            timeout: Math.ceil(timeoutMs / 1000),
            ...(opts.allowInsecureHttp ? { execute: [client.allowInsecureRequests] } : {}),
            ...(customFetch ? { [client.customFetch]: customFetch } : {}),
          },
        );
        cached = { config, at: Date.now() };
        jwks = undefined;
        return config;
      } catch (err) {
        throw mapProviderError(err);
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  }

  async function remoteKeys(): Promise<ReturnType<typeof jose.createRemoteJWKSet>> {
    const config = await configuration();
    const uri = config.serverMetadata().jwks_uri;
    if (!uri) throw new TokenValidationError("signature");
    jwks ??= jose.createRemoteJWKSet(new URL(uri), {
      timeoutDuration: timeoutMs,
      ...(customFetch ? { [jose.customFetch]: (url: string, o: RequestInit) => opts.fetch!(url, o) } : {}),
    });
    return jwks;
  }

  /**
   * openid-client may rely on TLS for an ID token received straight from the token endpoint (OIDC Core 3.1.3.7). We also
   * verify the signature against the provider's published keys, so a token is never trusted on transport alone.
   */
  async function verifyIdTokenSignature(idToken: string): Promise<void> {
    try {
      await jose.jwtVerify(idToken, await remoteKeys(), {
        issuer,
        audience: opts.clientId,
        algorithms: [idTokenAlg],
        clockTolerance: CLOCK_TOLERANCE_SEC,
        currentDate: new Date(now()),
      });
    } catch (err) {
      if (err instanceof IdentityUnavailableError || err instanceof TokenValidationError) throw err;
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code !== "string" || code === "ERR_JWKS_TIMEOUT") throw new IdentityUnavailableError();
      if (code === "ERR_JOSE_ALG_NOT_ALLOWED") throw new TokenValidationError("alg");
      if (code === "ERR_JWT_EXPIRED") throw new TokenValidationError("expired");
      if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED") throw new TokenValidationError("claims");
      throw new TokenValidationError("signature");
    }
  }

  const stringClaim = (v: unknown, max = 256): string | undefined =>
    typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;

  return {
    issuer,
    clientId: opts.clientId,
    redirectUri: redirect.href,

    async newPkce() {
      const verifier = client.randomPKCECodeVerifier();
      return { verifier, challenge: await client.calculatePKCECodeChallenge(verifier) };
    },
    newState: () => client.randomState(),
    newNonce: () => client.randomNonce(),

    async authorizationUrl(r) {
      const config = await configuration();
      const params: Record<string, string> = {
        ...r.extra,
        redirect_uri: redirect.href,
        scope: scope.join(" "),
        response_type: "code",
        state: r.state,
        nonce: r.nonce,
        code_challenge: r.codeChallenge,
        code_challenge_method: "S256",
      };
      if (r.maxAge !== undefined) params.max_age = String(Math.max(0, Math.floor(r.maxAge)));
      const prompt = new Set(r.prompt ?? []);
      // The provider only issues a refresh token when consent was part of the request.
      if (scope.includes("offline_access") && !prompt.has("none")) prompt.add("consent");
      if (prompt.size) params.prompt = [...prompt].join(" ");
      if (r.uiLocales) params.ui_locales = r.uiLocales;
      return client.buildAuthorizationUrl(config, params);
    },

    async exchange(callbackUrl, checks) {
      if (callbackUrl.origin + callbackUrl.pathname !== redirect.origin + redirect.pathname)
        throw new InvalidStateError("bad_callback");
      const states = callbackUrl.searchParams.getAll("state");
      if (states.length !== 1 || states[0] !== checks.state) throw new InvalidStateError("state_mismatch");
      const config = await configuration();
      let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
      try {
        tokens = await client.authorizationCodeGrant(config, callbackUrl, {
          expectedState: checks.state,
          expectedNonce: checks.nonce,
          pkceCodeVerifier: checks.verifier,
          idTokenExpected: true,
          ...(checks.maxAge !== undefined ? { maxAge: checks.maxAge } : {}),
        });
      } catch (err) {
        throw mapProviderError(err);
      }
      if (typeof tokens.id_token !== "string") throw new TokenValidationError("claims");
      await verifyIdTokenSignature(tokens.id_token);
      const claims = tokens.claims();
      const sub = stringClaim(claims?.sub);
      const iss = stringClaim(claims?.iss, 2048);
      const accessToken = stringClaim(tokens.access_token, MAX_TOKEN_LENGTH);
      if (!claims || !sub || !iss || !accessToken) throw new TokenValidationError("claims");
      if (iss !== issuer) throw new TokenValidationError("issuer");
      const authTime =
        typeof claims.auth_time === "number" && Number.isFinite(claims.auth_time) ? claims.auth_time : undefined;
      if (authTime === undefined) throw new TokenValidationError("auth_time");
      const sid = stringClaim(claims.sid);
      const amr = Array.isArray(claims.amr)
        ? claims.amr.filter((x): x is string => typeof x === "string").slice(0, 16)
        : undefined;
      const acr = stringClaim(claims.acr);
      const email = stringClaim(claims.email, 320);
      const refreshToken = stringClaim(tokens.refresh_token, MAX_TOKEN_LENGTH);
      const expiresIn = typeof tokens.expires_in === "number" && tokens.expires_in > 0 ? tokens.expires_in : 0;
      if (!expiresIn) throw new TokenValidationError("claims");
      const identityKey: IdentityKey = { iss, sub };
      return {
        identityKey,
        ...(sid ? { sid } : {}),
        authTime,
        issuedAt: typeof claims.iat === "number" ? claims.iat : nowSec(),
        ...(amr ? { amr } : {}),
        ...(acr ? { acr } : {}),
        ...(email ? { emailHint: email } : {}),
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        expiresIn,
      };
    },

    async refresh(refreshToken, expectedSub) {
      const config = await configuration();
      try {
        const t = await client.refreshTokenGrant(config, refreshToken);
        const accessToken = stringClaim(t.access_token, MAX_TOKEN_LENGTH);
        const next = t.refresh_token === undefined ? undefined : stringClaim(t.refresh_token, MAX_TOKEN_LENGTH);
        if (!accessToken || (t.refresh_token !== undefined && !next)) throw new TokenValidationError("claims");
        if (typeof t.expires_in !== "number" || !(t.expires_in > 0)) throw new TokenValidationError("claims");
        // The provider has already rotated the refresh token. A key-set OUTAGE while checking the optional ID token must not
        // throw those tokens away (the next refresh would be invalid_grant and end the session); a bad signature still does.
        if (typeof t.id_token === "string") {
          try {
            await verifyIdTokenSignature(t.id_token);
          } catch (err) {
            if (!(err instanceof IdentityUnavailableError)) throw err;
          }
        }
        const idClaims = t.claims();
        if (idClaims && idClaims.sub !== expectedSub) throw new ProviderRejectedError("subject_mismatch");
        return { accessToken, ...(next ? { refreshToken: next } : {}), expiresIn: t.expires_in };
      } catch (err) {
        if (err instanceof TokenValidationError || err instanceof ProviderRejectedError) throw err;
        throw mapProviderError(err);
      }
    },

    async userinfo(accessToken, expectedSub) {
      const config = await configuration();
      try {
        const info = await client.fetchUserInfo(config, accessToken, expectedSub);
        const email = stringClaim(info.email, 320);
        const claims = Object.freeze({ ...(info as Record<string, unknown>), sub: info.sub }) as ProviderClaims;
        return { sub: info.sub, ...(email ? { email } : {}), claims };
      } catch (err) {
        const e = err as OauthErrorShape;
        // A different subject is the provider telling us this is not the same person.
        if (e?.code === "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED") throw new ProviderRejectedError("subject_mismatch");
        throw mapProviderError(err);
      }
    },

    async endSessionUrl(o) {
      // An explicit null means "no return address"; leaving it out means the configured default.
      const post =
        o && "postLogoutRedirectUri" in o ? (o.postLogoutRedirectUri ?? null) : (opts.postLogoutRedirectUri ?? null);
      try {
        const config = await configuration();
        const params: Record<string, string> = { client_id: opts.clientId };
        if (post) params.post_logout_redirect_uri = post;
        return client.buildEndSessionUrl(config, params).href;
      } catch {
        return endSessionUrl({ issuer, clientId: opts.clientId, postLogoutRedirectUri: post });
      }
    },

    async validateLogoutToken(token) {
      if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH)
        throw new LogoutTokenInvalidError();
      try {
        const keys = await remoteKeys();
        const { payload } = await jose.jwtVerify(token, keys, {
          issuer,
          audience: opts.clientId,
          algorithms: logoutAlgs,
          maxTokenAge: logoutMaxAgeSec,
          // P1d: accepted age is therefore up to logoutMaxAgeSec + 60 s (180 s by default), and iat up to 60 s ahead.
          clockTolerance: CLOCK_TOLERANCE_SEC,
          currentDate: new Date(now()),
          requiredClaims: ["iat", "jti", "events"],
        });
        // OIDC Back-Channel Logout 1.0 §2.6.
        if ("nonce" in payload) throw new LogoutTokenInvalidError();
        const events = payload.events as Record<string, unknown> | undefined;
        if (!events || typeof events !== "object" || Array.isArray(events)) throw new LogoutTokenInvalidError();
        const ev = events[BACKCHANNEL_LOGOUT_EVENT];
        if (!ev || typeof ev !== "object" || Array.isArray(ev)) throw new LogoutTokenInvalidError();
        const jti = stringClaim(payload.jti, 400);
        const sid = payload.sid === undefined ? undefined : stringClaim(payload.sid);
        const sub = payload.sub === undefined ? undefined : stringClaim(payload.sub);
        if (!jti || typeof payload.iat !== "number") throw new LogoutTokenInvalidError();
        if (payload.sid !== undefined && !sid) throw new LogoutTokenInvalidError();
        if (payload.sub !== undefined && !sub) throw new LogoutTokenInvalidError();
        if (!sid && !sub) throw new LogoutTokenInvalidError();
        return { jti, iat: payload.iat, ...(sid ? { sid } : {}), ...(sub ? { sub } : {}) };
      } catch (err) {
        // An outage fetching the key set is not "invalid token": the sender may retry. Everything else is.
        if (err instanceof IdentityUnavailableError) throw err;
        const code = (err as { code?: unknown } | null)?.code;
        if (typeof code !== "string" || code === "ERR_JWKS_TIMEOUT") throw new IdentityUnavailableError();
        throw new LogoutTokenInvalidError(logoutTiming(err, nowSec()));
      }
    },
  };
}

/**
 * P1d (AUTH-P1-R09 F4): a bounded category for a refused logout token. jose checks claims only AFTER the signature, so a
 * time-claim error means a provider-signed token; only a future `iat` gets a magnitude. No claim value leaves otherwise.
 */
function logoutTiming(err: unknown, nowSec: number): LogoutTokenTiming {
  const e = err as { code?: unknown; claim?: unknown; payload?: { iat?: unknown } } | null;
  if (e?.code === "ERR_JWT_EXPIRED") return { category: e.claim === "iat" ? "too_old" : "expired" };
  if (e?.code === "ERR_JWT_CLAIM_VALIDATION_FAILED") {
    if (e.claim === "nbf") return { category: "not_yet_valid" };
    const iat = e.payload?.iat;
    if (e.claim === "iat" && typeof iat === "number" && Number.isFinite(iat) && iat > nowSec)
      return { category: "future_iat", aheadSeconds: Math.min(3600, Math.ceil(iat - nowSec)) };
  }
  return { category: "invalid" };
}
