/**
 * One place that decides what a request may do: signed in? app active? does the person hold the
 * permission? The permission comes from core-api via the SDK (granted by an admin), never from the
 * sign-in token. When the OS gateway issued the person's short-lived access token, the check uses that
 * token, so the app and the gateway agree.
 */
import { ACCESS_COOKIE_NAME, isAccessUnavailableError, isForbiddenError } from "@asafarim/app-sdk";
import { cookies } from "next/headers";
import { cache } from "react";
import { auth } from "./auth";
import { authMode, permissionsFor } from "./auth-mode";
import { getPlatform } from "./platform";

/**
 * app-auth mode (#481): Knowledge's own grants, through the manifest's role table. Knowledge is its own authority there,
 * so the app is always "active" and nothing is asked of core-api.
 */
async function ownAccess(subject: string) {
  const { ROLE_TABLE, knowledgeAppAuth } = await import("./app-auth");
  const roles = await knowledgeAppAuth().grants.rolesOf(subject);
  return { state: "active", roles, permissions: permissionsFor(roles, ROLE_TABLE) };
}

async function accessToken(): Promise<string | undefined> {
  return (await cookies()).get(ACCESS_COOKIE_NAME)?.value;
}

export type GateResult =
  | { ok: true; subject: string; roles: string[]; permissions: string[] }
  | {
      ok: false;
      status: 401 | 403 | 503;
      body: { error: string; permission?: string; state?: string; message: string };
    };

export async function gate(permission: string): Promise<GateResult> {
  const session = await auth();
  const subject = session?.user?.id;
  if (!subject) return { ok: false, status: 401, body: { error: "unauthenticated", message: "Sign in first." } };

  if (authMode() === "app-auth") {
    let access: Awaited<ReturnType<typeof ownAccess>>;
    try {
      access = await ownAccess(subject);
    } catch {
      return {
        ok: false,
        status: 503,
        body: { error: "permissions_unavailable", message: "Permissions can't be checked right now." },
      };
    }
    if (!access.permissions.includes(permission))
      return {
        ok: false,
        status: 403,
        body: { error: "forbidden", permission, message: `Forbidden: requires the permission "${permission}".` },
      };
    return { ok: true, subject, roles: access.roles, permissions: access.permissions };
  }

  try {
    const platform = getPlatform();
    // The app's state comes first: an inactive app answers 503 whatever the person may do.
    const token = await accessToken();
    const access = await platform.access.access(subject, { token });
    if (access.state !== "active") {
      return {
        ok: false,
        status: 503,
        body: { error: "app_inactive", state: access.state, message: `The app is ${access.state}.` },
      };
    }
    await platform.access.require(session, permission, { token }); // throws ForbiddenError naming the permission
    return { ok: true, subject, roles: access.roles, permissions: access.permissions };
  } catch (err) {
    if (isForbiddenError(err)) {
      return {
        ok: false,
        status: 403,
        body: {
          error: "forbidden",
          permission: err.permission,
          message: `Forbidden: requires the permission "${err.permission}".`,
        },
      };
    }
    if (isAccessUnavailableError(err)) {
      return {
        ok: false,
        status: 503,
        body: { error: "permissions_unavailable", message: "Permissions can't be checked right now." },
      };
    }
    throw err;
  }
}

/**
 * The app's state and the subject's permissions, for the page (no permission required). Cached per request, so
 * the top bar and the page that asks the same question make one core-api call between them.
 */
export const describeAccess = cache(async (subject: string) => {
  if (authMode() === "app-auth") {
    try {
      return { available: true as const, ...(await ownAccess(subject)) };
    } catch {
      return { available: false as const, state: "unknown", roles: [] as string[], permissions: [] as string[] };
    }
  }
  try {
    return {
      available: true as const,
      ...(await getPlatform().access.access(subject, { token: await accessToken() })),
    };
  } catch {
    return { available: false as const, state: "unknown", roles: [] as string[], permissions: [] as string[] };
  }
});
