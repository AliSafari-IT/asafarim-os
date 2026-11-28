/**
 * Install the apps under apps/* into the running local core-api (P3.2): each
 * `apps/<id>/platform.app.ts` is compiled, installed (its own database and a
 * registry credential, written to `.dev/<id>.env`) and, for convenience in
 * development, activated. Safe to repeat: an app that's already installed is
 * left alone.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readEnvFile } from "./bootstrap.mjs";
import { DEV_DIR, ROOT } from "./keys.mjs";

/** True when two JSON texts hold the same value, whatever their formatting. */
export function sameJson(a, b) {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}

export function appIds() {
  const dir = path.join(ROOT, "apps");
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((d) => {
      if (!d.isDirectory()) return false;
      try {
        return (readFileSync(path.join(dir, d.name, "platform.app.ts"), "utf8"), true);
      } catch (err) {
        if (err.code === "ENOENT") return false;
        throw err;
      }
    })
    .map((d) => d.name);
}

/** `pnpm platform …` from the repo root; returns { ok, output }. */
export function platform(args) {
  const r = spawnSync("pnpm", ["--silent", "platform", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** The local core-api and its admin token, from .dev/core-api.env. Loopback only: it's a dev file. */
export function coreApiAdmin() {
  const env = readEnvFile(path.join(DEV_DIR, "core-api.env"));
  const url = new URL(env.CORE_API_URL);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`.dev/core-api.env points core-api at ${url.hostname}, which isn't loopback`);
  }
  return { baseUrl: url.origin, token: env.CORE_API_ADMIN_TOKEN };
}

/** The file's text, or undefined when it doesn't exist (no check-then-read race). */
function readIfExists(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * The app's lifecycle state in core-api, or null when it isn't installed.
 * ONLY a 404 means "not installed": any other failure (a 401, a 500, an
 * unreachable core-api) throws, so a transient error can't make the caller
 * delete a credential that is still valid.
 */
export async function appState(id) {
  const { baseUrl, token } = coreApiAdmin();
  const res = await fetch(`${baseUrl}/admin/v1/apps/${id}`, {
    // Manifest compilation uses spawnSync; do not reuse a socket whose close event was queued while blocked.
    headers: { authorization: `Bearer ${token}`, connection: "close" },
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return null;
  if (res.status !== 200)
    throw new Error(`core-api answered ${res.status} when asked about app ${id}; not touching its credential`);
  return (await res.json()).state;
}

export async function installDevApps({ activate = true, log = console.log } = {}) {
  for (const id of appIds()) {
    const envFile = path.join(DEV_DIR, `${id}.env`);
    // Compile the manifest, but leave the committed platform.app.json alone when
    // nothing changed: the compiler's formatting differs from Prettier's, and a
    // dev run must not dirty the working tree.
    const jsonFile = path.join(ROOT, "apps", id, "platform.app.json");
    const before = readIfExists(jsonFile);
    const compiled = platform(["manifest", "compile", `apps/${id}/platform.app.ts`]);
    if (!compiled.ok) throw new Error(`compiling apps/${id}/platform.app.ts failed:\n${compiled.output}`);
    if (before !== undefined && sameJson(before, readIfExists(jsonFile) ?? "")) writeFileSync(jsonFile, before);

    const state = await appState(id);
    const installed = state !== null;
    const hasCredential = readIfExists(envFile) !== undefined;
    if (installed && hasCredential) {
      // A prior e2e run or a manual command may have left it inactive: bring it up for development.
      if (activate && state !== "active") {
        const act = platform(["app", "activate", id]);
        if (!act.ok) throw new Error(`activating ${id} failed:\n${act.output}`);
        log(`app ${id}: already installed; ${act.output}`);
      } else {
        log(`app ${id}: already installed (${state})`);
      }
      continue;
    }
    if (installed) {
      throw new Error(
        `${id} is installed in core-api but .dev/${id}.env (its credential) is missing. Run pnpm dev:reset, then pnpm dev.`,
      );
    }
    rmSync(envFile, { force: true }); // a stale credential from a reset database

    const out = platform(["app", "install", id, "--env-out", path.join(".dev", `${id}.env`)]);
    if (!out.ok) throw new Error(`installing ${id} failed:\n${out.output}`);
    log(`app ${id}: installed (${out.output.split("\n")[0]})`);
    if (activate) {
      const act = platform(["app", "activate", id]);
      if (!act.ok) throw new Error(`activating ${id} failed:\n${act.output}`);
      log(`app ${id}: ${act.output}`);
    }
  }
}

/**
 * The bootstrap (P3.3b): the first administrator is made by the CLI, never by the console itself.
 * Locally that's the seeded `dev-admin`. Idempotent (a repeat grants nothing and writes no audit event).
 */
export function bootstrapDevAdmin({ log = console.log } = {}) {
  const r = platform(["role", "grant", "core.admin", "dev-admin"]);
  if (!r.ok) throw new Error(`granting core.admin to dev-admin failed:\n${r.output}`);
  log(`admin: dev-admin holds core.admin (dev bootstrap)`);
}
