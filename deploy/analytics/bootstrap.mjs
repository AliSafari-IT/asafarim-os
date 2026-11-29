#!/usr/bin/env node
// Brings analytics.asafarim.site (os-analytics, self-hosted Umami) to the state deploy/analytics/websites.json describes.
// deploy/vps-deploy.sh runs it INSIDE the os-analytics container, after Umami answers its heartbeat and BEFORE
// analytics.asafarim.site is published on the edge, so Umami's default login is never reachable from outside:
//
//   docker compose ... exec -T os-analytics node /opt/asafarim-analytics/bootstrap.mjs
//
// What it does, each step only when needed (running it again changes nothing):
// 1. Signs in as ANALYTICS_ADMIN_USERNAME. On the first start that account does not exist yet: Umami ships one admin,
//    "admin" with the password "umami". That account is renamed to ANALYTICS_ADMIN_USERNAME with
//    ANALYTICS_ADMIN_PASSWORD, so the default login stops working at once.
// 2. Makes sure the team (websites.json "team") exists. Every website belongs to it.
// 3. Creates every website in websites.json that is missing, with its fixed id, in that team.
// 4. Makes sure the read-only account the Admin console uses (websites.json "readerUsername", role view-only, a
//    view-only member of the team) exists and has ANALYTICS_READER_PASSWORD.
//
// If the owner changed the admin password in Umami's own settings, step 1 cannot sign in: it says so and stops with
// status 0 (the deploy goes on; nothing is changed). Put the new password in core/analytics/.env.production to let it
// manage the websites again.
//
// It prints names and counts, never a password or a token.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Umami's built-in first account (its initial migration). */
export const DEFAULT_ADMIN = { username: "admin", password: "umami" };

export class BootstrapError extends Error {}

/** Reads the required settings from the environment; throws naming what is missing, never a value. */
export function settingsFrom(env) {
  const names = ["ANALYTICS_ADMIN_USERNAME", "ANALYTICS_ADMIN_PASSWORD", "ANALYTICS_READER_PASSWORD"];
  const missing = names.filter((n) => !env[n]?.trim());
  if (missing.length)
    throw new BootstrapError(`missing or empty in the os-analytics environment: ${missing.join(" ")}`);
  for (const n of ["ANALYTICS_ADMIN_PASSWORD", "ANALYTICS_READER_PASSWORD"]) {
    if (env[n].trim().length < 12) throw new BootstrapError(`${n} must be at least 12 characters.`);
  }
  return {
    adminUsername: env.ANALYTICS_ADMIN_USERNAME.trim().toLowerCase(),
    adminPassword: env.ANALYTICS_ADMIN_PASSWORD.trim(),
    readerPassword: env.ANALYTICS_READER_PASSWORD.trim(),
  };
}

/** A small JSON client for Umami's API. `fetchImpl` is replaceable for tests. */
export function client(baseUrl, fetchImpl = fetch) {
  return async function call(method, pathname, { token, body } = {}) {
    const res = await fetchImpl(`${baseUrl}${pathname}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json };
  };
}

/**
 * One sign-in: { token, userId } when it works, "rejected" when Umami refuses the login (401/403), "two-factor" when the
 * account has two-factor on (Umami answers requiresTwoFactor and no token). Anything else (a 500 while the database is
 * down, a 200 without a token) is an error: the deploy must stop rather than conclude the default login is gone.
 */
async function login(call, username, password) {
  const r = await call("POST", "/api/auth/login", { body: { username, password } });
  if (r.ok && r.json?.token) return { token: r.json.token, userId: r.json.user?.id };
  if (r.ok && r.json?.requiresTwoFactor) return "two-factor";
  if (r.status === 401 || r.status === 403) return "rejected";
  throw new BootstrapError(`Umami answered the sign-in with HTTP ${r.status}${r.ok ? " and no token" : ""}.`);
}

/** Runs every step; returns a summary. `log` receives plain lines. */
export async function bootstrap({ call, settings, registry, log = () => {} }) {
  const summary = { renamedDefaultAdmin: false, teamCreated: false, websitesCreated: [], skipped: [], reader: "" };

  // 1. The admin account.
  let admin = await login(call, settings.adminUsername, settings.adminPassword);
  if (typeof admin === "string") {
    const first = await login(call, DEFAULT_ADMIN.username, DEFAULT_ADMIN.password);
    if (admin === "two-factor") {
      // The owner's account, with two-factor on: the deploy can't sign in as it, and must not try to get around it.
      if (typeof first !== "string")
        throw new BootstrapError("the default admin login still works next to the owner's account: not publishing.");
      log(
        `${settings.adminUsername} has two-factor authentication on, so this deploy can't sign in as it: the team, the websites in websites.json and the read-only account were left as they are (the default login is gone). To add a website, turn two-factor off in Umami, deploy, and turn it back on.`,
      );
      return { ...summary, signedIn: false, twoFactor: true };
    }
    if (typeof first === "string") {
      log(
        `Could not sign in as ${settings.adminUsername}, and the default admin login is already gone. If you changed the admin password in Umami, put it in core/analytics/.env.production as ANALYTICS_ADMIN_PASSWORD. Nothing was changed.`,
      );
      return { ...summary, signedIn: false };
    }
    const r = await call("POST", `/api/users/${first.userId}`, {
      token: first.token,
      body: { username: settings.adminUsername, password: settings.adminPassword },
    });
    if (!r.ok) throw new BootstrapError(`renaming the default admin failed (HTTP ${r.status}).`);
    summary.renamedDefaultAdmin = true;
    log(`Renamed Umami's default admin to ${settings.adminUsername} and set its password; the default login is gone.`);
    admin = await login(call, settings.adminUsername, settings.adminPassword);
    if (typeof admin === "string")
      throw new BootstrapError("signing in with the new admin login failed right after setting it.");
  }
  const token = admin.token;

  // 2. The team.
  const findTeam = async () => {
    const r = await call("GET", "/api/teams?pageSize=200", { token });
    if (!r.ok) throw new BootstrapError(`listing teams failed (HTTP ${r.status}).`);
    const teams = Array.isArray(r.json) ? r.json : (r.json?.data ?? []);
    return teams.find((t) => t.name === registry.team) ?? null;
  };
  let team = await findTeam();
  if (!team) {
    const r = await call("POST", "/api/teams", { token, body: { name: registry.team } });
    if (!r.ok) throw new BootstrapError(`creating the team failed (HTTP ${r.status}).`);
    team = await findTeam();
    if (!team) throw new BootstrapError("the team was created but cannot be found.");
    summary.teamCreated = true;
    log(`Created the team "${registry.team}".`);
  }

  // 3. The websites, each with its fixed id.
  for (const site of registry.websites) {
    const found = await call("GET", `/api/websites/${site.id}`, { token });
    if (found.ok && found.json?.id) {
      if (found.json.teamId !== team.id) {
        summary.skipped.push(site.key);
        log(`${site.name} (${site.domain}) exists outside the team "${registry.team}"; left as it is.`);
      }
      continue;
    }
    const r = await call("POST", "/api/websites", {
      token,
      body: { id: site.id, name: site.name, domain: site.domain, teamId: team.id },
    });
    if (!r.ok) throw new BootstrapError(`creating the website ${site.name} failed (HTTP ${r.status}).`);
    summary.websitesCreated.push(site.key);
  }
  log(`Websites: ${registry.websites.length} in the registry, ${summary.websitesCreated.length} created now.`);

  // 4. The Admin console's read-only account.
  const readerPath = `/api/users/${registry.readerUserId}`;
  const existing = await call("GET", readerPath, { token });
  if (existing.ok && existing.json?.id) {
    const r = await call("POST", readerPath, {
      token,
      body: { password: settings.readerPassword, role: "view-only" },
    });
    if (!r.ok) throw new BootstrapError(`updating the read-only account failed (HTTP ${r.status}).`);
    summary.reader = "updated";
  } else {
    const r = await call("POST", "/api/users", {
      token,
      body: {
        id: registry.readerUserId,
        username: registry.readerUsername,
        password: settings.readerPassword,
        role: "view-only",
      },
    });
    if (!r.ok) throw new BootstrapError(`creating the read-only account failed (HTTP ${r.status}).`);
    summary.reader = "created";
  }
  const members = await call("GET", `/api/teams/${team.id}/users?pageSize=200`, { token });
  if (!members.ok) throw new BootstrapError(`listing the team's members failed (HTTP ${members.status}).`);
  const list = Array.isArray(members.json) ? members.json : (members.json?.data ?? []);
  const membership = list.find((m) => (m.userId ?? m.user?.id) === registry.readerUserId);
  if (!membership) {
    const r = await call("POST", `/api/teams/${team.id}/users`, {
      token,
      body: { userId: registry.readerUserId, role: "team-view-only" },
    });
    if (!r.ok) throw new BootstrapError(`adding the read-only account to the team failed (HTTP ${r.status}).`);
  } else if (membership.role !== "team-view-only") {
    // A team member can change and delete the team's websites: put the reader back to view-only.
    const r = await call("POST", `/api/teams/${team.id}/users/${registry.readerUserId}`, {
      token,
      body: { role: "team-view-only" },
    });
    if (!r.ok)
      throw new BootstrapError(`making the read-only account view-only in the team failed (HTTP ${r.status}).`);
    log(`${registry.readerUsername} was a ${membership.role} of the team; it is view-only again.`);
  }
  log(
    `The Admin console's read-only account ${registry.readerUsername} is ${summary.reader} and a view-only team member.`,
  );

  return { ...summary, signedIn: true };
}

/** Waits for Umami's heartbeat (its first start runs the database migrations). */
export async function waitForUmami(call, { attempts = 60, delayMs = 2000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await call("GET", "/api/heartbeat");
      if (r.ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const log = (line) => console.log(`[analytics] ${line}`);
  try {
    const settings = settingsFrom(process.env);
    const registry = JSON.parse(readFileSync(path.join(here, "websites.json"), "utf8"));
    const call = client(process.env.ANALYTICS_BOOTSTRAP_URL || "http://127.0.0.1:3000");
    if (!(await waitForUmami(call))) throw new BootstrapError("Umami did not answer /api/heartbeat within 120s.");
    await bootstrap({ call, settings, registry, log });
  } catch (err) {
    console.error(`[analytics] FATAL: ${err instanceof BootstrapError ? err.message : "unexpected error"}`);
    if (!(err instanceof BootstrapError)) console.error(err?.name ?? "Error");
    process.exit(1);
  }
}
