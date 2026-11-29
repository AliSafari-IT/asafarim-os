#!/usr/bin/env node
// Write core/analytics/.env.production with everything analytics.asafarim.site (os-analytics, self-hosted Umami) needs,
// generated at random (core/analytics/.env.production.example lists it), and give the Admin console the read-only
// account's password. Run it once, on a machine with this repository, after `pnpm env:decrypt:production` (so
// core/admin/.env.production exists), then `pnpm env:encrypt:production` and commit only the .age files.
//
//   node deploy/analytics/new-env.mjs --admin-email you@example.com
//
// --admin-email is the Umami super admin's sign-in name. The super admin's password is generated: read it from
// core/analytics/.env.production (ANALYTICS_ADMIN_PASSWORD) and keep it in your password manager.
//
// It prints file NAMES, never a value. It refuses to overwrite core/analytics/.env.production, and refuses to run when
// the Admin console's env already names UMAMI_READER_PASSWORD: two different passwords would never match. It changes
// nothing unless it can write both.
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, ftruncateSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The name the Admin console reads the read-only account's password from. */
export const ADMIN_READER_NAME = "UMAMI_READER_PASSWORD";

/** URL-safe random text: no character that needs escaping in a URL, a dotenv file or a shell. */
const secret = (bytes = 32) => randomBytes(bytes).toString("base64url");

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The analytics env file and the Admin console's line, sharing the read-only password. */
export function newEnv(adminEmail) {
  if (!EMAIL.test(adminEmail ?? "")) throw new Error("--admin-email must be an email address.");
  const dbPassword = secret(24);
  const readerPassword = secret(24);
  return {
    analytics: [
      `APP_SECRET=${secret(33)}`,
      `TWO_FACTOR_ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`,
      `POSTGRES_PASSWORD=${dbPassword}`,
      `DATABASE_URL=postgresql://umami:${dbPassword}@os-analytics-db:5432/umami`,
      `ANALYTICS_ADMIN_USERNAME=${adminEmail.toLowerCase()}`,
      `ANALYTICS_ADMIN_PASSWORD=${secret(18)}`,
      `ANALYTICS_READER_PASSWORD=${readerPassword}`,
      "",
    ].join("\n"),
    admin: `${ADMIN_READER_NAME}=${readerPassword}\n`,
  };
}

/** Write both files; returns an error message (nothing written) or undefined. */
export function writeEnv({
  adminEmail,
  analyticsFile = path.join(root, "core/analytics/.env.production"),
  adminFile = path.join(root, "core/admin/.env.production"),
  fs = { writeSync }, // for the tests: a failing append
} = {}) {
  const rel = (p) => path.relative(root, p);
  if (!EMAIL.test(adminEmail ?? "")) return "--admin-email must be an email address (the Umami super admin's sign-in).";
  let fd;
  try {
    fd = openSync(adminFile, "r+");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    return `${rel(adminFile)} does not exist: run pnpm env:decrypt:production first (the Admin console needs the read-only password).`;
  }
  try {
    const adminText = readFileSync(fd, "utf8");
    if (new RegExp(`^${ADMIN_READER_NAME}=`, "m").test(adminText))
      return `${rel(adminFile)} already has ${ADMIN_READER_NAME}: not replacing it. Remove it first only if no deploy has used it.`;
    const env = newEnv(adminEmail);
    try {
      writeFileSync(analyticsFile, env.analytics, { mode: 0o600, flag: "wx" });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      return `${rel(analyticsFile)} already exists: not overwriting it. Delete it first only if no deploy has used it.`;
    }
    const separator = adminText === "" || adminText.endsWith("\n") ? "" : "\n";
    const length = fstatSync(fd).size;
    try {
      fs.writeSync(
        fd,
        `${separator}# The Analytics page's read-only Umami account (core/analytics/README.md).\n${env.admin}`,
        length,
      );
    } catch (err) {
      // Leave both files as they were, so a second run can start over.
      ftruncateSync(fd, length);
      rmSync(analyticsFile, { force: true });
      throw err;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--admin-email");
  const adminEmail = at > 0 ? process.argv[at + 1] : undefined;
  const error = writeEnv({ adminEmail });
  if (error) {
    console.error(error);
    process.exit(1);
  }
  console.log(
    `Wrote core/analytics/.env.production (mode 600) and added ${ADMIN_READER_NAME} to core/admin/.env.production. Your Umami password is ANALYTICS_ADMIN_PASSWORD in core/analytics/.env.production. Next: pnpm env:encrypt:production, then commit core/analytics/.env.production.age and core/admin/.env.production.age.`,
  );
}
