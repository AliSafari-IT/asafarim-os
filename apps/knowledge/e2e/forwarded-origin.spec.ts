/**
 * #455, on the real next-auth route handlers of the production build (`next start`): a request whose forwarded origin
 * differs from the server's own is rebuilt on the visitor's origin (`forwardedOrigin`). It must stay a NextRequest,
 * because next-auth reads `request.nextUrl` whenever AUTH_URL is set; as a plain Request it answered 500.
 *
 * Two servers from the same build (playwright.config.ts): one with AUTH_URL (http://localhost:4141), one without
 * (http://localhost:4142). Each gets GET /session, GET /csrf and POST /signin/asafarim with no forwarded host, the
 * server's own (matching), the dev gateway's and a foreign one (differing).
 *
 * What the origin then is, the trusted-proxy assumption made visible:
 *  - with AUTH_URL, next-auth replaces the request's origin with AUTH_URL: the forwarded host never reaches Auth.js;
 *  - without it, Auth.js (`trustHost`) builds redirect_uri from the forwarded host. Production relies on its proxy
 *    overwriting X-Forwarded-Host (Caddy's `reverse_proxy` does) and identity refusing an unregistered redirect_uri.
 *    Knowledge's own post-sign-in return stays on a configured origin either way (lib/site.ts signInOrigins).
 */
import { expect, test, type APIRequestContext } from "@playwright/test";
import { NO_AUTH_URL_PORT } from "../playwright.config";

const WITH_PORT = Number(process.env.KNOWLEDGE_E2E_PORT ?? 4141);
const CALLBACK_COOKIE = "authjs.callback-url";

const servers = [
  { name: "with AUTH_URL", origin: `http://localhost:${WITH_PORT}`, authUrl: true },
  { name: "without AUTH_URL", origin: `http://localhost:${NO_AUTH_URL_PORT}`, authUrl: false },
] as const;

const forwarded = (origin: string) =>
  [
    { name: "no forwarded host", host: undefined },
    { name: "matching forwarded host", host: new URL(origin).host },
    { name: "dev gateway forwarded host", host: "knowledge.localhost:8080" },
    { name: "foreign forwarded host", host: "evil.example" },
  ] as const;

async function authRoutes(api: APIRequestContext, host: string | undefined) {
  const headers: Record<string, string> = host ? { "x-forwarded-host": host } : {};
  const session = await api.get("/api/auth/session", { headers });
  const csrf = await api.get("/api/auth/csrf", { headers });
  const { csrfToken } = csrf.ok() ? ((await csrf.json()) as { csrfToken: string }) : { csrfToken: "" };
  const signin = await api.post("/api/auth/signin/asafarim", {
    headers,
    form: { csrfToken, callbackUrl: "/studio" },
    maxRedirects: 0,
  });
  const stored = (await api.storageState()).cookies.find((c) => c.name === CALLBACK_COOKIE)?.value;
  return { session, csrf, signin, stored: stored && decodeURIComponent(stored) };
}

for (const server of servers) {
  test.describe(`auth routes ${server.name} (#455)`, () => {
    for (const f of forwarded(server.origin)) {
      test(f.name, async ({ playwright }) => {
        const api = await playwright.request.newContext({ baseURL: server.origin });
        try {
          const { session, csrf, signin, stored } = await authRoutes(api, f.host);
          // The bug: 500 on every auth route once the forwarded origin differs and AUTH_URL is set.
          expect(session.status(), "GET /api/auth/session").toBe(200);
          expect(csrf.status(), "GET /api/auth/csrf").toBe(200);
          expect(signin.status(), "POST /api/auth/signin/asafarim").toBe(302);

          const authorize = new URL(signin.headers().location!);
          expect(authorize.origin).toBe("http://localhost:4198"); // off to identity
          const redirectUri = new URL(authorize.searchParams.get("redirect_uri")!);
          const expectedAuthJsOrigin = server.authUrl || !f.host ? server.origin : `http://${f.host}`;
          expect(redirectUri.origin, "Auth.js's redirect_uri origin").toBe(expectedAuthJsOrigin);

          // Knowledge's own return: the request's origin only when configured; here only the server's own is.
          expect(stored).toBe(`${server.origin}/studio`);
        } finally {
          await api.dispose();
        }
      });
    }
  });
}
