import { forwardedOrigin } from "@asafarim/app-sdk";
import { NextRequest } from "next/server";
import { oidc } from "@/lib/auth";
import { authMode } from "@/lib/auth-mode";

// OIDC: Auth.js. Behind the OS gateway the route handler's own origin isn't the visitor's: see withForwardedOrigin.
// A NextRequest, not a plain Request, when the origin is rewritten: next-auth reads `nextUrl` whenever AUTH_URL is set
// (#455).
// app-auth (#481): @asafarim/app-auth's handlers (e-mail codes, passkeys, session, logout), on Knowledge's own origin.
const visitor = (url: URL, request: NextRequest) => new NextRequest(url, request);

async function handle(request: NextRequest, method: "GET" | "POST"): Promise<Response> {
  if (authMode() === "app-auth") {
    const { knowledgeAppAuth } = await import("@/lib/app-auth");
    return knowledgeAppAuth().auth.handle(request);
  }
  return forwardedOrigin(oidc().nextAuth.handlers[method], visitor)(request);
}

export const GET = (request: NextRequest) => handle(request, "GET");
export const POST = (request: NextRequest) => handle(request, "POST");
