/**
 * Postgres and Redis for the P2d harness (scripts/dev/knowledge-identity-e2e.mjs), which drops and recreates
 * databases and roles (core-api always names Knowledge's database `app_knowledge`, provision.ts) and flushes Redis
 * dbs. Loopback does not make a server disposable (AUTH-P2-R13 P1): the dev stack's Postgres is on loopback too.
 *
 * - By default the harness starts its OWN Postgres (initdb into a run-scoped temporary folder) and its OWN Redis
 *   (no persistence), on free ports, and removes them at the end. Nothing else is touched.
 * - A server handed in (KIE2E_ADMIN_URL / KIE2E_REDIS_URL, e.g. CI's service containers) is used only if the harness
 *   can prove it owns it: either the server holds nothing but its system databases / no keys at all (then the
 *   harness claims it with a marker), or it carries that marker from an earlier run. Anything else is refused before
 *   a single write. A claimed server is also locked for the run (a Postgres advisory lock on a held connection, a
 *   Redis key set NX), so a second concurrent run on it is refused instead of dropping the first run's databases.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import pg from "pg";

/** The database whose presence says "this Postgres server belongs to the P2d harness". */
export const PG_MARKER = "kie2e_owned_server";
/** The key (db 0) whose presence says "this Redis server belongs to the P2d harness". */
export const REDIS_MARKER = "kie2e:owned-server";
const REDIS_LOCK = "kie2e:run-lock";
/** pg_try_advisory_lock key: one harness run per claimed Postgres server. */
export const PG_LOCK_KEY = 4_310_340_412;
const PG_SYSTEM = new Set(["postgres", "template0", "template1"]);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Refuse anything but loopback (a first rail; ownership below is the real one). */
export function checkLoopback(name, url) {
  const host = new URL(url).hostname;
  if (!LOOPBACK.has(host)) throw new Error(`${name} must point at a throwaway server on loopback (got ${host})`);
}

/**
 * Whether the harness may use a Postgres server, from its database names: "owned" (marker present), "claim" (only
 * system databases: nothing to lose) or a refusal naming what it would put at risk.
 */
export function decidePostgres(databases) {
  if (databases.includes(PG_MARKER)) return { decision: "owned" };
  const foreign = databases.filter((d) => !PG_SYSTEM.has(d));
  if (foreign.length === 0) return { decision: "claim" };
  return {
    decision: "refuse",
    reason: `this Postgres server is not the harness's: it holds ${foreign.join(", ")} and no ${PG_MARKER}`,
  };
}

/**
 * Whether the harness may use a Redis server, from `INFO keyspace` (db -> key count) and whether db 0 holds the
 * marker: "owned", "claim" (no keys anywhere) or a refusal.
 */
export function decideRedis(keyspace, hasMarker) {
  if (hasMarker) return { decision: "owned" };
  const used = Object.entries(keyspace).filter(([, n]) => n > 0);
  if (used.length === 0) return { decision: "claim" };
  return {
    decision: "refuse",
    reason: `this Redis server is not the harness's: ${used.map(([db, n]) => `${db} has ${n} keys`).join(", ")}, and no ${REDIS_MARKER}`,
  };
}

/** `INFO keyspace` -> { db0: 3, ... } */
export function parseKeyspace(info) {
  const out = {};
  for (const m of info.matchAll(/^(db\d+):keys=(\d+)/gm)) out[m[1]] = Number(m[2]);
  return out;
}

// ---- Redis over raw RESP (no client library) ----

function encode(args) {
  return `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join("")}`;
}

/** One reply from a RESP buffer, or undefined if incomplete. */
function parseReply(buf, at = 0) {
  const end = buf.indexOf("\r\n", at);
  if (end < 0) return undefined;
  const type = buf[at];
  const line = buf.slice(at + 1, end);
  if (type === "+" || type === "-" || type === ":")
    return { value: type === "-" ? new Error(line) : type === ":" ? Number(line) : line, next: end + 2 };
  if (type === "$") {
    const n = Number(line);
    if (n < 0) return { value: null, next: end + 2 };
    if (buf.length < end + 2 + n + 2) return undefined;
    return { value: buf.slice(end + 2, end + 2 + n), next: end + 2 + n + 2 };
  }
  if (type === "*") {
    const n = Number(line);
    const items = [];
    let next = end + 2;
    for (let i = 0; i < n; i++) {
      const r = parseReply(buf, next);
      if (!r) return undefined;
      items.push(r.value);
      next = r.next;
    }
    return { value: items, next };
  }
  throw new Error(`unexpected RESP: ${buf.slice(at, at + 40)}`);
}

/** Run commands in order on one connection; resolves with their replies (errors as Error values). */
export function redisCommands(url, commands) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port || 6379) });
    let buf = "";
    const replies = [];
    s.setEncoding("utf8");
    s.on("data", (d) => {
      buf += d;
      for (let r = parseReply(buf); r; r = parseReply(buf)) {
        replies.push(r.value);
        buf = buf.slice(r.next);
      }
      if (replies.length === commands.length) {
        s.end();
        resolve(replies);
      }
    });
    s.on("error", reject);
    s.write(commands.map(encode).join(""));
  });
}

/**
 * Claim a Redis server for this run (refusing an unowned one), take the run lock, and return a release function.
 * Only after this may the harness flush its dbs.
 */
export async function claimRedis(url, runId) {
  const [info, marker] = await redisCommands(url, [
    ["INFO", "keyspace"],
    ["EXISTS", REDIS_MARKER],
  ]);
  if (info instanceof Error) throw info;
  const verdict = decideRedis(parseKeyspace(info), marker === 1);
  if (verdict.decision === "refuse") throw new Error(`${verdict.reason}. Refusing to flush anything.`);
  const [, lock] = await redisCommands(url, [
    ["SET", REDIS_MARKER, "1"],
    ["SET", REDIS_LOCK, runId, "NX"],
  ]);
  if (lock !== "OK") {
    const [holder] = await redisCommands(url, [["GET", REDIS_LOCK]]);
    throw new Error(`another harness run (${holder}) holds this Redis server. Refusing to flush anything.`);
  }
  return async () => {
    const [holder] = await redisCommands(url, [["GET", REDIS_LOCK]]);
    if (holder === runId) await redisCommands(url, [["DEL", REDIS_LOCK]]);
  };
}

/** FLUSHDB one db (of a claimed server). */
export async function flushRedisDb(url, db) {
  const [sel, flush] = await redisCommands(url, [["SELECT", db], ["FLUSHDB"]]);
  if (sel !== "OK" || flush !== "OK") throw new Error(`redis db ${db}: ${sel} ${flush}`);
}

/**
 * Claim a Postgres server for this run (refusing an unowned one) and take the run lock on a connection held open
 * until release. Only after this may the harness drop and create its databases and roles.
 */
export async function claimPostgres(adminUrl) {
  const lockHolder = new pg.Client({ connectionString: adminUrl });
  await lockHolder.connect();
  try {
    const { rows } = await lockHolder.query("SELECT datname FROM pg_database");
    const verdict = decidePostgres(rows.map((r) => r.datname));
    if (verdict.decision === "refuse") throw new Error(`${verdict.reason}. Refusing to drop anything.`);
    const { rows: lock } = await lockHolder.query("SELECT pg_try_advisory_lock($1) AS ok", [PG_LOCK_KEY]);
    if (!lock[0].ok) throw new Error("another harness run holds this Postgres server. Refusing to drop anything.");
    if (verdict.decision === "claim") await lockHolder.query(`CREATE DATABASE ${PG_MARKER}`);
  } catch (e) {
    await lockHolder.end();
    throw e;
  }
  return () => lockHolder.end();
}

// ---- The harness's own instances ----

/** A free TCP port on loopback. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Refuse to start when a fixed port the harness serves on is taken (another run, or a dev server). */
export async function checkPortsFree(ports) {
  for (const [name, port] of Object.entries(ports)) {
    await new Promise((resolve, reject) => {
      const srv = createServer();
      srv.once("error", () =>
        reject(new Error(`port ${port} (${name}) is in use: another harness run or a dev server. Refusing to start.`)),
      );
      srv.listen(port, "127.0.0.1", () => srv.close(resolve));
    });
  }
}

function findBin(name) {
  if (process.env.KIE2E_PG_BIN) return path.join(process.env.KIE2E_PG_BIN, name);
  const root = "/usr/lib/postgresql";
  if (existsSync(root)) {
    const versions = readdirSync(root)
      .filter((v) => /^\d+$/.test(v))
      .sort((a, b) => Number(b) - Number(a));
    for (const v of versions) if (existsSync(path.join(root, v, "bin", name))) return path.join(root, v, "bin", name);
  }
  const which = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return which.status === 0 ? which.stdout.trim() : undefined;
}

function waitPort(port, ms = 30_000) {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = createConnection({ host: "127.0.0.1", port });
      s.once("connect", () => {
        s.end();
        resolve();
      });
      s.once("error", () =>
        Date.now() > until ? reject(new Error(`nothing on port ${port}`)) : setTimeout(tryOnce, 100),
      );
    };
    tryOnce();
  });
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGINT");
  });
}

/**
 * Start a throwaway Postgres: initdb into a new temporary folder, listen on a free loopback port only. As root
 * (Postgres refuses to run as root) it runs as the `postgres` user. Returns { url, stop } (stop removes the folder).
 */
export async function startOwnPostgres() {
  const initdb = findBin("initdb");
  const postgres = findBin("postgres");
  if (!initdb || !postgres)
    throw new Error(
      "no Postgres binaries (initdb, postgres) found: install PostgreSQL, set KIE2E_PG_BIN, or hand the harness a " +
        "dedicated server with KIE2E_ADMIN_URL",
    );
  const dir = mkdtempSync(path.join(tmpdir(), "kie2e-pg-"));
  const data = path.join(dir, "data");
  const password = randomBytes(18).toString("base64url");
  const pwFile = path.join(dir, "pw");
  writeFileSync(pwFile, password);
  // As root (Postgres refuses to run as root) both run as the `postgres` user, set on the process itself, so the
  // child IS postgres and stopping it needs no signal forwarding.
  let as = {};
  if (userInfo().uid === 0) {
    const id = (flag) => spawnSync("id", [flag, "postgres"], { encoding: "utf8" });
    if (id("-u").status !== 0) throw new Error("running as root and there is no postgres user to run Postgres as");
    as = { uid: Number(id("-u").stdout.trim()), gid: Number(id("-g").stdout.trim()) };
    chownSync(dir, as.uid, as.gid);
    chownSync(pwFile, as.uid, as.gid);
  }
  chmodSync(dir, 0o700);
  const init = spawnSync(
    initdb,
    ["-D", data, "-U", "postgres", "--auth=scram-sha-256", `--pwfile=${pwFile}`, "--locale=C.UTF-8", "--encoding=UTF8"],
    { encoding: "utf8", ...as },
  );
  if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr || init.stdout}`);
  const port = await freePort();
  const child = spawn(
    postgres,
    ["-D", data, "-h", "127.0.0.1", "-p", String(port), "-k", dir, "-c", "fsync=off", "-c", "max_connections=200"],
    { stdio: "ignore", ...as },
  );
  await waitPort(port);
  const url = `postgres://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres`;
  // Ready for connections, not only listening.
  for (let i = 0; ; i++) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.end();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    url,
    stop: async () => {
      await stopChild(child);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Start a throwaway Redis on a free loopback port, no persistence. Returns { url, stop }. */
export async function startOwnRedis() {
  const bin = process.env.KIE2E_REDIS_SERVER || findBin("redis-server");
  if (!bin || !existsSync(bin))
    throw new Error("no redis-server found: install it, set KIE2E_REDIS_SERVER, or hand one in with KIE2E_REDIS_URL");
  const port = await freePort();
  const child = spawn(
    bin,
    ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--protected-mode", "yes"],
    { stdio: "ignore" },
  );
  await waitPort(port);
  return { url: `redis://127.0.0.1:${port}`, stop: () => stopChild(child) };
}

// ---- One harness run per host ----

/**
 * The host-wide run lock is a listening socket on a fixed loopback port, held for the whole run: binding is atomic,
 * only one process can hold it, and the kernel releases it if the process dies (no stale lock to judge). The fixed
 * service ports, the build output, the results folder and the identity container are shared per host, so this is
 * taken before the harness deletes, builds or starts anything.
 */
export const RUN_LOCK_PORT = Number(process.env.KIE2E_LOCK_PORT || 4309);

/** Take the run lock; resolves with release(), or rejects (nothing else done) if another run holds it. */
export function acquireRunLock(port = RUN_LOCK_PORT) {
  return new Promise((resolve, reject) => {
    const srv = createServer((socket) => socket.end("knowledge-identity e2e run lock\n"));
    srv.once("error", (e) =>
      reject(
        e.code === "EADDRINUSE"
          ? new Error(
              `another knowledge-identity e2e run holds the run lock (port ${port}). Refusing to start: nothing was ` +
                "deleted, built or started.",
            )
          : e,
      ),
    );
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      srv.unref();
      resolve(() => new Promise((done) => srv.close(() => done())));
    });
  });
}
