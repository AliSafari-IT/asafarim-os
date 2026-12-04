#!/usr/bin/env node
/**
 * `pnpm e2e:knowledge-identity` (P2d, AUTH-P2-R01 § 5): Knowledge's account and profile acceptance (K1–K10) against
 * the REAL services, in a real browser, with synthetic people only:
 *
 *   identity  core/identity in local mode (email codes into a loopback SMTP sink), Knowledge's client on public
 *             admission like the QA stack; its own database and Redis db. In CI the identity IMAGE built from the
 *             tested commit (KIE2E_IDENTITY_IMAGE, run with --network host); locally core/identity/src/server.ts.
 *   core-api  core/core-api: the registry, Knowledge's install (its database and credential), role grants and
 *             mappings, the access token Knowledge's authorization comes from.
 *   Knowledge apps/knowledge's production build (`next start`), configured as QA runs it.
 *
 * Everything is the harness's own: databases kie2e_core, kie2e_identity and core-api's app_knowledge (a fixed name,
 * core-api provision.ts), Redis dbs 11 (identity) and 12 (Knowledge sessions), keys and secrets made for this run in
 * a temporary folder. Because it drops and flushes them, it never uses a server it does not own (AUTH-P2-R13 P1,
 * scripts/dev/kie2e-services.mjs): by default it starts its OWN throwaway Postgres and Redis on free ports and removes
 * them afterwards; a server handed in with KIE2E_ADMIN_URL / KIE2E_REDIS_URL is used only if it is empty (then
 * claimed with a marker) or already carries the harness's marker, and is locked for the run. The dev stack's servers
 * are refused. The fixed service ports below must be free, so two runs cannot overlap.
 *
 * Phases (apps/knowledge/playwright.identity.config.ts, specs in apps/knowledge/e2e-identity/):
 *   1. Knowledge's client on `public` admission: every spec not tagged @restricted.
 *   2. The same identity restarted with Knowledge's client on `restricted` admission: the @restricted specs (K3, and
 *      the returning-session and cross-tab denial returns).
 *
 * P5 (#463), opt-in: with KIE2E_TESTORA_DIR set to a checkout of AliSafari-IT/asafarim-platform whose Testora is
 * already built (`pnpm --filter testora build`, standalone), the SAME identity also gets Testora's client, and a third
 * phase runs Testora's real production server next to Knowledge for the two-app specs (@two-app): one account and SSO
 * across both, app-specific authorization, and logout across both. Testora gets its own database (kie2e_testora,
 * migrated with its own migrations) and its own Redis db (13). Without KIE2E_TESTORA_DIR nothing about Testora runs and
 * the @two-app specs are not selected (they are never skipped inside a run that selected them).
 *
 *   pnpm e2e:knowledge-identity [--skip-build] [-- <playwright args>]
 *   KIE2E_TESTORA_DIR=/path/to/asafarim-platform pnpm e2e:knowledge-identity …   (adds phase 3, the two-app specs)
 *   KIE2E_TESTORA_DIR=… pnpm e2e:knowledge-identity --two-app-only …              (phase 3 alone: CI's two-app-e2e job)
 * KIE2E_REQUIRE_TESTORA=1 (CI) refuses to start without a Testora build, so phase 3 can never be silently omitted.
 *
 * P3b T5 (#339), opt-in: with KIE2E_HUB_DIR also set (a checkout of asafarim-platform whose Hub is built, `pnpm
 * --filter @asafarim/hub build`, with the account-link endpoints of PR B), phase 3 also starts Hub's production server
 * on its own platform database (kie2e_platform, every Prisma migration applied, one synthetic platform user with a
 * password) with the `testora` link client enabled, turns on Testora's legacy link against it, and then runs the
 * @hub-link specs (T5). Without KIE2E_HUB_DIR nothing about Hub runs and @hub-link is not selected.
 * KIE2E_REQUIRE_HUB=1 (CI) refuses to start without KIE2E_HUB_DIR and a Hub build, so T5 can never be silently omitted.
 * T5 always runs against this harness's OWN loopback Hub (HUB_URL below); it cannot target a deployed Hub, and its
 * fixtures drop and recreate databases, so never point it at staging or production. Staging T5 is a separate,
 * manual procedure: apps/knowledge/e2e-identity/README-t05-staging.md.
 *   KIE2E_ADMIN_URL=… KIE2E_REDIS_URL=… pnpm e2e:knowledge-identity …   (dedicated servers, e.g. CI's services)
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { bold, green, red, waitFor } from "./infra.mjs";
import { ROOT } from "./keys.mjs";
import {
  acquireRunLock,
  checkLoopback,
  checkPortsFree,
  claimPostgres,
  claimRedis,
  flushRedisDb,
  startOwnPostgres,
  startOwnRedis,
} from "./kie2e-services.mjs";
import { startMailSink } from "./mail-sink.mjs";

export const PORTS = {
  identity: 4310,
  coreApi: 4320,
  knowledge: 4340,
  testora: 4350,
  hub: 4360,
  smtp: 4325,
  mail: 4326,
  adminCallback: 4399,
};
export const ISSUER = `http://localhost:${PORTS.identity}`;
export const KNOWLEDGE_URL = `http://localhost:${PORTS.knowledge}`;
export const TESTORA_URL = `http://localhost:${PORTS.testora}`;
export const HUB_URL = `http://localhost:${PORTS.hub}`;
const PLATFORM_DATABASE = "kie2e_platform";
/** T5's synthetic Hub-era account: the platform user whose id a Testora account links. Never a real person. */
export const LEGACY_EMAIL = "kie2e-legacy@e2e.test";
export const ADMIN_EMAIL = "kie2e-admin@e2e.test";
export const REDIS_DB = { identity: 11, knowledge: 12, testora: 13 };
const TESTORA_DATABASE = "kie2e_testora";
const DATABASES = ["kie2e_core", "kie2e_identity", "app_knowledge"];
const ROLES = ["kie2e_core_api", "kie2e_identity", "app_knowledge"];

const KNOWLEDGE_DIR = path.join(ROOT, "apps/knowledge");
const secret = (bytes = 32) => randomBytes(bytes).toString("base64url");

export { checkLoopback };

/**
 * One identity clients file: Knowledge (confidential, like QA) on `admission`, the console client the specs use, and,
 * with `testora`, Testora's client (confidential, with its back-channel logout route, as registered in production).
 */
export function clientsFile(admission, { testora = false } = {}) {
  const testoraClient = {
    client_id: "testora",
    primary_domain: "localhost",
    redirect_uris: [`${TESTORA_URL}/api/auth/callback/asafarim`],
    post_logout_redirect_uris: [`${TESTORA_URL}/`],
    backchannel_logout_uri: `${TESTORA_URL}/api/auth/backchannel-logout`,
    client_secret_env: "IDENTITY_CLIENT_SECRET_TESTORA",
    admission,
  };
  return {
    clients: [
      ...(testora ? [testoraClient] : []),
      {
        client_id: "knowledge",
        primary_domain: "localhost",
        redirect_uris: [`${KNOWLEDGE_URL}/api/auth/callback/asafarim`],
        post_logout_redirect_uris: [`${KNOWLEDGE_URL}/`],
        client_secret_env: "IDENTITY_CLIENT_SECRET_KNOWLEDGE",
        admission,
      },
      {
        // The Admin console's client id: identity's admin API (suspend, K4) accepts only its ID tokens. Public (PKCE);
        // its callback is never served, the spec reads the code from the redirect.
        client_id: "core-admin",
        primary_domain: "localhost",
        redirect_uris: [`http://localhost:${PORTS.adminCallback}/callback`],
        post_logout_redirect_uris: [`http://localhost:${PORTS.adminCallback}/`],
      },
    ],
  };
}

const dbUrl = (admin, user, password, database) => {
  const u = new URL(admin);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  return u.href;
};

async function resetDatabases(adminUrl, passwords) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const ident = async (template, ...names) => {
    const args = names.map((_, i) => `$${i + 2}::text`).join(", ");
    const { rows } = await admin.query(`SELECT format($1::text, ${args}) AS sql`, [template, ...names]);
    await admin.query(rows[0].sql);
  };
  try {
    for (const d of DATABASES) await ident("DROP DATABASE IF EXISTS %I WITH (FORCE)", d);
    for (const r of ROLES) await ident("DROP ROLE IF EXISTS %I", r);
    for (const [role, database] of [
      ["kie2e_core_api", "kie2e_core"],
      ["kie2e_identity", "kie2e_identity"],
    ]) {
      const { rows } = await admin.query(
        "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS sql",
        [role, passwords[role]],
      );
      await admin.query(rows[0].sql);
      await ident("CREATE DATABASE %I OWNER %I", database, role);
      await ident("REVOKE CONNECT ON DATABASE %I FROM PUBLIC", database);
    }
  } finally {
    await admin.end();
  }
}

const children = new Set();
// Every service's full output also goes to a file next to the Playwright results (CI uploads them), so a failure
// can be read without rerunning with KIE2E_VERBOSE. Synthetic people and throwaway keys only.
const LOG_DIR = process.env.KIE2E_LOG_DIR || path.join(ROOT, "apps/knowledge/test-results/identity-logs");
function start(name, command, args, { cwd = ROOT, env = process.env } = {}) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  mkdirSync(LOG_DIR, { recursive: true });
  const file = createWriteStream(path.join(LOG_DIR, `${name}.log`), { flags: "a" });
  const log = (d) => process.stdout.write(`[${name}] ${d}`);
  child.stdout.on("data", (d) => {
    file.write(d);
    if (process.env.KIE2E_VERBOSE) log(d);
  });
  child.stderr.on("data", (d) => {
    file.write(d);
    log(d);
  });
  child.once("close", () => file.end());
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (code || signal) console.error(`[${name}] exited (${signal ?? code})`);
  });
  children.add(child);
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

async function adminCall(token, method, route, body) {
  const res = await fetch(`http://localhost:${PORTS.coreApi}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
    body,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`core-api ${method} ${route}: ${res.status} ${JSON.stringify(out)}`);
  return out;
}

/**
 * Testora's REAL production server (its standalone build from KIE2E_TESTORA_DIR) as an OIDC client of this identity:
 * its own database, migrated with its own migrations, and its own Redis db for the shared session runtime.
 */
async function startTestora({ adminUrl, redisUrl, clientSecret, dir, server, link }) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TESTORA_DATABASE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TESTORA_DATABASE}`);
  await admin.end();
  const databaseUrl = (() => {
    const u = new URL(adminUrl);
    u.pathname = `/${TESTORA_DATABASE}`;
    return u.href;
  })();
  const appDir = path.join(dir, "apps/testora");
  const migrate = spawnSync(path.join(appDir, "node_modules/.bin/tsx"), ["src/db/migrate.ts"], {
    cwd: appDir,
    env: { ...process.env, TESTORA_DATABASE_URL: databaseUrl },
    stdio: "inherit",
  });
  if (migrate.status !== 0) throw new Error("Testora's migrations failed");
  const authSecret = secret();
  start("testora", process.execPath, [server], {
    cwd: path.dirname(server),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(PORTS.testora),
      HOSTNAME: "127.0.0.1",
      TESTORA_DATABASE_URL: databaseUrl,
      TESTORA_SECRET: secret(),
      TESTORA_OIDC_ISSUER: ISSUER,
      TESTORA_OIDC_CLIENT_SECRET: clientSecret,
      TESTORA_AUTH_SECRET: authSecret,
      AUTH_SECRET: authSecret,
      AUTH_URL: TESTORA_URL,
      NEXTAUTH_URL: TESTORA_URL,
      TESTORA_SESSION_REDIS_URL: `${redisUrl}/${REDIS_DB.testora}`,
      ...(link
        ? {
            TESTORA_LEGACY_LINK_ENABLED: "true",
            TESTORA_LINK_HUB_ORIGIN: HUB_URL,
            TESTORA_LINK_CLIENT_SECRET: link.secret,
          }
        : {}),
    },
  });
  await waitFor(`${TESTORA_URL}/api/auth/csrf`);
  console.log(`${green("✔")} Testora is up at ${TESTORA_URL} (its own database and Redis db ${REDIS_DB.testora})`);
  return { databaseUrl };
}

/**
 * Hub's REAL production server (`next start` of its build in KIE2E_HUB_DIR) for T5: its own platform database with
 * every Prisma migration applied and one synthetic platform user, the `testora` link client enabled with Testora's
 * loopback callback. Returns what the T5 specs need (the synthetic account's id and password are harness-made).
 */
async function startHub({ adminUrl, dir, linkSecret }) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${PLATFORM_DATABASE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${PLATFORM_DATABASE}`);
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = `/${PLATFORM_DATABASE}`;
  const databaseUrl = u.href;
  const dbDir = path.join(dir, "packages/db");
  const migrate = spawnSync(path.join(dbDir, "node_modules/.bin/prisma"), ["migrate", "deploy"], {
    cwd: dbDir,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "inherit",
  });
  if (migrate.status !== 0) throw new Error("the platform migrations failed");

  const legacyId = `ckkie2elegacy${randomBytes(6).toString("hex")}`;
  const legacyPassword = `Kie2e-${secret(18)}`;
  const bcrypt = createRequire(path.join(dir, "packages/auth/package.json"))("bcryptjs");
  const hash = await bcrypt.hash(legacyPassword, 4);
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  await db.query(
    `INSERT INTO "User" (id, email, name, password, "isActive", "updatedAt") VALUES ($1, $2, 'KIE2E legacy', $3, true, now())`,
    [legacyId, LEGACY_EMAIL, hash],
  );
  await db.end();

  const hubDir = path.join(dir, "apps/hub");
  start("hub", path.join(hubDir, "node_modules/.bin/next"), ["start", "-p", String(PORTS.hub), "-H", "127.0.0.1"], {
    cwd: hubDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      AUTH_SECRET: secret(),
      AUTH_URL: HUB_URL,
      AUTH_TRUST_HOST: "true",
      AUTH_COOKIE_DOMAIN: "localhost",
      HUB_LINK_CLIENTS: "testora",
      HUB_LINK_CLIENT_SECRET_TESTORA: linkSecret,
      HUB_LINK_CALLBACK_TESTORA: `${TESTORA_URL}/settings/account/link/callback`,
    },
  });
  await waitFor(`${HUB_URL}/sign-in`);
  console.log(`${green("✔")} Hub is up at ${HUB_URL} (its own platform database, the testora link client enabled)`);
  return { databaseUrl, legacyId, legacyPassword };
}

async function main() {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const own = sep < 0 ? argv : argv.slice(0, sep);
  const playwrightArgs = sep < 0 ? [] : argv.slice(sep + 1);
  const skipBuild = own.includes("--skip-build");
  const twoAppOnly = own.includes("--two-app-only");
  // The host-wide run lock FIRST (AUTH-P2-R14): until it is ours, nothing is deleted, built or started, so a second
  // invocation cannot touch a running one's logs, ports, build, results or container.
  const runId = `${process.pid}-${randomBytes(4).toString("hex")}`;
  let releaseRun;
  try {
    releaseRun = await acquireRunLock();
  } catch (err) {
    console.error(red(`\nknowledge-identity e2e refused to start: ${err.message}`));
    process.exit(1);
  }
  const container = `kie2e-identity-${runId}`;
  rmSync(LOG_DIR, { recursive: true, force: true });

  const image = process.env.KIE2E_IDENTITY_IMAGE || "";
  const testoraDir = process.env.KIE2E_TESTORA_DIR ? path.resolve(process.env.KIE2E_TESTORA_DIR) : "";
  const testoraServer = testoraDir && path.join(testoraDir, "apps/testora/.next/standalone/apps/testora/server.js");
  if ((twoAppOnly || process.env.KIE2E_REQUIRE_TESTORA === "1") && !testoraDir) {
    await releaseRun();
    console.error(
      red("\nknowledge-identity e2e refused to start: the two-app phase is required but KIE2E_TESTORA_DIR is not set"),
    );
    process.exit(1);
  }
  const hubDir = process.env.KIE2E_HUB_DIR ? path.resolve(process.env.KIE2E_HUB_DIR) : "";
  if (process.env.KIE2E_REQUIRE_HUB === "1" && !hubDir) {
    await releaseRun();
    console.error(red("\nknowledge-identity e2e refused to start: T5 is required but KIE2E_HUB_DIR is not set"));
    process.exit(1);
  }
  if (hubDir && (!testoraDir || !existsSync(path.join(hubDir, "apps/hub/.next/BUILD_ID")))) {
    await releaseRun();
    console.error(
      red("\nknowledge-identity e2e refused to start: KIE2E_HUB_DIR needs KIE2E_TESTORA_DIR and a Hub build"),
    );
    process.exit(1);
  }
  if (testoraDir && !existsSync(testoraServer)) {
    await releaseRun();
    console.error(red(`\nknowledge-identity e2e refused to start: no Testora build at ${testoraServer}`));
    process.exit(1);
  }

  // Servers the harness owns for this run (scripts/dev/kie2e-services.mjs), before anything is dropped or flushed.
  // `releases` run at the end in order: the run locks first, then the harness's own servers are stopped and removed.
  const releases = [];
  const release = async () => {
    for (const r of releases.splice(0)) await r().catch((e) => console.error(red(`release: ${e.message}`)));
  };
  let adminUrl;
  let redisUrl;
  try {
    await checkPortsFree(PORTS);
    if (process.env.KIE2E_ADMIN_URL) {
      adminUrl = process.env.KIE2E_ADMIN_URL;
      checkLoopback("KIE2E_ADMIN_URL", adminUrl);
    } else {
      const own = await startOwnPostgres();
      releases.push(own.stop);
      adminUrl = own.url;
    }
    if (process.env.KIE2E_REDIS_URL) {
      redisUrl = process.env.KIE2E_REDIS_URL.replace(/\/\d*$/, "");
      checkLoopback("KIE2E_REDIS_URL", redisUrl);
    } else {
      const own = await startOwnRedis();
      releases.push(own.stop);
      redisUrl = own.url;
    }
    releases.unshift(await claimPostgres(adminUrl));
    releases.unshift(await claimRedis(redisUrl, `kie2e-${runId}`));
    console.log(
      `${green("✔")} Postgres and Redis are the harness's own (${process.env.KIE2E_ADMIN_URL ? "claimed" : "started"} / ${process.env.KIE2E_REDIS_URL ? "claimed" : "started"} for this run)`,
    );
  } catch (err) {
    await release();
    await releaseRun();
    console.error(red(`\nknowledge-identity e2e refused to start: ${err.message}`));
    process.exit(1);
  }

  const work = mkdtempSync(path.join(tmpdir(), "kie2e-"));
  const clientsPath = path.join(work, "clients.json");
  const passwords = { kie2e_core_api: secret(), kie2e_identity: secret() };
  const clientSecret = secret();
  const testoraClientSecret = secret();
  const pgHost = new URL(adminUrl);

  const coreJwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  coreJwk.kid = `kie2e-core-${Date.now()}`;
  const oidcJwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  Object.assign(oidcJwk, { kid: `kie2e-es256-${Date.now()}`, alg: "ES256", use: "sig" });

  const identityDbUrl = dbUrl(adminUrl, "kie2e_identity", passwords.kie2e_identity, "kie2e_identity");
  const coreDbUrl = dbUrl(adminUrl, "kie2e_core_api", passwords.kie2e_core_api, "kie2e_core");
  const coreAdminToken = secret();

  const identityEnv = {
    // NODE_ENV=development: identity refuses a loopback issuer otherwise (config.ts); nothing else in local sign-in
    // depends on it here (the dev-log mailer is not used: codes go through real SMTP to the sink).
    NODE_ENV: "development",
    PORT: String(PORTS.identity),
    IDENTITY_ISSUER: ISSUER,
    IDENTITY_LOGIN_METHOD: "local",
    IDENTITY_SIGN_IN_METHODS: "email",
    IDENTITY_HOME_URL: `${KNOWLEDGE_URL}/`,
    IDENTITY_CLIENTS_FILE: image ? "/etc/identity/clients.json" : clientsPath,
    IDENTITY_CLIENT_SECRET_KNOWLEDGE: clientSecret,
    ...(testoraDir ? { IDENTITY_CLIENT_SECRET_TESTORA: testoraClientSecret } : {}),
    IDENTITY_REDIS_URL: `${redisUrl}/${REDIS_DB.identity}`,
    IDENTITY_DATABASE_URL: identityDbUrl,
    IDENTITY_OTP_SECRET: secret(36),
    IDENTITY_COOKIE_KEYS: secret(36),
    IDENTITY_OIDC_JWKS: JSON.stringify({ keys: [oidcJwk] }),
    IDENTITY_BOOTSTRAP_ADMIN_EMAIL: ADMIN_EMAIL,
    IDENTITY_AUDIT_READERS: "core-admin",
    IDENTITY_SMTP_HOST: "127.0.0.1",
    IDENTITY_SMTP_PORT: String(PORTS.smtp),
    IDENTITY_SMTP_SECURITY: "none",
    IDENTITY_SMTP_FROM: "ASafariM e2e <no-reply@e2e.test>",
  };

  const coreApiEnv = {
    NODE_ENV: "development",
    PORT: String(PORTS.coreApi),
    CORE_API_URL: `http://localhost:${PORTS.coreApi}`,
    CORE_API_DATABASE_URL: coreDbUrl,
    CORE_API_PROVISIONER_URL: adminUrl,
    CORE_API_APP_DB_HOST: pgHost.hostname,
    CORE_API_APP_DB_PORT: pgHost.port || "5432",
    CORE_API_ADMIN_TOKEN: coreAdminToken,
    CORE_API_TOKEN_SIGNING_JWK: JSON.stringify(coreJwk),
    CORE_API_IDENTITY_ISSUER: ISSUER,
    CORE_API_ADMIN_CLIENT_ID: "core-admin",
    CORE_API_APP_URL_TEMPLATE: KNOWLEDGE_URL,
    OS_APP_KNOWLEDGE_UPSTREAM: `localhost:${PORTS.knowledge}`,
  };

  let identity;
  const startIdentity = async (admission) => {
    writeFileSync(
      clientsPath,
      `${JSON.stringify(clientsFile(admission, { testora: Boolean(testoraDir) }), null, 2)}\n`,
    );
    // The image runs as its own `node` user: it must be able to read the mounted file (no secret in it: the client
    // secret is named by client_secret_env and passed as an environment variable).
    if (image) {
      chmodSync(work, 0o755);
      chmodSync(clientsPath, 0o644);
    }
    if (image) {
      const envArgs = Object.keys(identityEnv).flatMap((k) => ["-e", k]);
      identity = start(
        "identity",
        "docker",
        [
          "run",
          "--rm",
          "--name",
          container,
          "--network",
          "host",
          "--read-only",
          "--tmpfs",
          "/tmp:size=8m",
          ...envArgs,
          "-v",
          `${clientsPath}:/etc/identity/clients.json:ro`,
          image,
        ],
        { env: { ...process.env, ...identityEnv } },
      );
    } else {
      identity = start("identity", process.execPath, [path.join(ROOT, "core/identity/src/server.ts")], {
        env: { ...process.env, ...identityEnv },
      });
    }
    await waitFor(`${ISSUER}/readyz`);
    console.log(
      `${green("✔")} identity is up (${image ? `image ${image}` : "source"}), Knowledge on ${admission} admission`,
    );
  };
  const stopIdentity = async () => {
    if (image) spawnSync("docker", ["stop", container], { stdio: "ignore" });
    await stop(identity);
  };

  let exitCode = 1;
  let mail;
  try {
    console.log(bold("Resetting the harness's databases and Redis dbs…"));
    await resetDatabases(adminUrl, passwords);
    for (const db of Object.values(REDIS_DB)) await flushRedisDb(redisUrl, db);

    mail = await startMailSink({ smtpPort: PORTS.smtp, httpPort: PORTS.mail });
    await startIdentity("public");

    start("core-api", process.execPath, [path.join(ROOT, "core/core-api/src/server.ts")], {
      env: { ...process.env, ...coreApiEnv },
    });
    await waitFor(`http://localhost:${PORTS.coreApi}/readyz`);
    console.log(`${green("✔")} core-api is up`);

    const manifest = readFileSync(path.join(KNOWLEDGE_DIR, "platform.app.json"), "utf8");
    const installed = await adminCall(coreAdminToken, "POST", "/admin/v1/apps/knowledge/install", manifest);
    await adminCall(coreAdminToken, "POST", "/admin/v1/apps/knowledge/activate");
    const knowledgeDbUrl = installed.database.url;
    console.log(`${green("✔")} Knowledge installed in core-api (database ${installed.database.name}) and activated`);

    const next = path.join(KNOWLEDGE_DIR, "node_modules/next/dist/bin/next");
    if (!skipBuild) {
      console.log(bold("Building Knowledge…"));
      const b = spawnSync(process.execPath, [next, "build"], { cwd: KNOWLEDGE_DIR, stdio: "inherit" });
      if (b.status !== 0) throw new Error("next build failed");
    }
    const knowledgeEnv = {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_URL: knowledgeDbUrl,
      ASAFARIM_APP_ID: "knowledge",
      ASAFARIM_REGISTRY_CREDENTIAL: installed.credential,
      CORE_API_URL: `http://localhost:${PORTS.coreApi}`,
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_SECRET: clientSecret,
      AUTH_SECRET: secret(),
      AUTH_SESSION_REDIS_URL: `${redisUrl}/${REDIS_DB.knowledge}`,
      KNOWLEDGE_PUBLIC_ORIGIN: KNOWLEDGE_URL,
      ENGAGEMENT_SALT: secret(),
      // Knowledge's permission cache: 1 s instead of 60 s, as `pnpm dev` runs it, so a grant or revocation made by a
      // spec reaches Knowledge within a second (production: within 60 s).
      ASAFARIM_ACCESS_TTL_MS: "1000",
    };
    start("knowledge", process.execPath, [next, "start", "--port", String(PORTS.knowledge)], {
      cwd: KNOWLEDGE_DIR,
      env: knowledgeEnv,
    });
    await waitFor(`${KNOWLEDGE_URL}/health/ready`);
    console.log(`${green("✔")} Knowledge is up at ${KNOWLEDGE_URL}`);

    const specEnv = {
      ...process.env,
      KIE2E_BASE_URL: KNOWLEDGE_URL,
      KIE2E_ISSUER: ISSUER,
      KIE2E_MAIL_URL: `http://127.0.0.1:${PORTS.mail}`,
      KIE2E_ADMIN_EMAIL: ADMIN_EMAIL,
      KIE2E_ADMIN_CALLBACK: `http://localhost:${PORTS.adminCallback}/callback`,
      KIE2E_CORE_API_URL: `http://localhost:${PORTS.coreApi}`,
      KIE2E_CORE_ADMIN_TOKEN: coreAdminToken,
      KIE2E_CORE_DATABASE_URL: coreDbUrl,
      KIE2E_IDENTITY_DATABASE_URL: identityDbUrl,
      KIE2E_KNOWLEDGE_DATABASE_URL: knowledgeDbUrl,
      KIE2E_REDIS_URL: redisUrl,
      ...(testoraDir ? { KIE2E_TESTORA_URL: TESTORA_URL, KIE2E_TESTORA_DIR: testoraDir } : {}),
    };
    // Async: the mail sink runs in THIS process, so the event loop must stay free while the specs run.
    const playwright = (phase, grep) =>
      new Promise((resolve) => {
        const child = spawn(
          "pnpm",
          [
            "--filter",
            "@asafarim/knowledge",
            "exec",
            "playwright",
            "test",
            "-c",
            "playwright.identity.config.ts",
            "--output",
            `test-results/identity-${phase}`,
            ...grep,
            ...playwrightArgs,
          ],
          {
            cwd: ROOT,
            stdio: "inherit",
            env: { ...specEnv, PLAYWRIGHT_HTML_OUTPUT_DIR: `playwright-report/identity-${phase}` },
          },
        );
        child.once("exit", (code) => resolve(code ?? 1));
      });

    exitCode = 0;
    if (!twoAppOnly) {
      console.log(bold("\nPhase 1: Knowledge on public admission"));
      const first = await playwright("public", ["--grep-invert", "@restricted|@two-app|@hub-link"]);

      console.log(bold("\nPhase 2: the same identity, Knowledge on restricted admission"));
      await stopIdentity();
      await startIdentity("restricted");
      const second = await playwright("restricted", ["--grep", "@restricted"]);
      exitCode = first || second;
    }

    if (testoraDir) {
      console.log(bold("\nPhase 3: Knowledge and Testora on one identity (both clients public), the two-app specs"));
      await stopIdentity();
      await startIdentity("public");
      const linkSecret = hubDir ? secret() : "";
      const hub = hubDir ? await startHub({ adminUrl, dir: hubDir, linkSecret }) : null;
      const testora = await startTestora({
        adminUrl,
        redisUrl,
        clientSecret: testoraClientSecret,
        dir: testoraDir,
        server: testoraServer,
        link: hub ? { secret: linkSecret } : null,
      });
      // T4 (P3b) runs Testora's owner CLI (access:bootstrap) against this run's own Testora database.
      specEnv.KIE2E_TESTORA_DATABASE_URL = testora.databaseUrl;
      const third = await playwright("two-app", ["--grep", "@two-app"]);
      exitCode = exitCode || third;
      if (hub) {
        console.log(bold("\nPhase 3b: Testora's legacy-account link through Hub (T5)"));
        Object.assign(specEnv, {
          KIE2E_HUB_URL: HUB_URL,
          KIE2E_LEGACY_EMAIL: LEGACY_EMAIL,
          KIE2E_LEGACY_PASSWORD: hub.legacyPassword,
          KIE2E_LEGACY_ID: hub.legacyId,
        });
        const fourth = await playwright("hub-link", ["--grep", "@hub-link"]);
        exitCode = exitCode || fourth;
      }
    }
    console.log(
      exitCode === 0 ? green(bold("\nknowledge-identity e2e: OK")) : red(bold("\nknowledge-identity e2e: FAILED")),
    );
  } catch (err) {
    console.error(red(`\nknowledge-identity e2e setup FAILED: ${err.stack ?? err.message}`));
  } finally {
    if (image) spawnSync("docker", ["stop", container], { stdio: "ignore" });
    for (const c of [...children]) await stop(c);
    await mail?.close();
    rmSync(work, { recursive: true, force: true });
    await release();
    await releaseRun();
  }
  process.exit(exitCode);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
