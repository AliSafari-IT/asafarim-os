#!/usr/bin/env node
/**
 * P2a (AUTH-P2-R01 § 2): Knowledge built and tested against PACKED artifacts of its whole internal dependency closure,
 * outside the workspace, so a green result cannot come from workspace sources, links or the workspace node_modules.
 *
 *  1. computes the closure: every `workspace:` dependency of @asafarim/knowledge (dependencies and devDependencies),
 *     then every `workspace:` runtime dependency of those, transitively;
 *  2. builds the closure (`pnpm --filter "@asafarim/knowledge^..." build`, the same command as the image) and packs each
 *     package with `pnpm pack`: its real `files` contract (dist, CSS, schema, SQL), `workspace:` rewritten to versions;
 *  3. copies Knowledge's source (no node_modules, no .next) into a new directory under the OS temp dir, rewrites ONLY that
 *     copy's manifest: each internal dependency becomes `file:<tarball>`, each public range the exact version the
 *     workspace has installed, and pnpm `overrides` send every internal name (also transitive: app-sdk → auth-runtime)
 *     to its tarball;
 *  4. installs with pnpm into that directory (no workspace above it), keeps the generated lockfile as evidence;
 *  5. verifies: every installed @asafarim/* package is a real directory inside the scratch copy, at the packed version,
 *     with no `workspace:` reference and its lockfile integrity equal to the tarball's; every @asafarim specifier
 *     Knowledge's source imports resolves inside the scratch copy;
 *  6. runs `next build` and Knowledge's unit tests there (database/S3 suites skip without their env, as in the repo).
 *
 * `--mutate <package>:<export>` removes that subpath export from the named tarball before installing; the run then
 * expects the build to FAIL (it exits 0 only if it did), which shows the build really consumes the tarball.
 *
 * It publishes nothing and changes no committed file: Knowledge's source, manifest and lockfile stay as they are.
 *
 *   node scripts/knowledge-packed-build.mjs                       # full run, JSON report on stdout
 *   node scripts/knowledge-packed-build.mjs --evidence <dir>      # also write report, lockfile, tree, hashes there
 *   node scripts/knowledge-packed-build.mjs --mutate @asafarim/auth-runtime:./authjs-central
 *   node scripts/knowledge-packed-build.mjs --no-build-packages   # the closure is already built (CI after `pnpm build`)
 *   node scripts/knowledge-packed-build.mjs --keep                # keep the scratch directory
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = "@asafarim/knowledge";
const WORKSPACE_DIRS = ["packages", "core", "apps", "tools"];

/** Copied with the app: it is in the image too. Everything else under the app is source or config. */
const SKIP_IN_COPY = new Set(["node_modules", ".next", "tsconfig.tsbuildinfo", "test-results", "playwright-report"]);
/**
 * Generated data a Knowledge unit test reads from the repository root (test/manifest.test.ts imports
 * generated/platform/launcher-registry.json). Copied as data at the same relative place; it is not a package.
 */
const DATA_FILES = ["generated/platform/launcher-registry.json"];

const run = (cmd, args, cwd, env = process.env) =>
  execFileSync(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 256 << 20 });

/** Every workspace package by name: { dir, manifest }. */
export function workspacePackages(root = repoRoot) {
  const out = new Map();
  for (const group of WORKSPACE_DIRS) {
    const base = path.join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const file = path.join(base, name, "package.json");
      if (!existsSync(file)) continue;
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      out.set(manifest.name, { dir: path.join(base, name), manifest });
    }
  }
  return out;
}

const isWorkspaceSpec = (v) => typeof v === "string" && v.startsWith("workspace:");

/**
 * The internal closure of `app`: its workspace dependencies and devDependencies, then those packages' workspace
 * (runtime) dependencies, transitively. Sorted. Throws on a workspace dependency that isn't a workspace package.
 */
export function internalClosure(packages, app = APP) {
  const root = packages.get(app);
  if (!root) throw new Error(`${app} is not a workspace package`);
  const seen = new Set();
  const queue = [];
  const add = (deps) => {
    for (const [name, spec] of Object.entries(deps ?? {})) {
      if (!isWorkspaceSpec(spec) || seen.has(name)) continue;
      if (!packages.has(name)) throw new Error(`workspace dependency ${name} is not a workspace package`);
      seen.add(name);
      queue.push(name);
    }
  };
  add(root.manifest.dependencies);
  add(root.manifest.devDependencies);
  while (queue.length) {
    const { manifest } = packages.get(queue.shift());
    add(manifest.dependencies);
    add(manifest.peerDependencies);
  }
  return [...seen].sort();
}

/**
 * Knowledge's manifest for the scratch copy: internal dependencies → `file:` tarballs, public ranges → the exact
 * installed versions, `pnpm.overrides`-equivalent map for the internal names. Pure: inputs in, objects out.
 */
export function rewriteManifest(manifest, { tarballs, installedVersion }) {
  const out = structuredClone(manifest);
  for (const field of ["dependencies", "devDependencies"]) {
    for (const [name, spec] of Object.entries(out[field] ?? {})) {
      if (isWorkspaceSpec(spec)) {
        if (!tarballs[name]) throw new Error(`no tarball for ${name}`);
        out[field][name] = `file:${tarballs[name]}`;
      } else {
        const exact = installedVersion(name);
        if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(exact ?? "")) throw new Error(`no exact installed version for ${name}`);
        out[field][name] = exact;
      }
    }
  }
  delete out.scripts?.["dev:telemetry"]; // a `pnpm --filter` into the workspace: meaningless outside it
  const overrides = Object.fromEntries(Object.entries(tarballs).map(([n, t]) => [n, `file:${t}`]));
  return { manifest: out, overrides };
}

/** The pnpm settings file for the scratch copy: the repo's own safety settings, plus the internal overrides. */
export function scratchWorkspaceYaml(repoYaml, overrides) {
  // Keep the repo's settings blocks (allowBuilds, minimumReleaseAgeExclude, overrides) but not its `packages:` list.
  const lines = repoYaml.split("\n");
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    if (/^packages:/.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && (/^\s/.test(line) || line === "")) continue;
    skipping = false;
    kept.push(line);
  }
  let yaml = kept.join("\n").trimEnd() + "\n";
  const entries = Object.entries(overrides)
    .map(([n, s]) => `  ${JSON.stringify(n)}: ${JSON.stringify(s)}`)
    .join("\n");
  if (/^overrides:\s*$/m.test(yaml)) yaml = yaml.replace(/^overrides:\s*$/m, `overrides:\n${entries}`);
  else yaml += `overrides:\n${entries}\n`;
  return yaml;
}

/** The @asafarim/* specifiers Knowledge's own source imports (not tests, not e2e): what must resolve to tarballs. */
export function importedSpecifiers(appDir) {
  const found = new Set();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_IN_COPY.has(e.name) || e.name === "test" || e.name === "e2e") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|mjs|css)$/.test(e.name)) {
        const src = readFileSync(p, "utf8");
        for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|@import\s+|import\s+)["'](@asafarim\/[^"']+)["']/g))
          found.add(m[1]);
      }
    }
  };
  walk(appDir);
  return [...found].sort();
}

/** Remove one subpath export from an extracted package's manifest (the mutation). Returns the new manifest. */
export function withoutExport(manifest, subpath) {
  if (!manifest.exports || typeof manifest.exports !== "object" || !(subpath in manifest.exports))
    throw new Error(`${manifest.name} has no export "${subpath}"`);
  const out = structuredClone(manifest);
  delete out.exports[subpath];
  return out;
}

/**
 * `name@version` of every package a pnpm lockfile resolves, peer suffixes dropped. The workspace's pnpm-lock.yaml is
 * multi-document (pnpm's own environment lockfile first), so this reads the LAST `packages:` section.
 */
export function lockedPackages(lockText) {
  const section =
    lockText
      .split(/^packages:\s*$/m)
      .at(-1)
      ?.split(/^\S/m)[0] ?? "";
  const out = new Set();
  for (const m of section.matchAll(/^ {2}'?((?:@[^@/\s']+\/)?[^@\s']+)@([^\s(':]+)/gm))
    if (m[2] !== "file") out.add(`${m[1]}@${m[2]}`); // `name@file:<tarball>`: an internal artifact, not a public version
  return out;
}

/** ANSI colour/cursor sequences, which CI output keeps and which would split a diagnostic. */
export const stripAnsi = (text) => String(text ?? "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");

/** The import specifier that removing `subpath` from `pkg` breaks: `.` → the package itself, `./x` → `pkg/x`. */
export function mutatedSpecifier(pkg, subpath) {
  if (subpath === ".") return pkg;
  if (!subpath.startsWith("./") || subpath.length < 3) throw new Error(`not a subpath export: ${subpath}`);
  return `${pkg}/${subpath.slice(2)}`;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * AUTH-P2-R01/R02 F1: did a mutation build fail BECAUSE the removed export was missing? Only a process that ran and
 * exited with a non-zero status (not killed, not failed to launch) and whose full, ANSI-stripped output contains a
 * module-resolution diagnostic naming exactly the mutated specifier counts. Every other result is a failed or
 * inconclusive mutation. Recognised diagnostics, each tied to the quoted specifier:
 *   - Turbopack/webpack: `Module not found: Can't resolve '<spec>'`
 *   - TypeScript:        `Cannot find module '<spec>'`
 *   - Node:              `Package subpath './x' is not defined by "exports" in …/<pkg>/package.json`
 */
export function classifyMutationBuild(proc, { pkg, subpath }) {
  const specifier = mutatedSpecifier(pkg, subpath);
  const process_ = {
    status: proc.status ?? null,
    signal: proc.signal ?? null,
    error: proc.error ? String(proc.error.code ?? proc.error.message) : null,
  };
  const verdict = (outcome, diagnostic = null) => ({
    caught: outcome === "caught",
    outcome,
    specifier,
    diagnostic,
    process: process_,
  });
  if (proc.error) return verdict("launch_failed");
  if (proc.signal) return verdict("killed");
  if (proc.status === 0) return verdict("build_passed");
  if (typeof proc.status !== "number") return verdict("inconclusive");
  const output = stripAnsi(`${proc.stdout ?? ""}\n${proc.stderr ?? ""}`);
  const q = `['"‘’\`]`;
  const patterns = [
    new RegExp(`Module not found: (?:Error: )?Can't resolve ${q}${escapeRe(specifier)}${q}`),
    new RegExp(`Cannot find module ${q}${escapeRe(specifier)}${q}`),
    new RegExp(
      `Package subpath ${q}${escapeRe(subpath)}${q} is not defined by "exports" in \\S*${escapeRe(pkg)}[/\\\\]package\\.json`,
    ),
  ];
  for (const line of output.split(/\r?\n/)) {
    if (patterns.some((re) => re.test(line))) return verdict("caught", line.trim().slice(0, 500));
  }
  return verdict("unrelated_failure");
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sri512 = (file) => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;

/** As in auth-runtime's external fixture: the caller's env minus what `pnpm run` adds about THIS workspace. */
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

function assertOutside(dir, root) {
  const rel = path.relative(realpathSync(root), realpathSync(dir));
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) throw new Error(`${dir} is inside the repository`);
}

function inside(file, dir) {
  const rel = path.relative(realpathSync(dir), realpathSync(file));
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** The exact version the workspace installed for a public dependency of the app (what its lockfile resolved). */
function workspaceInstalledVersion(appDir, name) {
  const file = path.join(appDir, "node_modules", name, "package.json");
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(realpathSync(file), "utf8")).version;
}

function pack(pkgDir, outDir) {
  const printed = run("pnpm", ["pack", "--pack-destination", outDir], pkgDir).trim().split("\n").pop();
  const tarball = path.isAbsolute(printed) ? printed : path.join(outDir, path.basename(printed));
  if (!existsSync(tarball)) throw new Error(`pnpm pack did not produce ${tarball}`);
  return tarball;
}

/** Rewrite a tarball with one export removed (extract, edit package.json, re-create with the same `package/` root). */
function mutateTarball(tarball, subpath, work) {
  const dir = mkdtempSync(path.join(work, "mutate-"));
  run("tar", ["-xzf", tarball, "-C", dir], work);
  const file = path.join(dir, "package", "package.json");
  writeFileSync(file, JSON.stringify(withoutExport(JSON.parse(readFileSync(file, "utf8")), subpath), null, 2) + "\n");
  rmSync(tarball);
  run("tar", ["-czf", tarball, "-C", dir, "package"], work);
  rmSync(dir, { recursive: true, force: true });
}

/** Every installed @asafarim/* package directory under the scratch copy's node_modules (top level and .pnpm store). */
function installedInternal(appCopy) {
  const nm = path.join(appCopy, "node_modules");
  const found = [];
  const scope = path.join(nm, "@asafarim");
  if (existsSync(scope)) for (const n of readdirSync(scope)) found.push(path.join(scope, n));
  const store = path.join(nm, ".pnpm");
  if (existsSync(store))
    for (const entry of readdirSync(store)) {
      const s = path.join(store, entry, "node_modules", "@asafarim");
      if (existsSync(s)) for (const n of readdirSync(s)) found.push(path.join(s, n));
    }
  return found;
}

/** Lockfile integrity per internal package name, from the scratch pnpm-lock.yaml (`resolution: {integrity: …}`). */
export function lockIntegrities(lockText) {
  const out = {};
  const re =
    /^ {2}'?(@asafarim\/[^@\s']+)@file:[^\n]*\n(?: {4}[^\n]*\n)*? {4}resolution: \{integrity: (sha512-[^,}\s]+)/gm;
  for (const m of lockText.matchAll(re)) out[m[1]] = m[2];
  return out;
}

export async function packedBuild(opts = {}) {
  const started = Date.now();
  const packages = workspacePackages();
  const appDir = packages.get(APP).dir;
  const closure = internalClosure(packages);
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "knowledge-packed-")));
  assertOutside(scratch, repoRoot);
  const report = { app: APP, closure, scratch, mutation: opts.mutate ?? null, steps: {} };
  try {
    if (opts.buildPackages !== false) {
      run("pnpm", ["--filter", `${APP}^...`, "run", "build"], repoRoot);
      report.steps.buildPackages = "ok";
    }
    const tarDir = path.join(scratch, "tarballs");
    mkdirSync(tarDir);
    const tarballs = {};
    const artifacts = {};
    for (const name of closure) {
      const { dir, manifest } = packages.get(name);
      const tgz = pack(dir, tarDir);
      if (opts.mutate?.pkg === name) mutateTarball(tgz, opts.mutate.subpath, scratch);
      tarballs[name] = tgz;
      artifacts[name] = {
        version: manifest.version,
        file: path.basename(tgz),
        sha256: sha256(tgz),
        integrity: sri512(tgz),
      };
    }
    if (opts.mutate && !tarballs[opts.mutate.pkg]) throw new Error(`${opts.mutate.pkg} is not in the closure`);
    report.artifacts = artifacts;

    // The app at apps/knowledge under the scratch root, the generated data beside it at the same relative place.
    const appCopy = path.join(scratch, "apps", "knowledge");
    cpSync(appDir, appCopy, { recursive: true, filter: (src) => !SKIP_IN_COPY.has(path.basename(src)) });
    for (const rel of DATA_FILES) {
      mkdirSync(path.dirname(path.join(scratch, rel)), { recursive: true });
      cpSync(path.join(repoRoot, rel), path.join(scratch, rel));
    }
    const { manifest, overrides } = rewriteManifest(packages.get(APP).manifest, {
      tarballs,
      installedVersion: (n) => workspaceInstalledVersion(appDir, n),
    });
    writeFileSync(path.join(appCopy, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(
      path.join(appCopy, "pnpm-workspace.yaml"),
      scratchWorkspaceYaml(readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8"), overrides),
    );

    // Seed the solve with the workspace's resolutions (its last lockfile document: pnpm's own environment lockfile
    // comes first). pnpm keeps locked versions that still satisfy the copy's specifiers, so public versions match the
    // workspace instead of whatever is newest today; anything it must re-resolve is reported below.
    writeFileSync(
      path.join(appCopy, "pnpm-lock.yaml"),
      readFileSync(path.join(repoRoot, "pnpm-lock.yaml"), "utf8")
        .split(/^---\s*$/m)
        .at(-1)
        .trimStart(),
    );
    const env = { ...strangerEnv(), NEXT_TELEMETRY_DISABLED: "1" };
    run("pnpm", ["install", "--no-frozen-lockfile", "--config.confirmModulesPurge=false"], appCopy, env);
    report.steps.install = "ok";
    const lockText = readFileSync(path.join(appCopy, "pnpm-lock.yaml"), "utf8");

    // Verification: nothing internal comes from the workspace.
    const locked = lockIntegrities(lockText);
    const problems = [];
    const installed = installedInternal(appCopy);
    for (const dirent of installed) {
      const real = realpathSync(dirent);
      const pj = JSON.parse(readFileSync(path.join(real, "package.json"), "utf8"));
      if (!inside(real, scratch)) problems.push(`${pj.name} resolves outside the scratch copy: ${real}`);
      if (inside(real, repoRoot)) problems.push(`${pj.name} resolves into the repository`);
      if (!closure.includes(pj.name)) problems.push(`${pj.name} is installed but not in the closure`);
      if (artifacts[pj.name] && pj.version !== artifacts[pj.name].version)
        problems.push(`${pj.name} is ${pj.version}, packed ${artifacts[pj.name].version}`);
      if (/"workspace:/.test(readFileSync(path.join(real, "package.json"), "utf8")))
        problems.push(`${pj.name} still has a workspace: reference`);
    }
    for (const name of closure) {
      if (!installed.some((d) => d.endsWith(path.join("@asafarim", name.slice("@asafarim/".length)))))
        problems.push(`${name} is in the closure but not installed`);
      if (locked[name] !== artifacts[name].integrity)
        problems.push(
          `${name}: lockfile integrity ${locked[name] ?? "missing"} ≠ tarball ${artifacts[name].integrity}`,
        );
    }
    // Resolution of what Knowledge's code imports, from the copy, as Node resolves it.
    const specifiers = importedSpecifiers(appDir).filter((s) => !s.endsWith(".css"));
    const resolver = path.join(appCopy, ".resolve-check.mjs");
    writeFileSync(
      resolver,
      "const out={};for(const s of JSON.parse(process.argv[2])){try{out[s]=new URL(import.meta.resolve(s)).pathname}catch(e){out[s]='ERROR: '+e.code}}process.stdout.write(JSON.stringify(out));",
    );
    const resolved = JSON.parse(run(process.execPath, [resolver, JSON.stringify(specifiers)], appCopy, env));
    rmSync(resolver);
    report.resolved = {};
    for (const [spec, file] of Object.entries(resolved)) {
      if (file.startsWith("ERROR")) {
        if (!opts.mutate) problems.push(`${spec} does not resolve: ${file}`);
      } else if (!inside(file, scratch)) problems.push(`${spec} resolves outside the scratch copy: ${file}`);
      report.resolved[spec] = file.startsWith("ERROR") ? file : path.relative(scratch, realpathSync(file));
    }
    // Repeatability: which public versions the scratch solve chose that the workspace lockfile does not have.
    const workspaceLocked = lockedPackages(readFileSync(path.join(repoRoot, "pnpm-lock.yaml"), "utf8"));
    const scratchLocked = lockedPackages(lockText);
    const drift = [...scratchLocked].filter((p) => !workspaceLocked.has(p)).sort();
    report.publicResolution = { packages: scratchLocked.size, notInWorkspaceLockfile: drift };
    for (const p of drift) problems.push(`public package ${p} is not what the workspace lockfile resolves`);
    report.problems = problems;
    if (problems.length)
      throw Object.assign(new Error(`packed install is not clean:\n- ${problems.join("\n- ")}`), { report });
    report.steps.verify = "ok";

    report.tree = JSON.parse(
      run("pnpm", ["list", "--json", "--depth", "Infinity", "--only-projects=false"], appCopy, env),
    ).flatMap((p) => internalTree({ ...p.dependencies, ...p.devDependencies }));

    // The real build, then the unit tests. spawnSync keeps the exit status, the signal and a launch error apart.
    const proc = spawnSync("pnpm", ["exec", "next", "build"], {
      cwd: appCopy,
      env,
      encoding: "utf8",
      maxBuffer: 256 << 20,
    });
    const buildOk = !proc.error && !proc.signal && proc.status === 0;
    const buildOutput = stripAnsi(`${proc.stdout ?? ""}\n${proc.stderr ?? ""}`);
    report.steps.build = buildOk ? "ok" : "failed";
    report.buildProcess = {
      status: proc.status,
      signal: proc.signal,
      error: proc.error ? String(proc.error.code ?? proc.error.message) : null,
    };
    if (opts.mutate) {
      const verdict = classifyMutationBuild(proc, opts.mutate);
      report.mutationCaught = verdict.caught;
      report.mutationVerdict = verdict;
      report.buildTail = buildOutput.split("\n").filter(Boolean).slice(-25).join("\n");
      if (!verdict.caught)
        throw Object.assign(
          new Error(`mutation NOT proven (${verdict.outcome}): no resolution error for '${verdict.specifier}'`),
          { report },
        );
    } else {
      if (!buildOk) throw Object.assign(new Error(`next build failed:\n${buildOutput.slice(-4000)}`), { report });
      const tests = run("pnpm", ["exec", "vitest", "run", "--reporter=dot"], appCopy, { ...env, CI: "1" });
      report.steps.unitTests = "ok";
      report.unitTests = stripAnsi(tests)
        .split("\n")
        .filter((l) => /Test Files|Tests\s/.test(l))
        .map((l) => l.trim());
    }
    report.ok = true;
    return report;
  } finally {
    // Evidence is written on success AND on failure (a refused mutation keeps its own report and diagnostics).
    report.seconds = Math.round((Date.now() - started) / 1000);
    if (opts.evidence) {
      mkdirSync(opts.evidence, { recursive: true });
      for (const name of ["pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml"]) {
        const src = path.join(scratch, "apps", "knowledge", name);
        if (existsSync(src)) cpSync(src, path.join(opts.evidence, name));
      }
      writeFileSync(path.join(opts.evidence, "report.json"), JSON.stringify({ ok: false, ...report }, null, 2) + "\n");
    }
    if (!opts.keep) rmSync(scratch, { recursive: true, force: true });
  }
}

/** `pnpm list` JSON → flat [{ name, version, from, path }] for the internal packages, with what depends on them. */
function internalTree(deps, parent = APP, out = []) {
  for (const [name, d] of Object.entries(deps ?? {})) {
    if (!name.startsWith("@asafarim/")) continue;
    out.push({ name, version: d.version, parent, resolved: d.resolved ?? d.from ?? null });
    internalTree(d.dependencies, name, out);
  }
  return out;
}

function parseArgs(argv) {
  const opts = { keep: false, buildPackages: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keep") opts.keep = true;
    else if (a === "--no-build-packages") opts.buildPackages = false;
    else if (a === "--evidence") opts.evidence = path.resolve(argv[++i]);
    else if (a === "--mutate") {
      const v = argv[++i] ?? "";
      const at = v.lastIndexOf(":");
      if (at <= 0) throw new Error("--mutate takes <package>:<subpath>, e.g. @asafarim/auth-runtime:./authjs-central");
      opts.mutate = { pkg: v.slice(0, at), subpath: v.slice(at + 1) };
    } else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await packedBuild(parseArgs(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } catch (err) {
    if (err.report) process.stdout.write(JSON.stringify(err.report, null, 2) + "\n");
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
