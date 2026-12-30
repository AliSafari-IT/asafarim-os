import type { Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { createRedisStore } from "@asafarim/auth-runtime/stores/redis";
import { createSessionRuntime } from "@asafarim/auth-runtime/session";
import { createOidcClient } from "@asafarim/auth-runtime/oidc";
import { centralSessionCookieName } from "@asafarim/auth-runtime/authjs-central";
import { encode } from "next-auth/jwt";

/**
 * Signs a page in as a seeded person: a signed Auth.js cookie linked to an encrypted Redis session and the UI-only
 * Identity fixture. Real SSO is tested in Flow's OS suite.
 */
const COOKIE = centralSessionCookieName("knowledge");

export async function signIn(page: Page, subject: string) {
  const secret = "knowledge-e2e-only-not-a-secret";
  const redis = new Redis(process.env.KNOWLEDGE_E2E_REDIS_URL ?? "redis://localhost:6379/10");
  const store = createRedisStore({
    redis,
    secret: createHash("sha256").update(secret).digest(),
    prefix: "central-auth:knowledge",
  });
  let centralSessionId: string;
  try {
    const issuer = "http://localhost:4198";
    const runtime = createSessionRuntime({
      origin: "http://localhost:4141",
      store,
      flows: store,
      bounds: { absoluteMs: 43200000, idleMs: null, freshMs: 300000, revalidateMs: 1 },
      oidc: createOidcClient({
        issuer,
        clientId: "knowledge",
        redirectUri: "http://localhost:4141/api/auth/callback/asafarim",
        allowInsecureHttp: true,
      }),
    });
    centralSessionId = (
      await runtime.adopt({
        identityKey: { iss: issuer, sub: subject },
        authTime: Math.floor(Date.now() / 1000),
        issuedAt: Math.floor(Date.now() / 1000),
        accessToken: subject,
        expiresIn: 3600,
      })
    ).sessionId;
  } finally {
    await redis.quit();
  }
  const value = await encode({
    token: { centralSessionId, sub: subject, name: "Lena Learner", signedInAt: Math.floor(Date.now() / 1000) },
    secret: "knowledge-e2e-only-not-a-secret",
    salt: COOKIE,
  });
  await page
    .context()
    .addCookies([
      { name: COOKIE, value, domain: "localhost", path: "/", httpOnly: true, secure: true, sameSite: "Lax" },
    ]);
}
