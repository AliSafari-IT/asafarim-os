#!/usr/bin/env node
/**
 * Inventory and (separately selected) reset of ONE app's sessions in the auth-runtime Redis store (#448, AUTH-P1-R06).
 * Dependency-free: a minimal RESP2 client over node:net, so it runs with a plain `node` image on the session Redis's
 * network. It prints counts only, never key names, record contents, tokens or identity values.
 *
 *   node session-store.mjs inventory --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge
 *   node session-store.mjs reset     --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge
 *        (dry run: what WOULD be deleted)
 *   node session-store.mjs reset     --redis … --prefix central-auth:knowledge --execute --confirm central-auth:knowledge \
 *        --deploy-lock /deploy.lock --writers-stopped central-auth:knowledge
 *
 * Key layout written by @asafarim/auth-runtime/stores/redis under a prefix P:
 *   P:s:<digest>  session hash (rec, sidh, subh, piat | legacy iat, seen, exp)
 *   P:l:<digest>  refresh lock          P:f:<digest>  sign-in flow (single use, 10 min)
 *   P:j:<digest>  logout replay guard   P:m:s:… / P:m:u:…  logout markers (sid / subject)
 * A reset deletes ONLY P:s:, P:l: and P:f: (pending flows too, so an in-flight sign-in cannot create a session after the
 * reset); it keeps P:j: and P:m:, every other prefix and every other Redis DB.
 *
 * SCAN is not a snapshot: under writes, counts are approximate and keys can be returned twice (they are de-duplicated).
 * Two passes that return the same key NAMES (`stableKeySet`) are a sanity check only: values can change, and keys can
 * appear afterwards, while the names stay equal. It is NOT proof that writers stopped.
 *
 * Writer exclusion is therefore a separate, required precondition of `reset --execute` (AUTH-P1-R07):
 *  - `--deploy-lock <path>`: the deploy lock (`/var/repos/asafarim-os/.vps-deploy.lock`) must be HELD, by the operator's
 *    critical-section shell, for the whole run; the tool checks it with `flock -n` and refuses when it is free;
 *  - `--writers-stopped <prefix>`: the operator's attestation that every writer of that prefix (the app's container)
 *    is stopped. The tool cannot see containers: this is the operator's recorded check, not automatic proof.
 * After deleting, the tool re-inventories; any session, lock or flow key left is reported as a FAILED reset.
 *
 * Deletion is batched (UNLINK) and stops at the first error. If the connection fails while a batch is in flight, that
 * batch's outcome is UNKNOWN (Redis may have applied it): the report gives `acknowledgedDeleted` and the unknown batch
 * size, never a guessed total; re-inventory (with writers still excluded) before retrying. Retrying is idempotent.
 * Exit codes: 0 ok, 2 usage, 3 refused (preconditions, limits), 4 reset incomplete or outcome unknown, 1 error.
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

/** The production apps' prefixes: `central-auth:<client id>` (app-sdk central-auth, deploy/compose.prod.yml). */
export const PRODUCTION_PREFIXES = Object.freeze([
  "central-auth:docs",
  "central-auth:flow",
  "central-auth:knowledge",
  "central-auth:core-admin",
]);

const KINDS = ["s", "l", "f", "j", "m"];
const RESETTABLE = new Set(["s", "l", "f"]);

export class UsageError extends Error {}
export class RefusedError extends Error {}
/** The reset did not complete, or its outcome is unknown: re-inventory under writer exclusion before anything else. */
export class IncompleteResetError extends Error {}

export const MAX_DELETE_LIMIT = 1_000_000;

// ---- minimal RESP2 client ----------------------------------------------------------------------------------------------

function encode(args) {
  let out = `*${args.length}\r\n`;
  for (const a of args) {
    const b = Buffer.from(String(a));
    out += `$${b.length}\r\n${b.toString("binary")}\r\n`;
  }
  return Buffer.from(out, "binary");
}

/** Parses one RESP2 value from `buf` at `i`; returns [value, nextIndex] or null when incomplete. */
function parse(buf, i) {
  if (i >= buf.length) return null;
  const end = buf.indexOf("\r\n", i);
  if (end < 0) return null;
  const type = String.fromCharCode(buf[i]);
  const line = buf.toString("utf8", i + 1, end);
  const next = end + 2;
  switch (type) {
    case "+":
      return [line, next];
    case "-":
      return [Object.assign(new Error(line), { redisReply: true }), next];
    case ":":
      return [Number(line), next];
    case "$": {
      const len = Number(line);
      if (len < 0) return [null, next];
      if (buf.length < next + len + 2) return null;
      return [buf.toString("utf8", next, next + len), next + len + 2];
    }
    case "*": {
      const n = Number(line);
      if (n < 0) return [null, next];
      const items = [];
      let j = next;
      for (let k = 0; k < n; k++) {
        const r = parse(buf, j);
        if (!r) return null;
        items.push(r[0]);
        j = r[1];
      }
      return [items, j];
    }
    default:
      throw new Error("unexpected reply from Redis");
  }
}

export async function connect(url, { timeoutMs = 5000 } = {}) {
  const u = parseTarget(url);
  const socket = net.createConnection({ host: u.host, port: u.port });
  socket.setTimeout(timeoutMs);
  let buf = Buffer.alloc(0);
  const waiting = [];
  let failure = null;
  const fail = (err) => {
    failure = failure ?? Object.assign(err, { transport: true });
    while (waiting.length) waiting.shift().reject(failure);
  };
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const r = parse(buf, 0);
      if (!r) break;
      buf = buf.subarray(r[1]);
      const w = waiting.shift();
      if (!w) continue;
      if (r[0] instanceof Error) w.reject(r[0]);
      else w.resolve(r[0]);
    }
  });
  socket.on("timeout", () => {
    fail(new Error("Redis timeout"));
    socket.destroy();
  });
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("Redis connection closed")));
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const call = (...args) =>
    new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      waiting.push({ resolve, reject });
      socket.write(encode(args));
    });
  if (u.password !== undefined) await call(...(u.username ? ["AUTH", u.username, u.password] : ["AUTH", u.password]));
  await call("SELECT", u.db);
  return { call, close: () => socket.end(), db: u.db };
}

// ---- validation --------------------------------------------------------------------------------------------------------

/** `redis://[user[:password]@]host:port/<db>` with an explicit, numeric DB. No default target. */
export function parseTarget(url) {
  if (typeof url !== "string" || !url) throw new UsageError("--redis is required (redis://host:port/<db>)");
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError("--redis is not a URL");
  }
  if (u.protocol !== "redis:") throw new UsageError("--redis must be redis:// (no TLS in this stack)");
  const db = u.pathname.replace(/^\//, "");
  if (!/^\d{1,2}$/.test(db)) throw new UsageError("--redis must name the DB explicitly, e.g. redis://host:6379/0");
  if (!u.hostname || !u.port) throw new UsageError("--redis must include host and port");
  return {
    host: u.hostname,
    port: Number(u.port),
    db: Number(db),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
  };
}

/** A positive safe integer within [1, max]; anything else (empty, fractional, negative, NaN, Infinity) is refused. */
export function validateCount(name, value, max) {
  const n = typeof value === "string" ? (/^\d+$/.test(value) ? Number(value) : NaN) : value;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new UsageError(`${name} must be an integer from 1 to ${max}`);
  return n;
}

/**
 * The deploy lock must be HELD by someone else (the operator's critical-section shell) while the reset runs. `flock -n`
 * on a held lock fails with status 1; on a free lock it succeeds (and releases at once), which means NOT held: refuse.
 */
export function assertLockHeld(lockPath, flockBin = "flock") {
  if (typeof lockPath !== "string" || !lockPath) throw new UsageError("--deploy-lock is required for --execute");
  if (!existsSync(lockPath) || !statSync(lockPath).isFile())
    throw new RefusedError("--deploy-lock is not an existing file; nothing deleted");
  const r = spawnSync(flockBin, ["-n", lockPath, "true"], { stdio: "ignore" });
  if (r.error) throw new RefusedError(`cannot run ${flockBin} to check the deploy lock; nothing deleted`);
  if (r.status === 0)
    throw new RefusedError("the deploy lock is not held; hold it for the whole critical section; nothing deleted");
  if (r.status !== 1) throw new RefusedError("could not determine whether the deploy lock is held; nothing deleted");
}

export function validatePrefix(prefix, allowlist) {
  if (typeof prefix !== "string" || !prefix) throw new UsageError("--prefix is required");
  if (/[*?[\]\\\s]/.test(prefix))
    throw new UsageError("--prefix must not contain wildcard, escape or space characters");
  if (!allowlist.includes(prefix)) throw new UsageError(`--prefix must be one of: ${allowlist.join(", ")}`);
  return prefix;
}

// ---- inventory ---------------------------------------------------------------------------------------------------------

/** One full SCAN pass over P:*, de-duplicated. Returns the set of keys (kept in memory, never printed). */
async function scanAll(client, prefix, count) {
  const keys = new Set();
  let cursor = "0";
  do {
    const [next, batch] = await client.call("SCAN", cursor, "MATCH", `${prefix}:*`, "COUNT", count);
    for (const k of batch) keys.add(k);
    cursor = next;
  } while (cursor !== "0");
  return keys;
}

const kindOf = (prefix, key) => {
  const rest = key.slice(prefix.length + 1);
  const k = rest.split(":")[0];
  return KINDS.includes(k) && key.startsWith(`${prefix}:`) ? k : "other";
};

const numeric = (v) => typeof v === "string" && /^\d+$/.test(v);

/** Classifies session hashes. A field being present is not proof of a valid provider time. */
async function classifySessions(client, sessionKeys) {
  const c = {
    current_piat: 0,
    legacy_iat_only: 0,
    piat_invalid: 0,
    no_time: 0,
    malformed: 0,
    vanished: 0,
  };
  for (const key of sessionKeys) {
    const type = await client.call("TYPE", key);
    if (type === "none") {
      c.vanished++; // expired or deleted between SCAN and now
      continue;
    }
    if (type !== "hash") {
      c.malformed++;
      continue;
    }
    const [rec, subh, exp, piat, iat] = await client.call("HMGET", key, "rec", "subh", "exp", "piat", "iat");
    if (rec === null && subh === null && exp === null) {
      c.vanished++;
      continue;
    }
    if (!rec || !subh || !numeric(exp)) c.malformed++;
    else if (piat !== null && numeric(piat)) c.current_piat++;
    else if (piat !== null) c.piat_invalid++;
    else if (numeric(iat)) c.legacy_iat_only++;
    else c.no_time++;
  }
  return c;
}

function countKinds(prefix, keys) {
  const counts = { s: 0, l: 0, f: 0, j: 0, m_sid: 0, m_sub: 0, other: 0 };
  for (const key of keys) {
    const k = kindOf(prefix, key);
    if (k === "m") {
      if (key.startsWith(`${prefix}:m:s:`)) counts.m_sid++;
      else if (key.startsWith(`${prefix}:m:u:`)) counts.m_sub++;
      else counts.other++;
    } else counts[k]++;
  }
  return counts;
}

export async function inventory(client, { prefix, allowlist = PRODUCTION_PREFIXES, scanCount = 500, passes = 1 }) {
  validatePrefix(prefix, allowlist);
  const sets = [];
  for (let i = 0; i < passes; i++) sets.push(await scanAll(client, prefix, scanCount));
  const last = sets.at(-1);
  // Same key NAMES in every pass. Not proof of quiescence (values and later keys are not compared): a sanity check only.
  const stableKeySet = passes < 2 ? null : sets.every((s) => s.size === last.size && [...s].every((k) => last.has(k)));
  const keys = countKinds(prefix, last);
  const sessions = await classifySessions(
    client,
    [...last].filter((k) => kindOf(prefix, k) === "s"),
  );
  return {
    prefix,
    db: client.db,
    passes,
    stableKeySet,
    // A live SCAN is never a snapshot, even when the key sets match.
    approximate: true,
    keys,
    sessions,
    _keys: last, // internal: used by reset, never printed
  };
}

// ---- reset -------------------------------------------------------------------------------------------------------------

/**
 * Dry run unless `execute` is true. Executing requires `confirm === prefix`, `writersStopped === prefix` (the operator's
 * attestation), a held deploy lock (`deployLock`, checked with flock) and two passes with the same key set (a sanity
 * check). Deletes only P:s:, P:l: and P:f: keys, in batches, stopping at the first error; idempotent; verifies the
 * result and throws IncompleteResetError when keys remain or a batch's outcome is unknown.
 */
export async function reset(
  client,
  {
    prefix,
    allowlist = PRODUCTION_PREFIXES,
    execute = false,
    confirm,
    writersStopped,
    deployLock,
    batch = 100,
    maxDelete = 100_000,
    scanCount = 500,
    lockCheck = assertLockHeld,
  },
) {
  validatePrefix(prefix, allowlist);
  validateCount("--batch", batch, 1000);
  validateCount("--max-delete", maxDelete, MAX_DELETE_LIMIT);
  if (execute) {
    if (confirm !== prefix) throw new UsageError("--execute needs --confirm <the same prefix>");
    if (writersStopped !== prefix)
      throw new RefusedError("--execute needs --writers-stopped <the same prefix>: every writer of it must be stopped");
    lockCheck(deployLock);
  }
  const inv = await inventory(client, { prefix, allowlist, scanCount, passes: 2 });
  const targets = [...inv._keys].filter((k) => RESETTABLE.has(kindOf(prefix, k)));
  const plan = { s: 0, l: 0, f: 0 };
  for (const k of targets) plan[kindOf(prefix, k)]++;
  const report = {
    prefix,
    db: client.db,
    dryRun: !execute,
    stableKeySet: inv.stableKeySet,
    wouldDelete: plan,
    kept: { j: inv.keys.j, m_sid: inv.keys.m_sid, m_sub: inv.keys.m_sub, other: inv.keys.other },
  };
  if (!execute) return report;
  if (inv.stableKeySet !== true)
    throw new RefusedError(
      "the two passes saw different keys (an active writer, or keys expiring between the passes); nothing deleted",
    );
  if (targets.length > maxDelete) throw new RefusedError(`more than --max-delete (${maxDelete}) keys; nothing deleted`);
  let acknowledgedDeleted = 0;
  for (let i = 0; i < targets.length; i += batch) {
    const chunk = targets.slice(i, i + batch);
    // Re-check every key's kind right before deleting it: never anything outside P:s:, P:l:, P:f:.
    if (!chunk.every((k) => k.startsWith(`${prefix}:`) && RESETTABLE.has(kindOf(prefix, k))))
      throw new Error("refusing to delete a key outside the reset scope");
    try {
      acknowledgedDeleted += await client.call("UNLINK", ...chunk);
    } catch (err) {
      // A Redis error reply means this batch was not applied; a transport failure means its outcome is unknown.
      const unknown = err && err.redisReply ? 0 : chunk.length;
      const e = new IncompleteResetError(
        unknown
          ? `stopped: ${acknowledgedDeleted} keys acknowledged deleted; a batch of ${unknown} has an UNKNOWN outcome ` +
              "(the connection failed); re-inventory with writers still excluded before retrying"
          : `stopped: ${acknowledgedDeleted} keys acknowledged deleted; the next batch was refused by Redis (${err.message})`,
      );
      Object.assign(e, { acknowledgedDeleted, unknownOutcomeKeys: unknown });
      throw e;
    }
  }
  const after = await inventory(client, { prefix, allowlist, scanCount, passes: 1 });
  const remaining = after.keys.s + after.keys.l + after.keys.f;
  const result = {
    ...report,
    dryRun: false,
    acknowledgedDeleted,
    after: { keys: after.keys, sessions: after.sessions },
  };
  if (remaining > 0) {
    const e = new IncompleteResetError(
      `reset incomplete: ${remaining} session/lock/flow keys remain (a writer is still active?); re-check writer exclusion`,
    );
    Object.assign(e, { report: result, remaining });
    throw e;
  }
  return result;
}

// ---- CLI ---------------------------------------------------------------------------------------------------------------

function argsOf(argv) {
  const [command, ...rest] = argv;
  const o = { command };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--execute") o.execute = true;
    else if (
      [
        "--redis",
        "--prefix",
        "--confirm",
        "--batch",
        "--max-delete",
        "--passes",
        "--deploy-lock",
        "--writers-stopped",
      ].includes(a)
    ) {
      if (i + 1 >= rest.length) throw new UsageError(`${a} needs a value`);
      o[a.slice(2)] = rest[++i];
    } else throw new UsageError(`unknown argument ${a}`);
  }
  return o;
}

const publicView = (r) => {
  const { _keys, ...rest } = r;
  void _keys;
  return rest;
};

export async function main(argv) {
  const o = argsOf(argv);
  if (o.command !== "inventory" && o.command !== "reset") throw new UsageError("command must be inventory or reset");
  validatePrefix(o.prefix, PRODUCTION_PREFIXES);
  parseTarget(o.redis);
  // Validate every limit BEFORE connecting: a malformed value must never reach a delete.
  const batch = o.batch === undefined ? 100 : validateCount("--batch", o.batch, 1000);
  const maxDelete =
    o["max-delete"] === undefined ? 100_000 : validateCount("--max-delete", o["max-delete"], MAX_DELETE_LIMIT);
  const passes = o.passes === undefined ? 2 : validateCount("--passes", o.passes, 5);
  if (o.execute && o.command !== "reset") throw new UsageError("--execute is only for reset");
  const client = await connect(o.redis);
  try {
    if (o.command === "inventory") return publicView(await inventory(client, { prefix: o.prefix, passes }));
    return await reset(client, {
      prefix: o.prefix,
      execute: o.execute === true,
      confirm: o.confirm,
      writersStopped: o["writers-stopped"],
      deployLock: o["deploy-lock"],
      batch,
      maxDelete,
    });
  } finally {
    client.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (r) => console.log(JSON.stringify(r, null, 2)),
    (err) => {
      console.error(`session-store: ${err.message}`);
      if (err instanceof IncompleteResetError)
        console.error(
          JSON.stringify(
            {
              acknowledgedDeleted: err.acknowledgedDeleted,
              unknownOutcomeKeys: err.unknownOutcomeKeys,
              remaining: err.remaining,
            },
            null,
            2,
          ),
        );
      process.exitCode =
        err instanceof UsageError ? 2 : err instanceof RefusedError ? 3 : err instanceof IncompleteResetError ? 4 : 1;
    },
  );
}
