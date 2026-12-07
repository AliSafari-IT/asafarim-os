// The QA stack (deploy/compose.qa.yml, deploy/qa/new-env.mjs, sites/asafarim-os-qa.caddy): it must run as a copy of
// production while sharing nothing with it but the edge's network and the images.
//
//   node --test deploy/qa/qa.test.mjs        (needs the docker CLI; no daemon, no network)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FILES, QA_ADMIN_EMAIL, newEnv, writeEnv } from "./new-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SHA = "a".repeat(40);

/** dotenv text → { NAME: value } (single quotes stripped, as compose does). */
function parse(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^'(.*)'$/, "$1");
  }
  return out;
}

test("new-env: the shared values match across files, and every secret is fresh", () => {
  const env = Object.fromEntries(Object.entries(newEnv()).map(([k, v]) => [k, parse(v)]));
  const pg = env[".env.qa.postgres"];
  assert.ok(
    env[".env.qa.core-api"].CORE_API_DATABASE_URL.includes(`core_api:${pg.CORE_API_DB_PASSWORD}@qa-os-postgres`),
  );
  assert.ok(
    env[".env.qa.core-api"].CORE_API_PROVISIONER_URL.includes(`postgres:${pg.POSTGRES_PASSWORD}@qa-os-postgres`),
  );
  assert.ok(
    env[".env.qa.identity"].IDENTITY_DATABASE_URL.includes(
      `identity:${pg.IDENTITY_DB_PASSWORD}@qa-os-postgres:5432/identity`,
    ),
  );
  assert.equal(env[".env.qa.identity"].IDENTITY_CLIENT_SECRET_KNOWLEDGE, env[".env.qa.knowledge"].OIDC_CLIENT_SECRET);
  assert.equal(env[".env.qa.identity"].IDENTITY_BOOTSTRAP_ADMIN_EMAIL, QA_ADMIN_EMAIL);
  const jwks = JSON.parse(env[".env.qa.identity"].IDENTITY_OIDC_JWKS);
  assert.deepEqual(
    [jwks.keys.length, jwks.keys[0].kty, jwks.keys[0].crv, jwks.keys[0].alg],
    [1, "EC", "P-256", "ES256"],
  );
  assert.ok(jwks.keys[0].d && jwks.keys[0].kid);
  assert.match(env[".env.qa.mailpit"].MP_UI_AUTH, /^testora:[A-Za-z0-9_-]{30,}$/);
  assert.notEqual(newEnv()[".env.qa.knowledge"], newEnv()[".env.qa.knowledge"]);
});

test("new-env: writes every file mode 600, and refuses to write any when one exists", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "qa-env-"));
  try {
    assert.equal(writeEnv(dir), undefined);
    for (const f of FILES) assert.equal(statSync(path.join(dir, f)).mode & 0o777, 0o600);
    const before = readFileSync(path.join(dir, ".env.qa.postgres"), "utf8");
    rmSync(path.join(dir, ".env.qa.mailpit"));
    assert.match(writeEnv(dir), /already exist/);
    assert.equal(readFileSync(path.join(dir, ".env.qa.postgres"), "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `docker compose config` of the QA file in a throwaway copy of its layout, with empty env files. */
function render() {
  const dir = mkdtempSync(path.join(tmpdir(), "qa-compose-"));
  try {
    mkdirSync(path.join(dir, "deploy/qa/initdb"), { recursive: true });
    mkdirSync(path.join(dir, "deploy/core-api/initdb"), { recursive: true });
    cpSync(path.join(root, "deploy/compose.qa.yml"), path.join(dir, "deploy/compose.qa.yml"));
    for (const f of FILES) writeFileSync(path.join(dir, f), "");
    const r = spawnSync("docker", ["compose", "-f", "deploy/compose.qa.yml", "config", "--format", "json"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, IMAGE_TAG: SHA, CORE_API_IMAGE_TAG: SHA, KNOWLEDGE_IMAGE_TAG: SHA },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("compose.qa: its own project, volumes and networks; only edge_net is shared, with qa- aliases", () => {
  const c = render();
  assert.equal(c.name, "asafarim-os-qa");
  const prod = readFileSync(path.join(root, "deploy/compose.prod.yml"), "utf8");
  for (const [name, svc] of Object.entries(c.services)) {
    assert.match(name, /^qa-os-/);
    for (const [net, cfg] of Object.entries(svc.networks ?? {})) {
      if (net !== "edge_net") continue;
      for (const alias of cfg?.aliases ?? []) {
        assert.match(alias, /^qa-os-/, `${name}'s edge alias ${alias}`);
        assert.ok(!new RegExp(`- ${alias}$`, "m").test(prod), `${alias} is also a production alias`);
      }
    }
    for (const p of svc.ports ?? [])
      assert.equal(`${p.host_ip}:${p.published}`, "127.0.0.1:4021", `${name} publishes ${p.published}`);
    for (const env of svc.env_file ?? []) assert.match(path.basename(env.path ?? env), /^\.env\.qa\./);
  }
  assert.deepEqual(Object.keys(c.networks).sort(), ["edge_net", "qa_core", "qa_net"]);
  assert.equal(c.networks.edge_net.external, true);
  for (const v of Object.keys(c.volumes)) assert.match(v, /^qa_/);
  assert.equal(c.services["qa-os-identity"].environment.IDENTITY_ISSUER, "https://id.qa.asafarim.site");
  assert.equal(c.services["qa-os-identity"].environment.IDENTITY_LOGIN_METHOD, "local");
  // Knowledge's own sign-in on qa.asafarim.dev (#481): no identity issuer, codes to the QA mail sink over STARTTLS.
  const kn = c.services["qa-os-knowledge"].environment;
  assert.equal(kn.KNOWLEDGE_AUTH_MODE, "app-auth");
  assert.equal(kn.KNOWLEDGE_PUBLIC_ORIGIN, "https://qa.asafarim.dev");
  assert.equal(kn.OIDC_ISSUER, undefined);
  assert.equal(kn.KNOWLEDGE_SMTP_HOST, "qa-os-mailpit");
  assert.equal(kn.KNOWLEDGE_SMTP_SECURITY, "starttls");
  assert.equal(kn.KNOWLEDGE_SMTP_CA_FILE, "/etc/knowledge/smtp-ca.pem");
  assert.equal(c.services["qa-os-knowledge"].image, `ghcr.io/alisafari-it/asafarim-os:knowledge-${SHA}`);
});

test("the QA site rejects direct Knowledge requests and proxies only the authenticated mail sink", () => {
  const site = readFileSync(path.join(root, "sites/asafarim-os-qa.caddy"), "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");
  const hosts = [...site.matchAll(/^(\S+) \{$/gm)].map((m) => m[1]);
  // learn.qa and id.qa are retired (#472); Knowledge QA is qa.asafarim.dev with its own sign-in (#481).
  assert.deepEqual(hosts, ["qa.asafarim.dev", "mail.qa.asafarim.site"]);
  const [knowledge, mail] = site.split(/\n(?=\S+ \{$)/m).filter((block) => /\{/.test(block));
  assert.match(knowledge, /respond 403/);
  assert.doesNotMatch(knowledge, /reverse_proxy/);
  assert.match(mail, /X-Robots-Tag "noindex, nofollow"/);
  assert.match(mail, /reverse_proxy qa-os-mailpit:8025/);
});

test("the QA identity client is knowledge on learn.qa only, open to any synthetic account (public admission)", () => {
  const { clients } = JSON.parse(readFileSync(path.join(root, "deploy/qa/clients.json"), "utf8"));
  assert.deepEqual(
    clients.map((c) => [c.client_id, c.primary_domain, c.client_secret_env]),
    [["knowledge", "learn.qa.asafarim.site", "IDENTITY_CLIENT_SECRET_KNOWLEDGE"]],
  );
  assert.equal(clients[0].admission, "public");
  assert.ok(clients[0].redirect_uris.every((u) => u.startsWith("https://learn.qa.asafarim.site/")));
});

/**
 * Runs deploy/qa/copy-content.sh against a fake `docker` on PATH: production's container answers the exports, QA's
 * the seeds (stdin recorded). `cli` is the usage line each container's CLI prints.
 */
function copyContent(args, { prodRunning = true, cli = "export-courses|seed-courses" } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "qa-copy-"));
  const fake = path.join(dir, "docker");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
log="${dir}/calls"
if [[ "$1" == ps ]]; then
  [[ "$*" == *project=asafarim-os-qa* ]] && { echo asafarim-os-qa-qa-os-knowledge-1; exit 0; }
  ${prodRunning ? "echo asafarim-os-os-knowledge-1" : "true"}; exit 0
fi
shift
[[ "$1" == -i ]] && shift
name="$1"; shift; shift; shift
echo "$name $*" >> "$log"
case "$1" in
  "") echo "knowledge-cli: usage: knowledge-cli <${cli}> [options]" >&2; exit 2 ;;
  export-articles) echo '{"format":"knowledge-articles"}' ;;
  export-courses) echo '{"format":"knowledge-courses"}' ;;
  seed-*) cat > "${dir}/stdin-$1"; echo '{"inserted":1}' ;;
esac
`,
    { mode: 0o755 },
  );
  const r = spawnSync("bash", [path.join(root, "deploy/qa/copy-content.sh"), ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    encoding: "utf8",
  });
  const read = (f) => {
    try {
      return readFileSync(path.join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  const out = {
    status: r.status,
    stderr: r.stderr,
    calls: read("calls"),
    articles: read("stdin-seed-articles"),
    courses: read("stdin-seed-courses"),
  };
  rmSync(dir, { recursive: true, force: true });
  return out;
}

test("copy-content: exports from production's Knowledge, seeds QA's for the given account, articles first", () => {
  const r = copyContent(["owner@example.com"]);
  assert.equal(r.status, 0, r.stderr);
  const calls = r.calls
    .trim()
    .split("\n")
    .filter((l) => !l.endsWith(" "));
  assert.deepEqual(calls.slice(-4), [
    "asafarim-os-os-knowledge-1 export-articles --out -",
    "asafarim-os-os-knowledge-1 export-courses --out -",
    "asafarim-os-qa-qa-os-knowledge-1 seed-articles --bundle - --email owner@example.com",
    "asafarim-os-qa-qa-os-knowledge-1 seed-courses --bundle - --email owner@example.com",
  ]);
  assert.match(r.articles, /knowledge-articles/);
  assert.match(r.courses, /knowledge-courses/);
  // Production is never seeded.
  assert.ok(!r.calls.includes("asafarim-os-os-knowledge-1 seed"));
});

test("copy-content: refuses without an address, without production, or with an image lacking the course commands", () => {
  assert.notEqual(copyContent([]).status, 0);
  assert.notEqual(copyContent(["not-an-address"]).status, 0);
  const noProd = copyContent(["owner@example.com"], { prodRunning: false });
  assert.notEqual(noProd.status, 0);
  assert.match(noProd.stderr, /production's os-knowledge is not running/);
  const old = copyContent(["owner@example.com"], { cli: "grant|export-articles|seed-articles" });
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /without the course commands/);
  assert.ok(!old.calls.includes("export-"));
});
