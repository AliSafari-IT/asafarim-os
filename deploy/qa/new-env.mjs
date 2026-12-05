#!/usr/bin/env node
// The QA stack's secrets (deploy/compose.qa.yml), generated at random, written straight into the env files the
// compose file reads. QA secrets never go in git, encrypted or not: they protect synthetic data only, so
// deploy/qa-deploy.sh makes them on the VPS on the first deploy and keeps them there (mode 600).
//
//   node deploy/qa/new-env.mjs <directory>
//
// It writes .env.qa.postgres, .env.qa.core-api, .env.qa.identity, .env.qa.knowledge and .env.qa.mailpit into
// <directory>, prints file NAMES only, and refuses to write anything if any of them exists: the database passwords
// take effect on qa-os-postgres's first start only, so a second, different set would not match it.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FILES = [
  ".env.qa.postgres",
  ".env.qa.core-api",
  ".env.qa.identity",
  ".env.qa.knowledge",
  ".env.qa.mailpit",
];

/** The bootstrap admin of QA's identity: a synthetic address on the QA domain, never a person's. */
export const QA_ADMIN_EMAIL = "qa-admin@qa.asafarim.site";

/** URL-safe random text: no character that needs escaping in a URL, a dotenv file or a shell. */
const secret = (bytes = 32) => randomBytes(bytes).toString("base64url");
const today = () => new Date().toISOString().slice(0, 10);

/** Every QA env file's text, keyed by file name; the shared values match across files. */
export function newEnv() {
  const superuser = secret();
  const coreDb = secret();
  const identityDb = secret();
  const clientSecret = secret();

  const coreJwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  coreJwk.kid = `qa-core-api-${today()}-${secret(4)}`;
  const oidcJwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  Object.assign(oidcJwk, { kid: `qa-es256-${today()}-${secret(3)}`, alg: "ES256", use: "sig" });

  return {
    ".env.qa.postgres": [
      `POSTGRES_PASSWORD=${superuser}`,
      `CORE_API_DB_PASSWORD=${coreDb}`,
      `IDENTITY_DB_PASSWORD=${identityDb}`,
      "",
    ].join("\n"),
    ".env.qa.core-api": [
      `CORE_API_DATABASE_URL=postgres://core_api:${coreDb}@qa-os-postgres:5432/core`,
      `CORE_API_PROVISIONER_URL=postgres://postgres:${superuser}@qa-os-postgres:5432/postgres`,
      `CORE_API_ADMIN_TOKEN=${secret(36)}`,
      `CORE_API_TOKEN_SIGNING_JWK=${JSON.stringify(coreJwk)}`,
      "",
    ].join("\n"),
    ".env.qa.identity": [
      `IDENTITY_DATABASE_URL=postgres://identity:${identityDb}@qa-os-postgres:5432/identity`,
      `IDENTITY_OTP_SECRET=${secret(36)}`,
      `IDENTITY_COOKIE_KEYS=${secret(36)}`,
      `IDENTITY_OIDC_JWKS='${JSON.stringify({ keys: [oidcJwk] })}'`,
      `IDENTITY_BOOTSTRAP_ADMIN_EMAIL=${QA_ADMIN_EMAIL}`,
      `IDENTITY_CLIENT_SECRET_KNOWLEDGE=${clientSecret}`,
      "",
    ].join("\n"),
    // DATABASE_URL and ASAFARIM_REGISTRY_CREDENTIAL are appended by deploy/qa-deploy.sh after QA core-api installs
    // knowledge.
    ".env.qa.knowledge": [
      `AUTH_SECRET=${secret(33)}`,
      `OIDC_CLIENT_SECRET=${clientSecret}`,
      // Likes and comments on lessons on, so Testora can exercise them on QA.
      `ENGAGEMENT_SALT=${secret(24)}`,
      // Knowledge's own sign-in on qa.asafarim.dev (@asafarim/app-auth, #481): hashes codes and rate-limit keys.
      `KNOWLEDGE_APP_AUTH_SECRET=${secret(33)}`,
      "",
    ].join("\n"),
    // Basic auth for mail.qa.asafarim.site (the UI and the API Testora reads sign-in codes from): user "testora".
    ".env.qa.mailpit": [`MP_UI_AUTH=testora:${secret(24)}`, ""].join("\n"),
  };
}

/** Write every file into `dir`; returns an error message (nothing written) or undefined. */
export function writeEnv(dir) {
  const present = FILES.filter((name) => existsSync(path.join(dir, name)));
  if (present.length) return `${present.join(", ")} already exist(s) in ${dir}: not writing any QA env file.`;
  const env = newEnv();
  // "wx" creates each file or fails if it appeared meanwhile.
  for (const name of FILES) writeFileSync(path.join(dir, name), env[name], { mode: 0o600, flag: "wx" });
  return undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node deploy/qa/new-env.mjs <directory>");
    process.exit(2);
  }
  const error = writeEnv(path.resolve(dir));
  if (error) {
    console.error(error);
    process.exit(1);
  }
  console.log(`Wrote ${FILES.join(", ")} (mode 600) in ${path.resolve(dir)}.`);
}
