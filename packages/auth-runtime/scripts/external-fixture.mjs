#!/usr/bin/env node
/**
 * The clean external install of @asafarim/auth-runtime (#441): what a consumer with no OS checkout gets.
 *
 *  1. builds the package and packs it with `pnpm pack` (the same rewrite a registry publish would do);
 *  2. installs the tarball with plain `npm` into a new directory under the OS temp dir, outside this repository, so
 *     Node cannot resolve anything from the workspace (no workspace links, no parent node_modules, no OS source);
 *  3. checks the installed copy: a real directory inside the fixture, the packed version, no `workspace:` reference,
 *     and a dependency closure of `jose` and `openid-client` only (no other `@asafarim/*` package anywhere);
 *  4. imports every exported subpath by its bare specifier in plain Node, from the fixture, and checks the documented
 *     names and that each one resolved inside the fixture;
 *  5. typechecks a consumer file against the shipped `.d.ts` files (strict, NodeNext, `skipLibCheck: false`).
 *
 * The registry (`npm install` of jose, openid-client, typescript and @types/node) is the only network it needs.
 * It publishes nothing.
 *
 *   node scripts/external-fixture.mjs            # run every check, print the result as JSON, delete the fixture
 *   node scripts/external-fixture.mjs --keep     # keep it; prints its directory (for the real-provider test)
 *
 * `createExternalFixture()` does the same for a test and returns the directory plus a `remove()`.
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
const NAME = manifest.name;

/** Every subpath and the names its README documents. A consumer importing these must find them. */
export const SUBPATH_API = {
  "": ["AuthRuntimeError", "resolveBounds", "validateReturnTarget", "readCookie", "endSessionUrl"],
  "/oidc": ["createOidcClient", "mapProviderError", "BACKCHANNEL_LOGOUT_EVENT"],
  "/session": ["createSessionRuntime"],
  "/node": ["createNodeAuth", "createSessionStateHandler"],
  "/authjs": [
    "asafarimAuthConfig",
    "SESSION_COOKIE_NAME",
    "IDENTITY_SESSION_SECONDS",
    "withForwardedOrigin",
    "visitorOrigin",
    "endSessionUrl",
    "forwardedOrigin",
  ],
  "/authjs-central": [
    "centralAuthConfig",
    "centralAuth",
    "centralSessionCookieName",
    "centralBackchannelLogoutHandler",
  ],
  "/stores/memory": ["createMemoryStore"],
  "/stores/redis": ["createRedisStore"],
};

/** The runtime dependencies a consumer may receive. Anything else in the closure is a packaging bug. */
const ALLOWED_DIRECT_DEPENDENCIES = ["jose", "openid-client"];

const run = (cmd, args, cwd, env = process.env) =>
  execFileSync(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

/**
 * The environment for the fixture's `npm`: the caller's, minus what `pnpm run` adds about THIS workspace (package,
 * lifecycle and prefix/workspace settings), so npm behaves as it would in a stranger's project. Proxy and CA settings stay.
 */
function strangerEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^npm_(package|lifecycle)_/i.test(k)) continue;
    if (/^npm_config_(prefix|global|workspace|workspaces|include_workspace_root|dir|node_linker|user_agent)$/i.test(k))
      continue;
    if (/^(PNPM_|INIT_CWD$|npm_execpath$|npm_node_execpath$|npm_command$)/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

function installedVersion(name) {
  return createRequire(path.join(repoRoot, "package.json"))(`${name}/package.json`).version;
}

/**
 * Build (unless told not to) and pack the package; returns the tarball path in `outDir`. A test running under turbo
 * passes `build: false`: turbo's `^build` has already built `dist/`, and rebuilding it while other packages' tests import
 * it could hand them half-written files.
 */
function buildAndPack(outDir, build) {
  if (build) run(path.join(packageRoot, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"], packageRoot);
  else if (!existsSync(path.join(packageRoot, "dist", "index.js")))
    throw new Error(`${NAME} has no dist/: build it first (pnpm --filter ${NAME} build)`);
  const printed = run("pnpm", ["pack", "--pack-destination", outDir], packageRoot).trim().split("\n").pop();
  const tarball = path.isAbsolute(printed) ? printed : path.join(outDir, path.basename(printed));
  if (!existsSync(tarball)) throw new Error(`pnpm pack did not produce ${tarball}`);
  return tarball;
}

function assertOutsideRepo(dir) {
  const rel = path.relative(realpathSync(repoRoot), realpathSync(dir));
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error(`fixture ${dir} is inside the repository`);
}

const CONSUMER_TS = `// A consumer of the installed package, typechecked against its shipped declarations only.
import { AuthRuntimeError, resolveBounds, validateReturnTarget, type SessionBounds } from "${NAME}";
import { createOidcClient, type OidcClient } from "${NAME}/oidc";
import { createSessionRuntime } from "${NAME}/session";
import { createNodeAuth, createSessionStateHandler, type NodeAuth } from "${NAME}/node";
import { asafarimAuthConfig, SESSION_COOKIE_NAME } from "${NAME}/authjs";
import { centralAuthConfig, centralSessionCookieName } from "${NAME}/authjs-central";
import { createMemoryStore } from "${NAME}/stores/memory";
import { createRedisStore } from "${NAME}/stores/redis";

const bounds: SessionBounds = { absoluteMs: 12 * 3600_000, idleMs: 30 * 60_000, freshMs: 300_000, revalidateMs: 60_000 };
export const resolved = resolveBounds(bounds);
export const ok: boolean = validateReturnTarget("/x", { origin: "https://app.example" }) !== null;
const store = createMemoryStore();
export const auth: NodeAuth = createNodeAuth({
  issuer: "https://id.example",
  clientId: "app",
  origin: "https://app.example",
  store,
  flows: store,
  bounds,
});
export const logoutCheck: OidcClient["validateLogoutToken"] | null = null;
export const state = createSessionStateHandler({ auth, allowedOrigins: ["https://site.example"] });
export const refs = [
  AuthRuntimeError,
  createOidcClient,
  createSessionRuntime,
  asafarimAuthConfig,
  SESSION_COOKIE_NAME,
  centralAuthConfig,
  centralSessionCookieName("app"),
  createRedisStore,
];
`;

const CHECK_MJS = `// Bare-specifier imports from inside the fixture, exactly as a consumer's code would load them.
const api = JSON.parse(process.argv[2]);
const results = {};
for (const [sub, names] of Object.entries(api)) {
  const spec = ${JSON.stringify(NAME)} + sub;
  const resolved = import.meta.resolve(spec);
  const mod = await import(spec);
  const missing = names.filter((n) => typeof mod[n] === "undefined");
  results[spec] = { resolved, missing };
}
console.log(JSON.stringify(results));
`;

/**
 * Creates and checks a fixture. Throws with a precise message on the first failed check.
 * @param {{ build?: boolean }} [options] `build: false` packs the existing dist/ (see buildAndPack).
 * @returns {{ dir: string, packageDir: string, tarball: string, version: string, checks: Record<string, unknown>, remove(): void }}
 */
export function createExternalFixture({ build = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "asafarim-auth-runtime-fixture-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    assertOutsideRepo(dir);
    const packed = buildAndPack(dir, build);
    const tarball = path.join(dir, path.basename(packed));
    if (packed !== tarball) copyFileSync(packed, tarball);

    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify(
        {
          name: "auth-runtime-external-fixture",
          private: true,
          type: "module",
          dependencies: { [NAME]: `file:./${path.basename(tarball)}` },
          devDependencies: {
            typescript: installedVersion("typescript"),
            "@types/node": createRequire(path.join(packageRoot, "package.json"))("@types/node/package.json").version,
          },
        },
        null,
        2,
      ),
    );
    const env = strangerEnv();
    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], dir, env);

    // 3. What was installed.
    const packageDir = path.join(dir, "node_modules", ...NAME.split("/"));
    if (lstatSync(packageDir).isSymbolicLink()) throw new Error(`${NAME} is a symlink, not an installed copy`);
    assertInside(dir, realpathSync(packageDir), `${NAME} resolved outside the fixture`);
    const installedManifestText = readFileSync(path.join(packageDir, "package.json"), "utf8");
    const installed = JSON.parse(installedManifestText);
    if (installed.version !== manifest.version)
      throw new Error(`installed ${installed.version}, expected ${manifest.version}`);
    if (installedManifestText.includes("workspace:"))
      throw new Error("installed package.json has a workspace: reference");
    const direct = Object.keys(installed.dependencies ?? {}).sort();
    if (JSON.stringify(direct) !== JSON.stringify(ALLOWED_DIRECT_DEPENDENCIES))
      throw new Error(
        `runtime dependencies are ${direct.join(", ")}, expected ${ALLOWED_DIRECT_DEPENDENCIES.join(", ")}`,
      );
    for (const f of ["LICENSE", "README.md", "CHANGELOG.md"])
      if (!existsSync(path.join(packageDir, f))) throw new Error(`${f} is missing from the installed package`);

    const tree = JSON.parse(run("npm", ["ls", "--all", "--omit=dev", "--json"], dir, env));
    const names = new Set();
    (function walk(deps) {
      for (const [n, d] of Object.entries(deps ?? {})) {
        names.add(n);
        walk(d.dependencies);
      }
    })(tree.dependencies);
    const internal = [...names].filter((n) => n.startsWith("@asafarim/") && n !== NAME);
    if (internal.length) throw new Error(`internal packages in the closure: ${internal.join(", ")}`);

    // 4. Every subpath, by bare specifier, from inside the fixture.
    writeFileSync(path.join(dir, "check.mjs"), CHECK_MJS);
    const imports = JSON.parse(run(process.execPath, ["check.mjs", JSON.stringify(SUBPATH_API)], dir, env));
    for (const [spec, r] of Object.entries(imports)) {
      if (r.missing.length) throw new Error(`${spec} is missing ${r.missing.join(", ")}`);
      assertInside(dir, fileURLToPath(r.resolved), `${spec} resolved outside the fixture (${r.resolved})`);
    }

    // 5. A strict consumer typecheck against the shipped declarations.
    writeFileSync(path.join(dir, "consumer.ts"), CONSUMER_TS);
    writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ["node"],
        },
        files: ["consumer.ts"],
      }),
    );
    run(path.join(dir, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json"], dir, env);

    return {
      dir,
      packageDir,
      tarball,
      version: installed.version,
      checks: {
        closure: [...names].sort(),
        subpaths: Object.keys(imports),
        typecheck: "pass",
        typescript: installedVersion("typescript"),
      },
      remove,
    };
  } catch (error) {
    if (process.env.AUTH_RUNTIME_FIXTURE_KEEP_ON_FAILURE !== "1") remove();
    else console.error(`fixture kept at ${dir}`);
    throw error;
  }
}

function assertInside(dir, p, message) {
  const rel = path.relative(realpathSync(dir), p);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(message);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keep = process.argv.includes("--keep");
  const fixture = createExternalFixture();
  const { remove, ...report } = fixture;
  console.log(JSON.stringify(report, null, 2));
  if (!keep) remove();
}
