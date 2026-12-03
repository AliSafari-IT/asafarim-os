// The dev key helpers (OS-D1; P4.1 PR 4 added the bus keys).
//   node --test scripts/dev/keys.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DEV,
  addMissingLines,
  appEnvAdditions,
  coreApiUpstreamLines,
  devClients,
  natsPassword,
  upsertLines,
} from "./keys.mjs";

function withFile(text, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "keys-"));
  const file = path.join(dir, "x.env");
  writeFileSync(file, text);
  try {
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("upsertLines replaces a key the file has and appends the ones it lacks", () => {
  withFile("A=1\nB=2\n", (f) => {
    upsertLines(f, ["B=3", "C=4"]);
    assert.equal(readFileSync(f, "utf8"), "A=1\nB=3\nC=4\n");
  });
});

test("upsertLines copes with a file that has no trailing newline and keeps other keys that share a prefix", () => {
  withFile("CORE_API_NATS_URL=x\nCORE_API_NATS=y", (f) => {
    upsertLines(f, ["CORE_API_NATS_URL=z"]);
    assert.equal(readFileSync(f, "utf8"), "CORE_API_NATS_URL=z\nCORE_API_NATS=y\n");
  });
});

test("addMissingLines keeps what is there", () => {
  withFile("A=1\n", (f) => {
    assert.equal(addMissingLines(f, ["A=2", "B=3"]), true);
    assert.equal(readFileSync(f, "utf8"), "A=1\nB=3\n");
    assert.equal(addMissingLines(f, ["A=9"]), false);
  });
});

test("core-api reaches each dev app's health at localhost, under the gateway's upstream variable (P6.1)", () => {
  const lines = coreApiUpstreamLines();
  assert.equal(lines.length, Object.keys(DEV.apps).length);
  assert.ok(lines.includes(`OS_APP_NOTES_UPSTREAM=localhost:${DEV.apps.notes}`));
});

test("the dev bus password is a letter then hex: NATS reads it as a string, never a number or a date", () => {
  // nats.conf takes it unquoted ($NATS_CORE_PASSWORD), and NATS parses the substituted value as config: a
  // base64url value starting with a digit or "-" made the bus exit at start in about one CI run in six.
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const pw = natsPassword();
    assert.match(pw, /^p[0-9a-f]{48}$/);
    seen.add(pw);
  }
  assert.equal(seen.size, 500, "every one is new");
});

test("Knowledge's dev sign-in origins (P2c): direct is canonical, the gateway is extra, and identity registers both", () => {
  const env = Object.fromEntries(
    appEnvAdditions().map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  assert.equal(env.KNOWLEDGE_PUBLIC_ORIGIN, "http://localhost:4140");
  assert.equal(env.KNOWLEDGE_DEV_SIGNIN_ORIGINS, "http://knowledge.localhost:8080");
  const knowledge = devClients().find((c) => c.client_id === "knowledge");
  for (const origin of [env.KNOWLEDGE_PUBLIC_ORIGIN, ...env.KNOWLEDGE_DEV_SIGNIN_ORIGINS.split(",")]) {
    assert.ok(knowledge.redirect_uris.includes(`${origin}/api/auth/callback/asafarim`), origin);
    assert.ok(knowledge.post_logout_redirect_uris.includes(`${origin}/`), origin);
  }
});
