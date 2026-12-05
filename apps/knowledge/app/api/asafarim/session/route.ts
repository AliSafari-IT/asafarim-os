/**
 * GET /api/asafarim/session (ACCESS_SESSION_PATH): where the OS gateway sends a browser whose access
 * token is missing or has expired. Signed in → a fresh short-lived token cookie, then back to `?next=`;
 * not signed in → sign-in first.
 */
import { createSessionHandler } from "@asafarim/app-sdk";
import { auth } from "@/lib/auth";
import { authMode } from "@/lib/auth-mode";
import { getPlatform } from "@/lib/platform";

export const dynamic = "force-dynamic";

const handler = createSessionHandler({
  subject: async () => (await auth())?.user?.id ?? undefined,
  mintToken: (subject) => getPlatform().access.mintToken(subject),
});

// The OS gateway's access-token renewal: OIDC mode only. app-auth (#481) has no gateway token to mint.
export const GET = (request: Request) =>
  authMode() === "app-auth"
    ? new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
    : handler(request);
