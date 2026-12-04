import { forwardedOrigin } from "@asafarim/app-sdk";
import { NextRequest } from "next/server";
import { handlers } from "@/lib/auth";

// Behind the OS gateway the route handler's own origin isn't the visitor's: see withForwardedOrigin.
// A NextRequest, not a plain Request, when the origin is rewritten: next-auth reads `nextUrl` whenever AUTH_URL is set
// (#455).
const visitor = (url: URL, request: NextRequest) => new NextRequest(url, request);
export const GET = forwardedOrigin(handlers.GET, visitor);
export const POST = forwardedOrigin(handlers.POST, visitor);
