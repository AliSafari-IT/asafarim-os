/**
 * The pure parts of scripts/knowledge-packed-build.mjs (P2a). The full run (pack, install outside the repository,
 * `next build`, unit tests, mutation) is the CI job "Knowledge builds from packed artifacts".
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  importedSpecifiers,
  internalClosure,
  lockedPackages,
  lockIntegrities,
  rewriteManifest,
  scratchWorkspaceYaml,
  withoutExport,
  workspacePackages,
} from "./knowledge-packed-build.mjs";

const pkg = (name, deps = {}, extra = {}) => [
  name,
  { dir: `/x/${name}`, manifest: { name, version: "1.0.0", ...deps, ...extra } },
];

test("the closure follows workspace dependencies transitively, including devDependencies of the app only", () => {
  const packages = new Map([
    pkg("@asafarim/knowledge", {
      dependencies: { "@asafarim/app-sdk": "workspace:*", next: "^16" },
      devDependencies: { "@asafarim/config": "workspace:*" },
    }),
    pkg("@asafarim/app-sdk", {
      dependencies: { "@asafarim/auth-runtime": "workspace:*", ioredis: "^6" },
      devDependencies: { "@asafarim/test-only": "workspace:*" },
    }),
    pkg("@asafarim/auth-runtime", { dependencies: { jose: "6.2.15" } }),
    pkg("@asafarim/config"),
    pkg("@asafarim/test-only"),
  ]);
  assert.deepEqual(internalClosure(packages), ["@asafarim/app-sdk", "@asafarim/auth-runtime", "@asafarim/config"]);
});

test("a workspace dependency that is not a workspace package is an error, not silently skipped", () => {
  const packages = new Map([pkg("@asafarim/knowledge", { dependencies: { "@asafarim/gone": "workspace:*" } })]);
  assert.throws(() => internalClosure(packages), /@asafarim\/gone is not a workspace package/);
});

test("the real closure of Knowledge at this commit (AUTH-P2-R01 § 2)", () => {
  assert.deepEqual(internalClosure(workspacePackages()), [
    "@asafarim/app-manifest",
    "@asafarim/app-sdk",
    "@asafarim/auth-runtime",
    "@asafarim/config",
    "@asafarim/engagement",
    "@asafarim/events",
    "@asafarim/notify",
    "@asafarim/registry-protocol",
    "@asafarim/tags",
    "@asafarim/telemetry",
    "@asafarim/theme",
  ]);
});

test("the copy's manifest: internal → file: tarball, public ranges → exact installed versions, overrides for all internal", () => {
  const manifest = {
    name: "@asafarim/knowledge",
    scripts: { build: "next build", "dev:telemetry": "pnpm --filter @asafarim/telemetry dev" },
    dependencies: { "@asafarim/app-sdk": "workspace:*", next: "^16.4.6", pg: "8.23.1" },
    devDependencies: { "@asafarim/auth-runtime": "workspace:*", vitest: "^5.1.1" },
  };
  const tarballs = {
    "@asafarim/app-sdk": "/t/app-sdk.tgz",
    "@asafarim/auth-runtime": "/t/auth-runtime.tgz",
    "@asafarim/events": "/t/events.tgz",
  };
  const versions = { next: "16.4.6", pg: "8.23.1", vitest: "5.1.4" };
  const { manifest: out, overrides } = rewriteManifest(manifest, { tarballs, installedVersion: (n) => versions[n] });
  assert.deepEqual(out.dependencies, { "@asafarim/app-sdk": "file:/t/app-sdk.tgz", next: "16.4.6", pg: "8.23.1" });
  assert.deepEqual(out.devDependencies, { "@asafarim/auth-runtime": "file:/t/auth-runtime.tgz", vitest: "5.1.4" });
  assert.equal(out.scripts["dev:telemetry"], undefined);
  assert.equal(out.scripts.build, "next build");
  assert.deepEqual(overrides, {
    "@asafarim/app-sdk": "file:/t/app-sdk.tgz",
    "@asafarim/auth-runtime": "file:/t/auth-runtime.tgz",
    "@asafarim/events": "file:/t/events.tgz",
  });
  assert.equal(manifest.dependencies.next, "^16.4.6", "the input is not modified");
});

test("the copy's manifest refuses a missing tarball or an unknown installed version", () => {
  const manifest = { dependencies: { "@asafarim/app-sdk": "workspace:*", next: "^16" } };
  assert.throws(() => rewriteManifest(manifest, { tarballs: {}, installedVersion: () => "16.4.6" }), /no tarball/);
  assert.throws(
    () => rewriteManifest(manifest, { tarballs: { "@asafarim/app-sdk": "/t.tgz" }, installedVersion: () => undefined }),
    /no exact installed version for next/,
  );
});

test("the scratch pnpm settings keep the repo's safety settings, drop its package list, add the overrides", () => {
  const repo = [
    "packages:",
    '  - "packages/*"',
    "  - apps/*",
    "",
    "allowBuilds:",
    "  esbuild: true",
    "overrides:",
    '  "katex@>=0.11.0 <0.18.2": 0.18.9',
    "",
  ].join("\n");
  const yaml = scratchWorkspaceYaml(repo, { "@asafarim/app-sdk": "file:/t/a.tgz" });
  assert.doesNotMatch(yaml, /packages:|packages\/\*|apps\/\*/);
  assert.match(yaml, /^allowBuilds:\n {2}esbuild: true$/m);
  assert.match(
    yaml,
    /^overrides:\n {2}"@asafarim\/app-sdk": "file:\/t\/a.tgz"\n {2}"katex@>=0.11.0 <0.18.2": 0.18.9$/m,
  );
  assert.match(
    scratchWorkspaceYaml("allowBuilds:\n  esbuild: true\n", { a: "file:/a" }),
    /^overrides:\n {2}"a": "file:\/a"$/m,
  );
});

test("the mutation removes exactly one subpath export and refuses an export that isn't there", () => {
  const m = { name: "x", exports: { ".": "./i.js", "./authjs-central": "./c.js" } };
  assert.deepEqual(withoutExport(m, "./authjs-central").exports, { ".": "./i.js" });
  assert.deepEqual(m.exports["./authjs-central"], "./c.js");
  assert.throws(() => withoutExport(m, "./nope"), /has no export "\.\/nope"/);
});

const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@asafarim/app-sdk':
        specifier: file:../../tarballs/asafarim-app-sdk-0.2.6.tgz

packages:

  '@asafarim/auth-runtime@file:../../tarballs/asafarim-auth-runtime-0.2.1.tgz':
    resolution: {integrity: sha512-AAA=, tarball: file:../../tarballs/asafarim-auth-runtime-0.2.1.tgz}
    version: 0.2.1
    engines: {node: '>=24'}

  '@auth/core@0.41.3':
    resolution: {integrity: sha512-BBB=}
    peerDependencies:
      nodemailer: ^7

  jose@6.2.15:
    resolution: {integrity: sha512-CCC=}

snapshots:

  '@asafarim/auth-runtime@file:../../tarballs/asafarim-auth-runtime-0.2.1.tgz':
    dependencies:
      jose: 6.2.15

  next@16.4.6(react@19.3.1):
    dependencies: {}
`;

test("lockfile integrities are read for the internal tarballs only", () => {
  assert.deepEqual(lockIntegrities(LOCK), { "@asafarim/auth-runtime": "sha512-AAA=" });
});

test("locked public packages: name@version from the LAST packages section, internal tarballs excluded", () => {
  assert.deepEqual([...lockedPackages(LOCK)].sort(), ["@auth/core@0.41.3", "jose@6.2.15"]);
  const multi = `---\nlockfileVersion: '9.0'\npackages:\n\n  pnpm@12.16.1:\n    resolution: {}\n\n---\n${LOCK}`;
  assert.deepEqual([...lockedPackages(multi)].sort(), ["@auth/core@0.41.3", "jose@6.2.15"]);
});

test("imported @asafarim specifiers are collected from source, not from tests, e2e or node_modules", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "kpb-test-"));
  try {
    const w = (rel, text) => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    };
    w("lib/a.ts", `import { x } from "@asafarim/app-sdk/central-auth";\nimport "@asafarim/theme";\n`);
    w("instrumentation.ts", `await import("@asafarim/telemetry");`);
    w("app/g.css", `@import "@asafarim/engagement/styles.css";`);
    w("test/t.test.ts", `import "@asafarim/only-in-tests";`);
    w("e2e/s.spec.ts", `import "@asafarim/auth-runtime/session";`);
    w("node_modules/z/index.ts", `import "@asafarim/inside-node-modules";`);
    assert.deepEqual(importedSpecifiers(dir), [
      "@asafarim/app-sdk/central-auth",
      "@asafarim/engagement/styles.css",
      "@asafarim/telemetry",
      "@asafarim/theme",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
