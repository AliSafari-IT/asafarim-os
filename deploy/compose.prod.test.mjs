// The production stack's compose file and site file (asafarim-os#45; os-site and asafarim.site: #70; os-docs and
// docs.asafarim.site: #83). Compose parses the file, not a regex:
// these tests read `docker compose config --format json`, the model Compose itself will run.
//
//   node --test deploy/compose.prod.test.mjs        (needs the docker CLI; no daemon, no network)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const composeText = readFileSync(path.join(root, "deploy", "compose.prod.yml"), "utf8");
const siteText = readFileSync(path.join(root, "sites", "asafarim-os.caddy"), "utf8");
const nginxText = readFileSync(path.join(root, "core", "site", "nginx.conf"), "utf8");
const docsManifest = JSON.parse(readFileSync(path.join(root, "apps", "docs", "platform.app.json"), "utf8"));
const activeSite = siteText
  .split("\n")
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");

/** The site-only file (#97): the landing page without id.asafarim.site, for `vps-deploy.sh --site-only`. */
const siteOnlyText = readFileSync(path.join(root, "sites", "asafarim-os-site.caddy"), "utf8");
const activeSiteOnly = siteOnlyText
  .split("\n")
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");

/** One top-level block of a site file, by its exact site address (comments removed). */
function siteBlock(address, text = activeSite) {
  const start = text.search(new RegExp(`^${address.replaceAll(".", "\\.")} \\{`, "m"));
  assert.ok(start >= 0, `the site file has no ${address} block`);
  const end = text.indexOf("\n}", start);
  return text.slice(start, end + 2);
}

/**
 * Render the compose file in a throwaway copy of the layout it expects: deploy/compose.prod.yml, and an EMPTY
 * ../.env.identity and ../.env.docs (Compose refuses a missing env_file, and the real ones hold secrets: never read
 * or print them).
 */
function render(
  env = { IMAGE_TAG: "testsha", SITE_IMAGE_TAG: "sitesha", DOCS_IMAGE_TAG: "docssha", CORE_API_IMAGE_TAG: "coresha" },
) {
  const dir = mkdtempSync(path.join(tmpdir(), "compose-prod-"));
  try {
    mkdirSync(path.join(dir, "deploy"));
    cpSync(path.join(root, "deploy", "compose.prod.yml"), path.join(dir, "deploy", "compose.prod.yml"));
    writeFileSync(path.join(dir, ".env.identity"), "");
    writeFileSync(path.join(dir, ".env.docs"), "");
    writeFileSync(path.join(dir, ".env.core-api"), "");
    writeFileSync(path.join(dir, ".env.admin"), "");
    writeFileSync(path.join(dir, ".env.flow"), "");
    writeFileSync(path.join(dir, ".env.knowledge"), "");
    writeFileSync(path.join(dir, ".env.nats"), "");
    mkdirSync(path.join(dir, "deploy", "core-api", "initdb"), { recursive: true });
    const run = spawnSync("docker", ["compose", "-f", "compose.prod.yml", "config", "--format", "json"], {
      cwd: path.join(dir, "deploy"),
      env: {
        ...process.env,
        IMAGE_TAG: "",
        SITE_IMAGE_TAG: "",
        DOCS_IMAGE_TAG: "",
        CORE_API_IMAGE_TAG: "coresha",
        ADMIN_IMAGE_TAG: "adminsha",
        FLOW_IMAGE_TAG: "flowsha",
        KNOWLEDGE_IMAGE_TAG: "knowledgesha",
        COMPOSE_PROFILES: "",
        ...env,
      },
      encoding: "utf8",
    });
    return run;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rendered = render();
assert.equal(
  rendered.status,
  0,
  `docker compose config failed (is the docker CLI installed?):\n${rendered.stderr}${rendered.error ?? ""}`,
);
const config = JSON.parse(rendered.stdout);
const {
  identity,
  "os-redis": redis,
  "os-site": site,
  "os-docs": docs,
  "breinhap-site": breinhap,
  "igs-site": igs,
} = config.services;
const networkNames = (service) => Object.keys(service.networks ?? {}).sort();

test("the file renders as the asafarim-os project with exactly identity, os-redis, os-site, os-docs, breinhap-site and igs-site", () => {
  assert.equal(config.name, "asafarim-os");
  assert.deepEqual(Object.keys(config.services).sort(), [
    "breinhap-site",
    "identity",
    "igs-site",
    "os-docs",
    "os-redis",
    "os-session-redis",
    "os-site",
  ]);
});

test("breinhap-site runs the Breinhap site image pinned to one full commit sha, never a moving tag", () => {
  assert.match(breinhap.image, /^ghcr\.io\/alisafari-it\/breinhap:site-[0-9a-f]{40}$/);
});

test("breinhap-site is small and hardened like os-site, holds no secrets, and is on edge_net ONLY as breinhap-site", () => {
  assert.equal(breinhap.read_only, true);
  assert.deepEqual(breinhap.cap_drop, ["ALL"]);
  assert.ok(breinhap.security_opt.includes("no-new-privileges:true"));
  assert.ok(Number(breinhap.mem_limit) > 0 && Number(breinhap.mem_limit) <= 32 * 1024 * 1024);
  assert.ok(breinhap.cpus > 0 && breinhap.cpus <= 0.5);
  assert.ok(breinhap.tmpfs?.some((t) => t.startsWith("/tmp")));
  assert.ok(!breinhap.env_file, "breinhap-site holds no secrets");
  assert.deepEqual(networkNames(breinhap), ["edge_net"]);
  assert.deepEqual(breinhap.networks.edge_net.aliases, ["breinhap-site"]);
});

test("igs-site runs the IGS-Pharma landing page image pinned to one full commit sha, never a moving tag", () => {
  assert.match(igs.image, /^ghcr\.io\/alisafari-it\/igs-pharma-site:[0-9a-f]{40}$/);
});

test("igs-site is small and hardened like os-site, holds no secrets, and is on edge_net ONLY as igs-site", () => {
  assert.equal(igs.read_only, true);
  assert.deepEqual(igs.cap_drop, ["ALL"]);
  assert.ok(igs.security_opt.includes("no-new-privileges:true"));
  assert.ok(Number(igs.mem_limit) > 0 && Number(igs.mem_limit) <= 32 * 1024 * 1024);
  assert.ok(igs.cpus > 0 && igs.cpus <= 0.5);
  assert.ok(igs.tmpfs?.some((t) => t.startsWith("/tmp")));
  assert.ok(!igs.env_file, "igs-site holds no secrets");
  assert.deepEqual(networkNames(igs), ["edge_net"]);
  assert.deepEqual(igs.networks.edge_net.aliases, ["igs-site"]);
});

test("the image tag comes from IMAGE_TAG, and there is no default", () => {
  assert.equal(identity.image, "ghcr.io/alisafari-it/asafarim-os:identity-testsha");
  const unset = render({ IMAGE_TAG: "", SITE_IMAGE_TAG: "sitesha", DOCS_IMAGE_TAG: "docssha" });
  assert.notEqual(unset.status, 0, "a deploy without IMAGE_TAG must fail, not pull identity-");
  assert.match(unset.stderr, /IMAGE_TAG/);
});

test("os-site's image tag comes from SITE_IMAGE_TAG, and there is no default", () => {
  assert.equal(site.image, "ghcr.io/alisafari-it/asafarim-os:site-sitesha");
  const unset = render({ IMAGE_TAG: "testsha", SITE_IMAGE_TAG: "", DOCS_IMAGE_TAG: "docssha" });
  assert.notEqual(unset.status, 0, "a deploy without SITE_IMAGE_TAG must fail, not pull site-");
  assert.match(unset.stderr, /SITE_IMAGE_TAG/);
});

test("os-site is small and hardened: read_only, no capabilities, no-new-privileges, at most 32 MB and a CPU limit", () => {
  assert.equal(site.read_only, true);
  assert.deepEqual(site.cap_drop, ["ALL"]);
  assert.ok(site.security_opt.includes("no-new-privileges:true"));
  assert.ok(Number(site.mem_limit) > 0 && Number(site.mem_limit) <= 32 * 1024 * 1024, "os-site: mem_limit <= 32m");
  assert.ok(site.cpus > 0 && site.cpus <= 0.5);
  assert.ok(
    site.tmpfs?.some((t) => t.startsWith("/tmp")),
    "nginx's pid and temp files need a tmpfs /tmp",
  );
  assert.ok(!site.env_file, "os-site holds no secrets");
});

test("os-site is on edge_net ONLY, under the unique alias os-site", () => {
  assert.deepEqual(networkNames(site), ["edge_net"]);
  assert.deepEqual(site.networks.edge_net.aliases, ["os-site"]);
});

test("os-docs's image tag comes from DOCS_IMAGE_TAG, and there is no default (#83)", () => {
  assert.equal(docs.image, "ghcr.io/alisafari-it/asafarim-os:docs-docssha");
  const unset = render({ IMAGE_TAG: "testsha", SITE_IMAGE_TAG: "sitesha", DOCS_IMAGE_TAG: "" });
  assert.notEqual(unset.status, 0, "a deploy without DOCS_IMAGE_TAG must fail, not pull docs-");
  assert.match(unset.stderr, /DOCS_IMAGE_TAG/);
});

test("os-docs is hardened: read_only, no capabilities, no-new-privileges, the manifest's memory and CPU limits", () => {
  assert.equal(docs.read_only, true);
  assert.deepEqual(docs.cap_drop, ["ALL"]);
  assert.ok(docs.security_opt.includes("no-new-privileges:true"));
  assert.equal(docs.mem_limit, String(256 * 1024 * 1024));
  assert.equal(docsManifest.runtime.resources.memory, "256m");
  assert.equal(docs.cpus, docsManifest.runtime.resources.cpus);
  assert.ok(
    docs.tmpfs?.some((t) => t.startsWith("/tmp:")),
    "a read-only root needs a tmpfs /tmp",
  );
  assert.ok(
    docs.tmpfs?.some((t) => t.startsWith("/app/apps/docs/.next/cache:") && t.includes("uid=1000")),
    "Next's cache needs a tmpfs the node user can write",
  );
});

test("os-docs reads its secrets from ../.env.docs only, and signs in through id.asafarim.site (#83)", () => {
  assert.match(composeText, /env_file:\n\s+- \.\.\/\.env\.docs\n/);
  assert.equal(docs.environment.OIDC_ISSUER, identity.environment.IDENTITY_ISSUER);
  assert.equal(docs.environment.ASAFARIM_APP_ID, docsManifest.id);
  assert.equal(docs.environment.HOSTNAME, "0.0.0.0", "Next's standalone server binds to HOSTNAME");
  for (const name of ["AUTH_SECRET", ...docsManifest.secrets]) {
    assert.ok(!(name in docs.environment), `${name} is a secret: it belongs in .env.docs, never in the compose file`);
  }
});

test("os-docs is on edge_net under the unique alias os-docs, and on os_core for core-api: never os_net (identity's Redis)", () => {
  assert.deepEqual(networkNames(docs), ["edge_net", "os_core"]);
  assert.deepEqual(docs.networks.edge_net.aliases, ["os-docs"]);
});

test("os-docs finds core-api by its name on os_core; the credential stays in .env.docs", () => {
  assert.equal(docs.environment.CORE_API_URL, "http://os-core-api:4020");
  assert.ok(!("ASAFARIM_REGISTRY_CREDENTIAL" in docs.environment));
});

test("os-redis is on os_net ONLY: never on edge_net or identity_db", () => {
  assert.deepEqual(networkNames(redis), ["os_net"]);
});

test("without the core profile: core-api and its Postgres are not part of the stack, and nothing publishes a port", () => {
  assert.ok(!("os-core-api" in config.services) && !("os-postgres" in config.services));
  for (const [name, service] of Object.entries(config.services)) {
    assert.ok(!service.ports || service.ports.length === 0, `${name} publishes a port`);
  }
});

test("identity is hardened: read_only, every capability dropped, no-new-privileges, memory and CPU limits", () => {
  assert.equal(identity.read_only, true);
  assert.deepEqual(identity.cap_drop, ["ALL"]);
  assert.ok(identity.security_opt.includes("no-new-privileges:true"));
  assert.ok(
    Number(identity.mem_limit) > 0 && Number(identity.mem_limit) <= 256 * 1024 * 1024,
    "identity needs a mem_limit",
  );
  assert.ok(identity.cpus > 0, "identity needs a cpus limit");
  assert.ok(
    identity.tmpfs?.some((t) => t.startsWith("/tmp")),
    "a read-only root needs a tmpfs /tmp",
  );
});

test("os-redis has its limits, persists to a named volume, and never evicts", () => {
  assert.ok(Number(redis.mem_limit) > 0 && redis.cpus > 0);
  assert.ok(redis.security_opt.includes("no-new-privileges:true"));
  assert.ok(redis.volumes.some((v) => v.type === "volume" && v.source === "os_redis_data" && v.target === "/data"));
  assert.ok(config.volumes.os_redis_data);
  assert.deepEqual(
    redis.command.slice(redis.command.indexOf("--appendonly"), redis.command.indexOf("--appendonly") + 2),
    ["--appendonly", "yes"],
  );
  assert.ok(redis.command.includes("noeviction"), "a full Redis must fail loudly, not drop sessions");
  assert.match(redis.image, /^redis:\d+\.\d+-alpine$/, "pin a minor line, not a floating tag");
});

test("identity joins edge_net under the unique alias os-identity, identity_db, and its private os_net", () => {
  assert.deepEqual(networkNames(identity), ["edge_net", "identity_db", "os_net"]);
  assert.deepEqual(identity.networks.edge_net.aliases, ["os-identity"]);
});

test("edge_net and identity_db are external; os_net is this stack's own", () => {
  assert.equal(config.networks.edge_net.external, true);
  assert.equal(config.networks.edge_net.name, "edge_net");
  assert.equal(config.networks.identity_db.external, true);
  assert.equal(config.networks.identity_db.name, "identity_db");
  assert.ok(!config.networks.os_net.external);
});

test("identity's fixed settings point at this stack's own Redis (logical DB 3) and the public URLs", () => {
  assert.equal(identity.environment.IDENTITY_REDIS_URL, "redis://os-redis:6379/3");
  assert.equal(identity.environment.IDENTITY_ISSUER, "https://id.asafarim.site");
  assert.equal(identity.environment.IDENTITY_HUB_CONTINUE_URL, "https://hub.asafarim.com/oidc/continue");
  assert.equal(identity.environment.IDENTITY_CLIENTS_FILE, "/etc/identity/clients.json");
  assert.equal(identity.environment.IDENTITY_ADMIN_CONSOLE_URL, "https://admin.asafarim.site/");
});

test("the client config is mounted read-only from deploy/identity/clients.json, which is not in git", () => {
  const mount = identity.volumes.find((v) => v.target === "/etc/identity/clients.json");
  assert.ok(mount, "identity must mount its client config");
  assert.equal(mount.type, "bind");
  assert.equal(mount.read_only, true);
  assert.match(mount.source.replaceAll("\\", "/"), /\/deploy\/identity\/clients\.json$|\/identity\/clients\.json$/);
});

test("the secrets come from ../.env.identity (decrypted at the repo root by vps-deploy.sh)", () => {
  assert.match(composeText, /env_file:\n\s+- \.\.\/\.env\.identity\n/);
});

test("the site file serves id.asafarim.site, asafarim.site and its www redirect, docs.asafarim.site, admin.asafarim.site, breinhap.asafarim.site and igs.asafarim.site, nothing else", () => {
  const sites = [...activeSite.matchAll(/^([a-z0-9.*-]+)(?:, [a-z0-9.*-]+)*\s*\{/gm)].map((m) => m[1]);
  assert.deepEqual(sites.sort(), [
    "admin.asafarim.site",
    "asafarim.site",
    "breinhap.asafarim.site",
    "docs.asafarim.site",
    "id.asafarim.site",
    "igs.asafarim.site",
    "mail.asafarim.site",
    "www.asafarim.site",
  ]);
  assert.match(siteBlock("www.asafarim.site"), /redir https:\/\/asafarim\.site\{uri\} 301/);
  // The domain's mail is Hostinger Email: mail.asafarim.site only sends a browser to its webmail, and serves nothing.
  assert.match(siteBlock("mail.asafarim.site"), /^\s*redir https:\/\/mail\.hostinger\.com\/ 302$/m);
  assert.doesNotMatch(siteBlock("mail.asafarim.site"), /reverse_proxy/);
});

test("asafarim.site proxies to os-site's edge_net alias on the port its nginx listens on", () => {
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(siteBlock("asafarim.site"));
  assert.ok(upstream, "asafarim.site must reverse_proxy to os-site");
  assert.ok(site.networks.edge_net.aliases.includes(upstream[1]), `${upstream[1]} is not os-site's edge_net alias`);
  assert.match(nginxText, new RegExp(`^\\s*listen ${upstream[2]};`, "m"));
});

test("asafarim.site has the identity block's headers plus a strict CSP, the same CSP the container sends", () => {
  const block = siteBlock("asafarim.site");
  const id = siteBlock("id.asafarim.site");
  const hsts = /Strict-Transport-Security "([^"]+)"/;
  assert.equal(hsts.exec(block)?.[1], hsts.exec(id)?.[1]);
  assert.match(block, /X-Content-Type-Options nosniff/);
  // `defer`: the edge's values replace the container's instead of each header being sent twice.
  assert.match(block, /^\s*defer$/m);
  const csp = /Content-Security-Policy "([^"]+)"/.exec(block)?.[1] ?? "";
  for (const directive of [
    "default-src 'none'",
    "script-src 'self' https://analytics.asafarim.site",
    "connect-src https://id.asafarim.site https://analytics.asafarim.site",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(csp.split("; ").includes(directive), `the CSP needs ${directive}`);
  }
  // The only other origins are identity, for session.js's /whoami, and our own Umami's page-view counting.
  assert.doesNotMatch(
    csp
      .replace("connect-src https://id.asafarim.site https://analytics.asafarim.site", "")
      .replace("script-src 'self' https://analytics.asafarim.site", ""),
    /https?:|\*|'unsafe-/,
    "no other origins, wildcards or unsafe-* sources",
  );
  assert.equal(/add_header Content-Security-Policy "([^"]+)" always;/.exec(nginxText)?.[1], csp);
  assert.equal(/add_header Strict-Transport-Security "([^"]+)" always;/.exec(nginxText)?.[1], hsts.exec(block)?.[1]);
});

test("the site file proxies id.asafarim.site to identity's alias", () => {
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(siteBlock("id.asafarim.site"));
  assert.ok(upstream, "the site must reverse_proxy to identity");
  assert.ok(
    identity.networks.edge_net.aliases.includes(upstream[1]),
    `the site proxies to ${upstream[1]}, which is not identity's edge_net alias`,
  );
  assert.equal(upstream[2], "3000");
});

test("docs.asafarim.site proxies to os-docs's edge_net alias on the manifest's port, its primary domain (#83)", () => {
  assert.equal(docsManifest.domains.primary, "docs.asafarim.site");
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(siteBlock("docs.asafarim.site"));
  assert.ok(upstream, "docs.asafarim.site must reverse_proxy to os-docs");
  assert.ok(docs.networks.edge_net.aliases.includes(upstream[1]), `${upstream[1]} is not os-docs's edge_net alias`);
  assert.equal(Number(upstream[2]), docsManifest.runtime.port);
});

test("docs.asafarim.site has the landing page's HSTS, nosniff, no Referer, noindex, and no edge CSP", () => {
  const block = siteBlock("docs.asafarim.site");
  const hsts = /Strict-Transport-Security "([^"]+)"/;
  assert.equal(hsts.exec(block)?.[1], hsts.exec(siteBlock("asafarim.site"))?.[1]);
  assert.match(block, /X-Content-Type-Options nosniff/);
  assert.match(block, /Referrer-Policy no-referrer/);
  assert.match(block, /X-Frame-Options DENY/);
  assert.match(block, /X-Robots-Tag "noindex, nofollow"/);
  assert.match(block, /^\s*defer$/m);
  // The app's /api/files sets a sandboxing CSP on SVGs; an edge CSP under `defer` would replace it.
  assert.doesNotMatch(block, /Content-Security-Policy/i);
});

test("breinhap.asafarim.site proxies to breinhap-site's edge_net alias on port 8080", () => {
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(siteBlock("breinhap.asafarim.site"));
  assert.ok(upstream, "breinhap.asafarim.site must reverse_proxy to breinhap-site");
  assert.ok(
    breinhap.networks.edge_net.aliases.includes(upstream[1]),
    `${upstream[1]} is not breinhap-site's edge_net alias`,
  );
  assert.equal(upstream[2], "8080");
});

test("breinhap.asafarim.site has the landing page's HSTS and nosniff, and a strict CSP that allows no other origin", () => {
  const block = siteBlock("breinhap.asafarim.site");
  const hsts = /Strict-Transport-Security "([^"]+)"/;
  assert.equal(hsts.exec(block)?.[1], hsts.exec(siteBlock("asafarim.site"))?.[1]);
  assert.match(block, /X-Content-Type-Options nosniff/);
  assert.match(block, /^\s*defer$/m);
  const csp = /Content-Security-Policy "([^"]+)"/.exec(block)?.[1] ?? "";
  for (const directive of [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(csp.split("; ").includes(directive), `the CSP needs ${directive}`);
  }
  assert.doesNotMatch(csp, /https?:|\*|'unsafe-/, "no other origins, wildcards or unsafe-* sources");
});

test("igs.asafarim.site proxies to igs-site's edge_net alias on port 8080", () => {
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(siteBlock("igs.asafarim.site"));
  assert.ok(upstream, "igs.asafarim.site must reverse_proxy to igs-site");
  assert.ok(igs.networks.edge_net.aliases.includes(upstream[1]), `${upstream[1]} is not igs-site's edge_net alias`);
  assert.equal(upstream[2], "8080");
});

test("igs.asafarim.site has the landing page's HSTS and nosniff, and a strict CSP that allows no other origin", () => {
  const block = siteBlock("igs.asafarim.site");
  const hsts = /Strict-Transport-Security "([^"]+)"/;
  assert.equal(hsts.exec(block)?.[1], hsts.exec(siteBlock("asafarim.site"))?.[1]);
  assert.match(block, /X-Content-Type-Options nosniff/);
  assert.match(block, /^\s*defer$/m);
  const csp = /Content-Security-Policy "([^"]+)"/.exec(block)?.[1] ?? "";
  for (const directive of [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(csp.split("; ").includes(directive), `the CSP needs ${directive}`);
  }
  assert.doesNotMatch(csp, /https?:|\*|'unsafe-/, "no other origins, wildcards or unsafe-* sources");
});

test("id.asafarim.site has no Content-Security-Policy of its own (identity sets a strict one per page)", () => {
  const active = siteBlock("id.asafarim.site");
  assert.doesNotMatch(active, /Content-Security-Policy/i);
  assert.match(active, /Strict-Transport-Security/);
  assert.match(active, /X-Content-Type-Options nosniff/);
});

test("the site-only file serves asafarim.site, its www redirect, docs.asafarim.site, breinhap.asafarim.site and igs.asafarim.site: no id.asafarim.site (#97, #83)", () => {
  const sites = [...activeSiteOnly.matchAll(/^([a-z0-9.*-]+)(?:, [a-z0-9.*-]+)*\s*\{/gm)].map((m) => m[1]);
  assert.deepEqual(sites.sort(), [
    "asafarim.site",
    "breinhap.asafarim.site",
    "docs.asafarim.site",
    "igs.asafarim.site",
    "mail.asafarim.site",
    "www.asafarim.site",
  ]);
  // No block or upstream for identity (the landing page's CSP may still name it as connect-src).
  assert.doesNotMatch(activeSiteOnly, /^\s*id\.asafarim\.site\b/m);
  assert.doesNotMatch(activeSiteOnly, /os-identity/);
});

test("the site-only file's landing, docs, Breinhap and IGS-Pharma blocks are identical to the full site file's (#97, #83)", () => {
  for (const address of [
    "asafarim.site",
    "www.asafarim.site",
    "docs.asafarim.site",
    "breinhap.asafarim.site",
    "igs.asafarim.site",
    "mail.asafarim.site",
  ]) {
    assert.equal(
      siteBlock(address, activeSiteOnly),
      siteBlock(address),
      `${address} differs between the two site files`,
    );
  }
});

// ---- core-api and its Postgres: the "core" profile, which vps-deploy.sh turns on once core-api's env is committed.
const coreRendered = render({
  IMAGE_TAG: "testsha",
  SITE_IMAGE_TAG: "sitesha",
  DOCS_IMAGE_TAG: "docssha",
  CORE_API_IMAGE_TAG: "coresha",
  COMPOSE_PROFILES: "core",
});
assert.equal(coreRendered.status, 0, coreRendered.stderr);
const coreConfig = JSON.parse(coreRendered.stdout);
const { "os-core-api": coreApi, "os-postgres": postgres } = coreConfig.services;

test("the Admin console links (core-api's launcher tile, identity's header) point at the same admin.asafarim.site", () => {
  assert.equal(coreApi.environment.CORE_API_ADMIN_CONSOLE_URL, "https://admin.asafarim.site/");
  assert.equal(coreApi.environment.CORE_API_ADMIN_CONSOLE_URL, identity.environment.IDENTITY_ADMIN_CONSOLE_URL);
});

test("the core profile adds exactly os-core-api and os-postgres", () => {
  assert.deepEqual(Object.keys(coreConfig.services).sort(), [
    "breinhap-site",
    "identity",
    "igs-site",
    "os-core-api",
    "os-docs",
    "os-postgres",
    "os-redis",
    "os-session-redis",
    "os-site",
  ]);
  assert.deepEqual(coreApi.profiles, ["core"]);
  assert.deepEqual(postgres.profiles, ["core"]);
});

test("core-api's image tag comes from CORE_API_IMAGE_TAG, and there is no default", () => {
  assert.equal(coreApi.image, "ghcr.io/alisafari-it/asafarim-os:core-api-coresha");
  const unset = render({ IMAGE_TAG: "t", SITE_IMAGE_TAG: "s", DOCS_IMAGE_TAG: "d", CORE_API_IMAGE_TAG: "" });
  assert.notEqual(unset.status, 0, "a deploy without CORE_API_IMAGE_TAG must fail, not pull core-api-");
  assert.match(unset.stderr, /CORE_API_IMAGE_TAG/);
});

test("os-postgres is Postgres 16 (core-api's pg_dump is 16), on os_core ONLY, persisted, with its init script", () => {
  assert.match(postgres.image, /^postgres:16(\.|-)/);
  assert.deepEqual(networkNames(postgres), ["os_core"]);
  assert.ok(!postgres.ports || postgres.ports.length === 0, "os-postgres publishes no port");
  const mounts = postgres.volumes.map((v) => `${v.source}:${v.target}`);
  assert.ok(
    mounts.some((m) => m.endsWith(":/var/lib/postgresql/data") && m.startsWith("os_pg_data")),
    mounts.join(),
  );
  assert.ok(postgres.volumes.some((v) => v.target === "/docker-entrypoint-initdb.d" && v.read_only));
  assert.ok(postgres.healthcheck?.test?.includes("pg_isready"));
  // TCP, not the socket: the first-start init's temporary server listens on the socket only.
  assert.deepEqual(
    postgres.healthcheck.test.slice(
      postgres.healthcheck.test.indexOf("-h"),
      postgres.healthcheck.test.indexOf("-h") + 2,
    ),
    ["-h", "127.0.0.1"],
  );
  assert.match(composeText, /os-postgres:[\s\S]*?env_file:\n\s+- \.\.\/\.env\.core-api\n/);
});

test("os-core-api is hardened, on os_core ONLY, and its admin API is on the VPS's loopback only", () => {
  assert.equal(coreApi.read_only, true);
  assert.deepEqual(coreApi.cap_drop, ["ALL"]);
  assert.ok(coreApi.security_opt.includes("no-new-privileges:true"));
  assert.ok(Number(coreApi.mem_limit) > 0 && coreApi.cpus > 0);
  assert.deepEqual(networkNames(coreApi), ["os_core"]);
  assert.deepEqual(coreApi.networks.os_core.aliases, ["os-core-api"]);
  assert.equal(coreApi.ports.length, 1);
  assert.equal(coreApi.ports[0].host_ip, "127.0.0.1", "never 0.0.0.0: the admin API is not public");
  assert.equal(String(coreApi.ports[0].published), "4020");
  assert.equal(coreApi.ports[0].target, 4020);
  assert.equal(coreApi.depends_on["os-postgres"].condition, "service_healthy");
  assert.ok(
    coreApi.volumes.some((v) => v.source === "os_core_api_backups" && v.target === "/var/lib/core-api/backups"),
  );
  assert.equal(coreApi.environment.CORE_API_APP_DB_HOST, "os-postgres");
  assert.equal(coreApi.environment.OS_APP_DOCS_UPSTREAM, "os-docs:3000");
  for (const name of [
    "CORE_API_ADMIN_TOKEN",
    "CORE_API_DATABASE_URL",
    "CORE_API_PROVISIONER_URL",
    "CORE_API_TOKEN_SIGNING_JWK",
  ]) {
    assert.ok(!(name in coreApi.environment), `${name} is a secret: it belongs in .env.core-api`);
  }
});

test("in the core profile, only os-core-api publishes a port, and only on 127.0.0.1", () => {
  for (const [name, service] of Object.entries(coreConfig.services)) {
    if (name === "os-core-api") continue;
    assert.ok(!service.ports || service.ports.length === 0, `${name} publishes a port`);
  }
});

test("identity and os-redis are never on os_core", () => {
  assert.ok(!networkNames(coreConfig.services.identity).includes("os_core"));
  assert.ok(!networkNames(coreConfig.services["os-redis"]).includes("os_core"));
});

test("the README's stop command renders: every image tag it needs is set, with and without the core profile", () => {
  const readme = readFileSync(path.join(root, "deploy", "README.md"), "utf8");
  const line = readme
    .split("\n")
    .find((l) => l.includes("docker compose -p asafarim-os") && l.trim().endsWith(" down"));
  assert.ok(line, "the Rollback section's `down` command was not found");
  const vars = Object.fromEntries([...line.matchAll(/\b([A-Z_]+)=(\S+)/g)].map((m) => [m[1], m[2]]));
  for (const profiles of [vars.COMPOSE_PROFILES ?? "", "", "core,admin,flow,nats"]) {
    const r = render({
      IMAGE_TAG: "",
      SITE_IMAGE_TAG: "",
      DOCS_IMAGE_TAG: "",
      CORE_API_IMAGE_TAG: "",
      ADMIN_IMAGE_TAG: "",
      FLOW_IMAGE_TAG: "",
      ...vars,
      COMPOSE_PROFILES: profiles,
    });
    assert.equal(r.status, 0, `profiles '${profiles}': ${r.stderr}`);
  }
});

// ---- the Admin console (#175): its own "admin" profile, on top of "core".
const adminRendered = render({
  IMAGE_TAG: "testsha",
  SITE_IMAGE_TAG: "sitesha",
  DOCS_IMAGE_TAG: "docssha",
  CORE_API_IMAGE_TAG: "coresha",
  ADMIN_IMAGE_TAG: "adminsha",
  COMPOSE_PROFILES: "core,admin",
});
assert.equal(adminRendered.status, 0, adminRendered.stderr);
const adminConfig = JSON.parse(adminRendered.stdout);
const admin = adminConfig.services["os-admin"];

test("os-admin is only in the admin profile: the core profile alone does not start it (it needs ../.env.admin)", () => {
  assert.deepEqual(admin.profiles, ["admin"]);
  assert.ok(!("os-admin" in coreConfig.services));
  assert.ok(!("os-admin" in config.services));
});

test("os-admin's image tag comes from ADMIN_IMAGE_TAG, and there is no default", () => {
  assert.equal(admin.image, "ghcr.io/alisafari-it/asafarim-os:admin-adminsha");
  const unset = render({
    IMAGE_TAG: "t",
    SITE_IMAGE_TAG: "s",
    DOCS_IMAGE_TAG: "d",
    CORE_API_IMAGE_TAG: "c",
    ADMIN_IMAGE_TAG: "",
    COMPOSE_PROFILES: "core,admin",
  });
  assert.notEqual(unset.status, 0, "a deploy without ADMIN_IMAGE_TAG must fail, not pull admin-");
  assert.match(unset.stderr, /ADMIN_IMAGE_TAG/);
});

test("os-admin is hardened, reads its secrets from ../.env.admin only, and signs in through id.asafarim.site", () => {
  assert.equal(admin.read_only, true);
  assert.deepEqual(admin.cap_drop, ["ALL"]);
  assert.ok(admin.security_opt.includes("no-new-privileges:true"));
  assert.ok(Number(admin.mem_limit) > 0 && admin.cpus > 0);
  assert.ok(admin.tmpfs?.some((t) => t.startsWith("/app/core/admin/.next/cache:") && t.includes("uid=1000")));
  assert.match(composeText, /os-admin:[\s\S]*?env_file:\n\s+- \.\.\/\.env\.admin\n/);
  assert.equal(admin.environment.OIDC_ISSUER, adminConfig.services.identity.environment.IDENTITY_ISSUER);
  assert.equal(admin.environment.CORE_API_URL, "http://os-core-api:4020");
  assert.equal(admin.environment.HOSTNAME, "0.0.0.0");
  for (const name of ["AUTH_SECRET", "OIDC_CLIENT_SECRET"]) {
    assert.ok(!(name in admin.environment), `${name} is a secret: it belongs in .env.admin`);
  }
});

test("os-admin is on edge_net under the unique alias os-admin and on os_core for core-api: never os_net", () => {
  assert.deepEqual(networkNames(admin), ["edge_net", "os_core"]);
  assert.deepEqual(admin.networks.edge_net.aliases, ["os-admin"]);
  assert.ok(!admin.ports || admin.ports.length === 0);
});

test("admin.asafarim.site proxies to os-admin's edge_net alias on port 3000, with the private-site headers", () => {
  const block = siteBlock("admin.asafarim.site");
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(block);
  assert.ok(upstream, "admin.asafarim.site must reverse_proxy to os-admin");
  assert.ok(admin.networks.edge_net.aliases.includes(upstream[1]), `${upstream[1]} is not os-admin's edge_net alias`);
  assert.equal(Number(upstream[2]), 3000);
  assert.match(block, /Strict-Transport-Security/);
  assert.match(block, /Referrer-Policy no-referrer/);
  assert.match(block, /X-Robots-Tag "noindex, nofollow"/);
  assert.match(block, /X-Frame-Options DENY/);
  assert.doesNotMatch(block, /Content-Security-Policy/);
});

test("the site-only file has no admin.asafarim.site: the console ships with the full deploy", () => {
  assert.doesNotMatch(siteOnlyText, /admin\.asafarim\.site/);
});

// ---- Flow (flow.asafarim.site): its own "flow" profile, on top of "core", turned on once apps/flow/.env.production.age
// is committed. Its site block is a separate file the deploy appends only then.
const flowManifest = JSON.parse(readFileSync(path.join(root, "apps", "flow", "platform.app.json"), "utf8"));
const flowSiteText = readFileSync(path.join(root, "sites", "asafarim-os-flow.caddy"), "utf8");
const activeFlowSite = flowSiteText
  .split("\n")
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");
const flowRendered = render({
  IMAGE_TAG: "testsha",
  SITE_IMAGE_TAG: "sitesha",
  DOCS_IMAGE_TAG: "docssha",
  CORE_API_IMAGE_TAG: "coresha",
  FLOW_IMAGE_TAG: "flowsha",
  COMPOSE_PROFILES: "core,flow",
});
assert.equal(flowRendered.status, 0, flowRendered.stderr);
const flowConfig = JSON.parse(flowRendered.stdout);
const flow = flowConfig.services["os-flow"];

test("os-flow is only in the flow profile: neither the default stack nor core nor core,admin has it", () => {
  assert.deepEqual(flow.profiles, ["flow"]);
  for (const c of [config, coreConfig, adminConfig]) assert.ok(!("os-flow" in c.services));
  assert.deepEqual(
    Object.keys(flowConfig.services).sort(),
    [...Object.keys(coreConfig.services), "os-flow"].sort(),
    "the flow profile adds os-flow and nothing else",
  );
});

test("os-flow's image tag comes from FLOW_IMAGE_TAG, and there is no default", () => {
  assert.equal(flow.image, "ghcr.io/alisafari-it/asafarim-os:flow-flowsha");
  assert.equal(flowManifest.runtime.image, "flow");
  const unset = render({
    IMAGE_TAG: "t",
    SITE_IMAGE_TAG: "s",
    DOCS_IMAGE_TAG: "d",
    CORE_API_IMAGE_TAG: "c",
    FLOW_IMAGE_TAG: "",
    COMPOSE_PROFILES: "core,flow",
  });
  assert.notEqual(unset.status, 0, "a deploy without FLOW_IMAGE_TAG must fail, not pull flow-");
  assert.match(unset.stderr, /FLOW_IMAGE_TAG/);
});

test("os-flow is hardened like os-docs: read_only, no capabilities, non-root tmpfs, the manifest's limits, a healthcheck", () => {
  assert.equal(flow.read_only, true);
  assert.deepEqual(flow.cap_drop, ["ALL"]);
  assert.ok(flow.security_opt.includes("no-new-privileges:true"));
  assert.equal(flowManifest.runtime.resources.memory, "192m");
  assert.equal(flow.mem_limit, String(192 * 1024 * 1024));
  assert.equal(flow.cpus, flowManifest.runtime.resources.cpus);
  assert.ok(flow.tmpfs?.some((t) => t.startsWith("/tmp:")));
  assert.ok(flow.tmpfs?.some((t) => t.startsWith("/app/apps/flow/.next/cache:") && t.includes("uid=1000")));
  assert.ok(!("user" in flow) || flow.user !== "root", "the image's node user, never root");
  assert.ok(
    flow.healthcheck?.test?.some((a) => a.endsWith(`:${flowManifest.runtime.port}${flowManifest.runtime.health.live}`)),
    JSON.stringify(flow.healthcheck),
  );
  assert.ok(!flow.ports || flow.ports.length === 0, "os-flow publishes no port");
});

test("os-flow reads its secrets from ../.env.flow only; its settings: client flow, identity, core-api, Docs, and a bus only when given", () => {
  assert.match(composeText, /os-flow:[\s\S]*?env_file:\n\s+- \.\.\/\.env\.flow\n/);
  assert.equal(flow.environment.ASAFARIM_APP_ID, flowManifest.id);
  assert.equal(flow.environment.OIDC_ISSUER, flowConfig.services.identity.environment.IDENTITY_ISSUER);
  assert.equal(flow.environment.CORE_API_URL, "http://os-core-api:4020");
  assert.equal(flow.environment.APP_CONFIG_DOCS_URL, "https://docs.asafarim.site");
  assert.equal(flow.environment.APP_CONFIG_DOCS_URL, `https://${docsManifest.domains.primary}`);
  assert.equal(flow.environment.HOSTNAME, "0.0.0.0");
  // The bus address comes from OS_NATS_URL (empty unless the deploy runs os-nats): see the event bus tests below.
  assert.equal(flow.environment.ASAFARIM_NATS_URL, "", "no bus unless the deploy gives one");
  for (const name of ["AUTH_SECRET", "OIDC_CLIENT_SECRET", "DATABASE_URL", "ASAFARIM_REGISTRY_CREDENTIAL"]) {
    assert.ok(!(name in flow.environment), `${name} is a secret: it belongs in .env.flow`);
  }
});

test("os-flow is on edge_net under the unique alias os-flow and on os_core for core-api and os-postgres: never os_net", () => {
  assert.deepEqual(networkNames(flow), ["edge_net", "os_core"]);
  assert.deepEqual(flow.networks.edge_net.aliases, ["os-flow"]);
  assert.ok("os-core-api" in flow.depends_on);
});

test("core-api polls Flow's health where it runs, on os_core", () => {
  assert.equal(coreApi.environment.OS_APP_FLOW_UPSTREAM, `os-flow:${flowManifest.runtime.port}`);
});

test("the Flow site file is ONE block: flow.asafarim.site → os-flow's edge_net alias on the manifest's port", () => {
  const sites = [...activeFlowSite.matchAll(/^([a-z0-9.*-]+)(?:, [a-z0-9.*-]+)*\s*\{/gm)].map((m) => m[1]);
  assert.deepEqual(sites, [flowManifest.domains.primary]);
  assert.equal(flowManifest.domains.primary, "flow.asafarim.site");
  const block = siteBlock("flow.asafarim.site", activeFlowSite);
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(block);
  assert.ok(upstream, "flow.asafarim.site must reverse_proxy to os-flow");
  assert.ok(flow.networks.edge_net.aliases.includes(upstream[1]), `${upstream[1]} is not os-flow's edge_net alias`);
  assert.equal(Number(upstream[2]), flowManifest.runtime.port);
  // The same private-site headers as docs.asafarim.site and admin.asafarim.site.
  assert.equal(
    block.replace(/^flow\.asafarim\.site/, "x").replace(/reverse_proxy \S+/, "rp"),
    siteBlock("admin.asafarim.site")
      .replace(/^admin\.asafarim\.site/, "x")
      .replace(/reverse_proxy \S+/, "rp"),
  );
  assert.doesNotMatch(block, /Content-Security-Policy/);
});

test("flow.asafarim.site is in neither the full nor the site-only file: only a deploy with Flow appends it", () => {
  assert.doesNotMatch(activeSite, /flow\.asafarim\.site|os-flow/);
  assert.doesNotMatch(activeSiteOnly, /flow\.asafarim\.site|os-flow/);
  // Appended to the full file, the two still define each host once.
  const both = `${activeSite}\n${activeFlowSite}`;
  const hosts = [...both.matchAll(/^([a-z0-9.*-]+)\s*\{/gm)].map((m) => m[1]);
  assert.equal(new Set(hosts).size, hosts.length, hosts.join());
});

// ---- ASafariM Knowledge (asafarim.dev since #462, before that learn.asafarim.site, #361): its own "knowledge" profile, on top of "core", turned on once
// apps/knowledge/.env.production.age is committed. Its site block is a separate file the deploy appends only then.
const knowledgeManifest = JSON.parse(readFileSync(path.join(root, "apps", "knowledge", "platform.app.json"), "utf8"));
const activeKnowledgeSite = readFileSync(path.join(root, "sites", "asafarim-os-knowledge.caddy"), "utf8")
  .split("\n")
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");
const knowledgeRendered = render({
  IMAGE_TAG: "testsha",
  SITE_IMAGE_TAG: "sitesha",
  DOCS_IMAGE_TAG: "docssha",
  CORE_API_IMAGE_TAG: "coresha",
  KNOWLEDGE_IMAGE_TAG: "knowledgesha",
  COMPOSE_PROFILES: "core,knowledge",
});
assert.equal(knowledgeRendered.status, 0, knowledgeRendered.stderr);
const knowledgeConfig = JSON.parse(knowledgeRendered.stdout);
const knowledge = knowledgeConfig.services["os-knowledge"];

test("os-knowledge is only in the knowledge profile, and the profile adds nothing else", () => {
  assert.deepEqual(knowledge.profiles, ["knowledge"]);
  for (const c of [config, coreConfig, adminConfig, flowConfig]) assert.ok(!("os-knowledge" in c.services));
  assert.deepEqual(
    Object.keys(knowledgeConfig.services).sort(),
    [...Object.keys(coreConfig.services), "os-knowledge"].sort(),
  );
});

test("os-knowledge's image tag comes from KNOWLEDGE_IMAGE_TAG, and there is no default", () => {
  assert.equal(knowledge.image, "ghcr.io/alisafari-it/asafarim-os:knowledge-knowledgesha");
  assert.equal(knowledgeManifest.runtime.image, "knowledge");
  const unset = render({
    IMAGE_TAG: "t",
    SITE_IMAGE_TAG: "s",
    DOCS_IMAGE_TAG: "d",
    CORE_API_IMAGE_TAG: "c",
    KNOWLEDGE_IMAGE_TAG: "",
    COMPOSE_PROFILES: "core,knowledge",
  });
  assert.notEqual(unset.status, 0, "a deploy without KNOWLEDGE_IMAGE_TAG must fail, not pull knowledge-");
  assert.match(unset.stderr, /KNOWLEDGE_IMAGE_TAG/);
});

test("os-knowledge is hardened like os-flow: read_only, no capabilities, non-root tmpfs, the manifest's limits, a healthcheck", () => {
  assert.equal(knowledge.read_only, true);
  assert.deepEqual(knowledge.cap_drop, ["ALL"]);
  assert.ok(knowledge.security_opt.includes("no-new-privileges:true"));
  assert.equal(knowledgeManifest.runtime.resources.memory, "256m");
  assert.equal(knowledge.mem_limit, String(256 * 1024 * 1024));
  assert.equal(knowledge.cpus, knowledgeManifest.runtime.resources.cpus);
  assert.ok(knowledge.tmpfs?.some((t) => t.startsWith("/app/apps/knowledge/.next/cache:") && t.includes("uid=1000")));
  assert.ok(
    knowledge.healthcheck?.test?.some((a) =>
      a.endsWith(`:${knowledgeManifest.runtime.port}${knowledgeManifest.runtime.health.live}`),
    ),
  );
  assert.ok(!knowledge.ports || knowledge.ports.length === 0, "os-knowledge publishes no port");
});

test("os-knowledge reads its secrets from ../.env.knowledge only; its own sign-in (app-auth) and core-api in the environment", () => {
  assert.match(composeText, /os-knowledge:[\s\S]*?env_file:\n\s+- \.\.\/\.env\.knowledge\n/);
  assert.equal(knowledge.environment.ASAFARIM_APP_ID, knowledgeManifest.id);
  // #485: Knowledge signs people in itself on asafarim.dev; no identity issuer, codes through the production mail account.
  assert.equal(knowledge.environment.KNOWLEDGE_AUTH_MODE, "app-auth");
  assert.equal(knowledge.environment.OIDC_ISSUER, undefined);
  assert.equal(knowledge.environment.KNOWLEDGE_SMTP_HOST, "smtp.gmail.com");
  assert.equal(knowledge.environment.KNOWLEDGE_SMTP_SECURITY, "tls");
  assert.equal(knowledge.environment.CORE_API_URL, "http://os-core-api:4020");
  for (const name of [
    "AUTH_SECRET",
    "OIDC_CLIENT_SECRET",
    "DATABASE_URL",
    "ASAFARIM_REGISTRY_CREDENTIAL",
    "KNOWLEDGE_APP_AUTH_SECRET",
    "KNOWLEDGE_SMTP_USER",
    "KNOWLEDGE_SMTP_PASSWORD",
  ]) {
    assert.ok(!(name in knowledge.environment), `${name} is a secret: it belongs in .env.knowledge`);
  }
});

test("os-knowledge is on edge_net as os-knowledge and on os_core, never os_net; core-api polls it there", () => {
  assert.deepEqual(networkNames(knowledge), ["edge_net", "os_core"]);
  assert.deepEqual(knowledge.networks.edge_net.aliases, ["os-knowledge"]);
  assert.ok("os-core-api" in knowledge.depends_on);
  assert.equal(coreApi.environment.OS_APP_KNOWLEDGE_UPSTREAM, `os-knowledge:${knowledgeManifest.runtime.port}`);
});

test("the Knowledge site file: the manifest's host → os-knowledge on the manifest's port, public (indexable), then the old host's redirect", () => {
  const sites = [...activeKnowledgeSite.matchAll(/^([a-z0-9.*-]+)(?:, [a-z0-9.*-]+)*\s*\{/gm)].map((m) => m[1]);
  // #485: www.asafarim.dev redirects to the primary host too (its DNS follows asafarim.dev).
  assert.deepEqual(sites, [knowledgeManifest.domains.primary, "www.asafarim.dev", "learn.asafarim.site"]);
  assert.equal(knowledgeManifest.domains.primary, "asafarim.dev");
  const block = siteBlock("asafarim.dev", activeKnowledgeSite);
  const upstream = /reverse_proxy ([\w-]+):(\d+)/.exec(block);
  assert.ok(upstream);
  assert.ok(knowledge.networks.edge_net.aliases.includes(upstream[1]));
  assert.equal(Number(upstream[2]), knowledgeManifest.runtime.port);
  assert.match(block, /Strict-Transport-Security/);
  assert.match(block, /X-Frame-Options DENY/);
  assert.doesNotMatch(block, /X-Robots-Tag/, "public articles may be indexed; the studio sends its own noindex");
  assert.doesNotMatch(block, /Content-Security-Policy/);
});

test("www.asafarim.dev (#485) only redirects every page to the same path on asafarim.dev", () => {
  const block = siteBlock("www.asafarim.dev", activeKnowledgeSite);
  assert.match(block, /redir https:\/\/asafarim\.dev\{uri\} 301/);
  assert.doesNotMatch(block, /reverse_proxy/);
});

test("learn.asafarim.site (#462) only redirects: pages to the same path on asafarim.dev, sign-in routes never forwarded", () => {
  const block = siteBlock("learn.asafarim.site", activeKnowledgeSite);
  assert.doesNotMatch(block, /reverse_proxy/, "the old host serves nothing itself");
  assert.match(block, /Strict-Transport-Security/);
  const auth = /handle \/api\/auth\/\* \{\s*redir (\S+) (\d+)\s*\}/.exec(block);
  assert.ok(auth, "sign-in routes have their own rule");
  // A callback's code and state belong to a sign-in started on the old host: the new sign-in page, no query, no path.
  assert.equal(auth[1], "https://asafarim.dev/auth/sign-in");
  assert.doesNotMatch(auth[1], /\{(uri|query|path)\}/);
  assert.equal(auth[2], "302");
  const rest = /handle \{\s*redir (\S+) (\d+)\s*\}/.exec(block);
  assert.ok(rest);
  assert.equal(rest[1], `https://${knowledgeManifest.domains.primary}{uri}`);
  assert.equal(rest[2], "301");
});

test("learn.asafarim.site is in neither the full nor the site-only file, and the appended files define each host once", () => {
  assert.doesNotMatch(activeSite, /learn\.asafarim\.site|os-knowledge/);
  assert.doesNotMatch(activeSiteOnly, /learn\.asafarim\.site|os-knowledge/);
  const all = `${activeSite}\n${activeFlowSite}\n${activeKnowledgeSite}`;
  const hosts = [...all.matchAll(/^([a-z0-9.*-]+)\s*\{/gm)].map((m) => m[1]);
  assert.equal(new Set(hosts).size, hosts.length, hosts.join());
});

// ---- the event bus (asafarim-os#259): its own "nats" profile, on top of "core", turned on once
// core/nats/.env.production.age is committed.
const natsConfText = readFileSync(path.join(root, "deploy", "nats", "nats.conf"), "utf8");
/** nats.conf without comment-only lines and trailing comments. */
const natsConf = natsConfText
  .split("\n")
  .map((l) => l.replace(/\s+#.*$/, ""))
  .filter((l) => !l.trim().startsWith("#"))
  .join("\n");
const natsRendered = render({
  IMAGE_TAG: "testsha",
  SITE_IMAGE_TAG: "sitesha",
  DOCS_IMAGE_TAG: "docssha",
  CORE_API_IMAGE_TAG: "coresha",
  COMPOSE_PROFILES: "core,nats",
});
assert.equal(natsRendered.status, 0, natsRendered.stderr);
const natsConfig = JSON.parse(natsRendered.stdout);
const nats = natsConfig.services["os-nats"];

test("os-nats is only in the nats profile: neither the default stack nor core nor core,admin nor core,flow has it", () => {
  assert.deepEqual(nats.profiles, ["nats"]);
  for (const c of [config, coreConfig, adminConfig, flowConfig]) assert.ok(!("os-nats" in c.services));
  assert.deepEqual(
    Object.keys(natsConfig.services).sort(),
    [...Object.keys(coreConfig.services), "os-nats"].sort(),
    "the nats profile adds os-nats and nothing else",
  );
});

test("os-nats runs a pinned minor line of the official image, never a floating tag", () => {
  assert.match(nats.image, /^nats:2\.\d+-alpine$/);
});

test("os-nats is hardened like the other services: read_only, no capabilities, a small tmpfs, limits, a healthcheck", () => {
  assert.equal(nats.read_only, true);
  assert.deepEqual(nats.cap_drop, ["ALL"]);
  assert.ok(nats.security_opt.includes("no-new-privileges:true"));
  assert.ok(nats.tmpfs?.some((t) => t.startsWith("/tmp:")));
  assert.ok(Number(nats.mem_limit) > 0 && Number(nats.mem_limit) <= 256 * 1024 * 1024, "within the dev bus's 256m");
  assert.ok(nats.cpus > 0 && nats.cpus <= 0.5);
  assert.ok(
    nats.healthcheck?.test?.some((a) => a.includes("127.0.0.1:8222/healthz?js-enabled-only=true")),
    JSON.stringify(nats.healthcheck),
  );
});

test("os-nats keeps its store on a named volume and mounts its config DIRECTORY read-only, not one file", () => {
  const store = nats.volumes.find((v) => v.target === "/data");
  assert.equal(store?.type, "volume");
  assert.equal(store?.source, "os_nats_data");
  const conf = nats.volumes.find((v) => v.target === "/etc/nats");
  assert.equal(conf?.type, "bind");
  assert.equal(conf?.read_only, true);
  assert.ok(conf.source.endsWith(`${path.sep}nats`), "the directory deploy/nats, not deploy/nats/nats.conf");
  assert.deepEqual(nats.command.slice(0, 2), ["-c", "/etc/nats/nats.conf"]);
  assert.ok(nats.command.includes("-js"));
  assert.equal(nats.command[nats.command.indexOf("-sd") + 1], "/data");
  assert.ok("os_nats_data" in natsConfig.volumes);
});

test("os-nats is on os_core ONLY, as os-nats, and publishes no port: never edge_net", () => {
  assert.deepEqual(networkNames(nats), ["os_core"]);
  assert.deepEqual(nats.networks.os_core.aliases, ["os-nats"]);
  assert.ok(!nats.ports || nats.ports.length === 0, "os-nats publishes no port");
  for (const [name, service] of Object.entries(natsConfig.services)) {
    if (name === "os-core-api") continue;
    assert.ok(!service.ports || service.ports.length === 0, `${name} publishes a port`);
  }
});

test("only core-api's side of the stack, the database and the apps core-api serves share a network with the bus", () => {
  const onCore = Object.entries(natsConfig.services)
    .filter(([, service]) => networkNames(service).includes("os_core"))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(onCore, ["os-core-api", "os-docs", "os-nats", "os-postgres", "os-session-redis"]);
  assert.ok(!networkNames(natsConfig.services.identity).includes("os_core"));
  assert.ok(!networkNames(natsConfig.services["os-redis"]).includes("os_core"));
});

test("os-nats reads its two values from ../.env.nats only; nothing secret is in its environment", () => {
  assert.match(composeText, /os-nats:[\s\S]*?env_file:\n\s+- \.\.\/\.env\.nats\n/);
  for (const name of Object.keys(nats.environment ?? {})) {
    assert.ok(!/PASSWORD|SEED|SECRET|TOKEN|ISSUER/.test(name), `${name} is a secret: it belongs in .env.nats`);
  }
});

test("nats.conf refuses anonymous clients: the callout, the one `core` login, and no other way in", () => {
  assert.match(natsConf, /auth_callout\s*\{[^}]*issuer:\s*\$NATS_AUTH_ISSUER/);
  assert.match(natsConf, /auth_users:\s*\[\s*core\s*\]/);
  assert.match(natsConf, /users:\s*\[\s*\{\s*user:\s*core,\s*password:\s*\$NATS_CORE_PASSWORD\s*\}\s*\]/);
  // Exactly one login is configured, and it is core-api's.
  assert.equal([...natsConf.matchAll(/\buser:/g)].length, 1);
  for (const forbidden of [
    "no_auth_user",
    "token",
    "nkey",
    "allow_anonymous",
    "tls",
    "websocket",
    "leafnodes",
    "mqtt",
  ]) {
    assert.ok(!new RegExp(`\\b${forbidden}\\b`).test(natsConf), `nats.conf must not set ${forbidden}`);
  }
  assert.match(natsConf, /OS\s*\{[^}]*jetstream:\s*enabled/);
});

test("nats.conf holds no secret: both values come from the environment", () => {
  assert.match(natsConf, /password:\s*\$NATS_CORE_PASSWORD/);
  assert.doesNotMatch(natsConf, /\bA[A-Z2-7]{55}\b/, "no nkey literal");
  assert.doesNotMatch(natsConf, /password:\s*(?!\$)\S/, "no literal password");
});

test("nats.conf is the dev bus's design: the same accounts and callout blocks", () => {
  const dev = readFileSync(path.join(root, "scripts", "dev", "nats", "nats.conf"), "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
  const prod = natsConf
    .replace(/max_connections:\s*\d+/, "")
    .replace(/\s+/g, " ")
    .trim();
  assert.equal(prod, dev);
});

// ---- the bus's address (asafarim-os#259, part 2): core-api, Docs and Flow get it from OS_NATS_URL, which the deploy sets
// only when it runs os-nats. Unset, all three get an empty address and run without a bus, as before.
test("without OS_NATS_URL, core-api, Docs and Flow get an EMPTY bus address: a deploy without the bus is what it was", () => {
  // Flow is in its own profile, so it comes from the render that has it.
  for (const [service, key] of [
    [natsConfig.services["os-core-api"], "CORE_API_NATS_URL"],
    [natsConfig.services["os-docs"], "ASAFARIM_NATS_URL"],
    [flowConfig.services["os-flow"], "ASAFARIM_NATS_URL"],
  ]) {
    assert.equal(service.environment[key], "", `${key} is empty without OS_NATS_URL`);
  }
});

test("with OS_NATS_URL, core-api, Docs and Flow are given the address, and nothing else mentions the bus", () => {
  const url = "nats://os-nats:4222";
  const withUrl = render({
    IMAGE_TAG: "testsha",
    SITE_IMAGE_TAG: "sitesha",
    DOCS_IMAGE_TAG: "docssha",
    CORE_API_IMAGE_TAG: "coresha",
    COMPOSE_PROFILES: "core,flow,nats",
    OS_NATS_URL: url,
  });
  assert.equal(withUrl.status, 0, withUrl.stderr);
  const c = JSON.parse(withUrl.stdout).services;
  assert.equal(c["os-core-api"].environment.CORE_API_NATS_URL, url);
  assert.equal(c["os-docs"].environment.ASAFARIM_NATS_URL, url);
  assert.equal(c["os-flow"].environment.ASAFARIM_NATS_URL, url);
  for (const name of ["identity", "os-redis", "os-site", "breinhap-site", "igs-site", "os-postgres"]) {
    assert.ok(!JSON.stringify(c[name]).includes("NATS"), `${name} has no bus setting`);
  }
  // The address is the bus's alias and its client port.
  assert.equal(c["os-nats"].networks.os_core.aliases[0], "os-nats");
  assert.match(url, /^nats:\/\/os-nats:4222$/);
});

test("core-api's login on the bus is a secret: it is in .env.core-api, never in the compose file", () => {
  for (const name of ["CORE_API_NATS_USER", "CORE_API_NATS_PASSWORD", "CORE_API_NATS_ISSUER_SEED"]) {
    assert.ok(!(name in natsConfig.services["os-core-api"].environment), `${name} belongs in .env.core-api`);
    assert.doesNotMatch(composeText.replace(/^\s*#.*$/gm, ""), new RegExp(name));
  }
});

test("central app sessions use a separate encrypted-record Redis, never Identity Redis", () => {
  const service = config.services["os-session-redis"];
  assert.deepEqual(networkNames(service), ["os_core"]);
  assert.equal(service.ports, undefined);
  assert.ok(service.command.includes("noeviction"));
  for (const name of ["os-docs", "os-flow", "os-knowledge"]) {
    const services =
      name === "os-flow" ? flowConfig.services : name === "os-knowledge" ? knowledgeConfig.services : config.services;
    assert.equal(services[name].environment.AUTH_SESSION_REDIS_URL, "redis://os-session-redis:6379/0");
  }
});
