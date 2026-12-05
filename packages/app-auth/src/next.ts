/**
 * `@asafarim/app-auth/next`: the Next.js App Router glue.
 *
 *   // app/api/auth/[...auth]/route.ts
 *   import { routeHandlers } from "@asafarim/app-auth/next";
 *   export const { GET, POST } = routeHandlers(auth);
 *
 *   // a server component or route handler
 *   const user = await currentUser(auth);   // { id, email, fresh } | null
 */
import { cookies } from "next/headers.js";

import type { AppAuth, AuthUser } from "./server.ts";

export function routeHandlers(auth: AppAuth): {
  GET: (r: Request) => Promise<Response>;
  POST: (r: Request) => Promise<Response>;
} {
  const handler = (request: Request) => auth.handle(request);
  return { GET: handler, POST: handler };
}

/** The signed-in user of the current request, from its session cookie. */
export async function currentUser(auth: AppAuth): Promise<AuthUser | null> {
  const jar = await cookies();
  return auth.userFromToken(jar.get(auth.cookieNames.session)?.value);
}
