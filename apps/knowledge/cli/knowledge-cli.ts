/**
 * Knowledge's operator CLI (#481). Runs where Knowledge runs (the image ships it as apps/knowledge/cli/knowledge-cli.mjs),
 * against Knowledge's own database (DATABASE_URL):
 *
 *   node apps/knowledge/cli/knowledge-cli.mjs grant  --email <address> --role <knowledge.author|knowledge.editor|…>
 *   node apps/knowledge/cli/knowledge-cli.mjs revoke --email <address> --role <role>
 *   node apps/knowledge/cli/knowledge-cli.mjs grants
 *   node apps/knowledge/cli/knowledge-cli.mjs export-articles --out <dir>
 *   node apps/knowledge/cli/knowledge-cli.mjs seed-articles --bundle <dir> --email <address>
 *
 * grant/revoke/grants: Knowledge's own roles for its own (app-auth) accounts; the person registers first.
 * export-articles (read-only): every article (slug, language, level, topic, tags, state, original publish time, the
 *   published and the current draft text) into <dir>/manifest.json. Refuses when articles use media (not carried).
 * seed-articles (K1): for the app-auth account with that address, per article by slug: inserts it when missing (a fresh
 *   database), or claims it when it exists and its owner isn't an app-auth account; leaves it when an app-auth account
 *   already owns it. Through Knowledge's own content functions, so revisions, search and tags stay consistent.
 *   Idempotent; prints counts only.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { createGrants } from "@asafarim/app-auth/grants";
import manifest from "../platform.app";
import { type Bundle, BundleError, exportArticles, seedArticles, summarize } from "../lib/article-bundle";

const ROLES = manifest.roles.map((r: { key: string; grants: readonly string[] }) => ({ key: r.key, grants: r.grants }));

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function need(name: string): string {
  const v = arg(name);
  if (!v) fail(`--${name} is required`);
  return v;
}

function fail(message: string): never {
  console.error(`knowledge-cli: ${message}`);
  process.exit(2);
}

function pool(): pg.Pool {
  const url = process.env.DATABASE_URL;
  if (!url) fail("DATABASE_URL is not set");
  return new pg.Pool({ connectionString: url, max: 2 });
}

async function grants(command: string) {
  const p = pool();
  try {
    const g = createGrants({ db: p, roles: ROLES.map((r) => r.key) });
    if (command === "grants") {
      for (const row of await g.list()) console.log(`${row.email}\t${row.role}\t${row.grantedBy}\t${row.createdAt}`);
      return;
    }
    const role = need("role");
    const r =
      command === "grant"
        ? await g.grant({ email: need("email"), role, by: "knowledge-cli" })
        : await g.revoke({ email: need("email"), role, by: "knowledge-cli" });
    if (!r.ok) {
      const why = {
        no_account: "no Knowledge account has that address yet: register first",
        unknown_role: `unknown role; one of: ${ROLES.map((x) => x.key).join(", ")}`,
        invalid_email: "that isn't an e-mail address",
      }[r.error];
      fail(why);
    }
    console.log(r.changed ? `${command === "grant" ? "granted" : "revoked"} ${role}` : "no change");
  } finally {
    await p.end();
  }
}

async function exportCommand() {
  const out = need("out");
  const p = pool();
  try {
    const bundle = await exportArticles(p);
    mkdirSync(out, { recursive: true, mode: 0o700 });
    writeFileSync(join(out, "manifest.json"), JSON.stringify(bundle, null, 2), { mode: 0o600 });
    console.log(JSON.stringify(summarize(bundle)));
  } finally {
    await p.end();
  }
}

async function seedCommand() {
  const bundle = JSON.parse(readFileSync(join(need("bundle"), "manifest.json"), "utf8")) as Bundle;
  const email = need("email");
  const p = pool();
  try {
    console.log(JSON.stringify(await seedArticles(p, bundle, email, ROLES)));
  } finally {
    await p.end();
  }
}

const command = process.argv[2];
const run: Record<string, () => Promise<void>> = {
  grant: () => grants("grant"),
  revoke: () => grants("revoke"),
  grants: () => grants("grants"),
  "export-articles": exportCommand,
  "seed-articles": seedCommand,
};
const fn = command ? run[command] : undefined;
if (!fn) fail(`usage: knowledge-cli <${Object.keys(run).join("|")}> [options]`);
fn().catch((err: unknown) => {
  console.error(`knowledge-cli: ${err instanceof BundleError || err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
