// deploy/analytics/bootstrap.mjs against a small in-memory stand-in for Umami's API (the routes it uses, with the
// shapes Umami 3.5 answers with).
//
//   node --test deploy/analytics/bootstrap.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BootstrapError, DEFAULT_ADMIN, bootstrap, client, settingsFrom } from "./bootstrap.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const registry = JSON.parse(readFileSync(path.join(here, "websites.json"), "utf8"));

const SETTINGS = {
  adminUsername: "owner@example.com",
  adminPassword: "admin-password-123",
  readerPassword: "reader-password-123",
};

/** A fake Umami: users, teams, team members and websites, as `fetch`. */
function fakeUmami({
  adminRenamed = false,
  adminPassword = SETTINGS.adminPassword,
  twoFactor = false,
  loginStatus,
} = {}) {
  const state = {
    users: new Map([
      [
        "admin-id",
        adminRenamed
          ? { id: "admin-id", username: SETTINGS.adminUsername, password: adminPassword, role: "admin" }
          : { id: "admin-id", ...DEFAULT_ADMIN, role: "admin" },
      ],
    ]),
    teams: [],
    members: [],
    websites: new Map(),
    calls: [],
  };
  const tokenFor = (id) => `token-${id}`;
  const userFor = (headers) => {
    const auth = headers?.Authorization ?? "";
    const id = auth.replace(/^Bearer token-/, "");
    return state.users.get(id) ?? null;
  };
  const reply = (status, body) => ({ status, ok: status < 300, text: async () => JSON.stringify(body ?? null) });

  const fetchImpl = async (url, { method, headers, body }) => {
    const { pathname } = new URL(url);
    const data = body ? JSON.parse(body) : {};
    state.calls.push(`${method} ${pathname}`);
    if (method === "POST" && pathname === "/api/auth/login") {
      if (loginStatus) return reply(loginStatus, { error: "database" });
      const user = [...state.users.values()].find((u) => u.username === data.username && u.password === data.password);
      if (user && twoFactor && user.username === SETTINGS.adminUsername)
        return reply(200, { requiresTwoFactor: true, partialToken: "partial" });
      return user ? reply(200, { token: tokenFor(user.id), user: { id: user.id } }) : reply(401, { error: "no" });
    }
    const me = userFor(headers);
    if (!me) return reply(401, { error: "unauthorized" });
    let m;
    if (method === "GET" && pathname === "/api/teams")
      return reply(200, { data: state.teams, count: state.teams.length });
    if (method === "POST" && pathname === "/api/teams") {
      state.teams.push({ id: `team-${state.teams.length + 1}`, name: data.name });
      return reply(200, [{}, {}]);
    }
    if ((m = pathname.match(/^\/api\/teams\/([^/]+)\/users$/))) {
      if (method === "GET") return reply(200, { data: state.members.filter((x) => x.teamId === m[1]) });
      state.members.push({ teamId: m[1], userId: data.userId, role: data.role });
      return reply(200, {});
    }
    if ((m = pathname.match(/^\/api\/teams\/([^/]+)\/users\/([^/]+)$/)) && method === "POST") {
      const member = state.members.find((x) => x.teamId === m[1] && x.userId === m[2]);
      if (!member) return reply(404, { error: "not found" });
      member.role = data.role;
      return reply(200, {});
    }
    if ((m = pathname.match(/^\/api\/websites\/([^/]+)$/)) && method === "GET") {
      const w = state.websites.get(m[1]);
      return w ? reply(200, w) : reply(404, { error: "not found" });
    }
    if (method === "POST" && pathname === "/api/websites") {
      state.websites.set(data.id, { ...data });
      return reply(200, data);
    }
    if ((m = pathname.match(/^\/api\/users\/([^/]+)$/))) {
      const u = state.users.get(m[1]);
      if (method === "GET") return u ? reply(200, { id: u.id, username: u.username }) : reply(404, null);
      if (!u) return reply(404, null);
      if (data.username) u.username = data.username;
      if (data.password) u.password = data.password;
      if (data.role) u.role = data.role;
      return reply(200, { id: u.id });
    }
    if (method === "POST" && pathname === "/api/users") {
      state.users.set(data.id, { ...data });
      return reply(200, { id: data.id });
    }
    return reply(404, null);
  };
  return { state, call: client("http://umami.test", fetchImpl) };
}

test("first start: the default admin is renamed, then the team, every website and the read-only account are created", async () => {
  const { state, call } = fakeUmami();
  const lines = [];
  const r = await bootstrap({ call, settings: SETTINGS, registry, log: (l) => lines.push(l) });
  assert.equal(r.signedIn, true);
  assert.equal(r.renamedDefaultAdmin, true);
  const admin = state.users.get("admin-id");
  assert.equal(admin.username, SETTINGS.adminUsername);
  assert.equal(admin.password, SETTINGS.adminPassword);
  assert.ok(
    ![...state.users.values()].some((u) => u.username === "admin" && u.password === "umami"),
    "default login gone",
  );
  assert.equal(r.teamCreated, true);
  assert.equal(state.websites.size, registry.websites.length);
  for (const site of registry.websites) {
    assert.deepEqual(state.websites.get(site.id), {
      id: site.id,
      name: site.name,
      domain: site.domain,
      teamId: "team-1",
    });
  }
  const reader = state.users.get(registry.readerUserId);
  assert.equal(reader.role, "view-only");
  assert.equal(reader.password, SETTINGS.readerPassword);
  assert.deepEqual(state.members, [{ teamId: "team-1", userId: registry.readerUserId, role: "team-view-only" }]);
  const out = lines.join("\n");
  assert.doesNotMatch(out, /password-123|token-/, "never a password or a token");
});

test("a second run changes nothing but the reader's password, which it keeps in step with the env", async () => {
  const { state, call } = fakeUmami();
  await bootstrap({ call, settings: SETTINGS, registry });
  state.users.get(registry.readerUserId).password = "an-older-password";
  const before = state.calls.length;
  const r = await bootstrap({ call, settings: SETTINGS, registry });
  assert.equal(r.renamedDefaultAdmin, false);
  assert.equal(r.teamCreated, false);
  assert.deepEqual(r.websitesCreated, []);
  assert.equal(r.reader, "updated");
  assert.equal(state.users.get(registry.readerUserId).password, SETTINGS.readerPassword);
  assert.equal(state.teams.length, 1);
  assert.equal(state.members.length, 1);
  assert.ok(!state.calls.slice(before).includes("POST /api/websites"));
});

test("a reader that became a team member (it could change websites) is put back to view-only", async () => {
  const { state, call } = fakeUmami();
  await bootstrap({ call, settings: SETTINGS, registry });
  state.members[0].role = "team-member";
  const lines = [];
  await bootstrap({ call, settings: SETTINGS, registry, log: (l) => lines.push(l) });
  assert.equal(state.members[0].role, "team-view-only");
  assert.equal(state.members.length, 1);
  assert.match(lines.join("\n"), /view-only again/);
});

test("a website added to the registry later is created; one that exists outside the team is left alone", async () => {
  const { state, call } = fakeUmami();
  await bootstrap({ call, settings: SETTINGS, registry });
  const [first] = registry.websites;
  state.websites.get(first.id).teamId = null;
  const extra = { key: "new", id: "11111111-1111-4111-8111-111111111111", name: "New", domain: "new.example" };
  const r = await bootstrap({
    call,
    settings: SETTINGS,
    registry: { ...registry, websites: [...registry.websites, extra] },
  });
  assert.deepEqual(r.websitesCreated, ["new"]);
  assert.deepEqual(r.skipped, [first.key]);
  assert.equal(state.websites.get(first.id).teamId, null);
});

test("a password changed in Umami: it says so and changes nothing", async () => {
  const { state, call } = fakeUmami({ adminRenamed: true, adminPassword: "changed-in-the-ui" });
  const lines = [];
  const r = await bootstrap({ call, settings: SETTINGS, registry, log: (l) => lines.push(l) });
  assert.equal(r.signedIn, false);
  assert.equal(state.websites.size, 0);
  assert.match(lines.join("\n"), /ANALYTICS_ADMIN_PASSWORD/);
  assert.doesNotMatch(lines.join("\n"), /changed-in-the-ui|password-123/);
});

test("two-factor on the owner's account: it says so, changes nothing, and never gets around it", async () => {
  const { state, call } = fakeUmami({ adminRenamed: true, twoFactor: true });
  const lines = [];
  const r = await bootstrap({ call, settings: SETTINGS, registry, log: (l) => lines.push(l) });
  assert.equal(r.signedIn, false);
  assert.equal(r.twoFactor, true);
  assert.equal(state.websites.size, 0);
  assert.ok(!state.calls.some((c) => c !== "POST /api/auth/login"), state.calls.join("\n"));
  assert.match(lines.join("\n"), /two-factor/);
});

test("a sign-in Umami can't answer (HTTP 500) stops the deploy instead of passing for a gone default login", async () => {
  const { state, call } = fakeUmami({ loginStatus: 500 });
  await assert.rejects(
    bootstrap({ call, settings: SETTINGS, registry }),
    (e) => e instanceof BootstrapError && /HTTP 500/.test(e.message),
  );
  assert.equal(state.websites.size, 0);
});

test("settingsFrom names what is missing, never a value, and refuses short passwords", () => {
  assert.throws(
    () => settingsFrom({ ANALYTICS_ADMIN_USERNAME: "a@b.c" }),
    (e) => e instanceof BootstrapError && /ANALYTICS_ADMIN_PASSWORD ANALYTICS_READER_PASSWORD$/.test(e.message),
  );
  assert.throws(
    () =>
      settingsFrom({
        ANALYTICS_ADMIN_USERNAME: "a@b.c",
        ANALYTICS_ADMIN_PASSWORD: "short",
        ANALYTICS_READER_PASSWORD: "long-enough-password",
      }),
    (e) => /ANALYTICS_ADMIN_PASSWORD must be at least 12/.test(e.message) && !/short/.test(e.message),
  );
  assert.deepEqual(
    settingsFrom({
      ANALYTICS_ADMIN_USERNAME: " Owner@Example.com ",
      ANALYTICS_ADMIN_PASSWORD: SETTINGS.adminPassword,
      ANALYTICS_READER_PASSWORD: SETTINGS.readerPassword,
    }),
    SETTINGS,
  );
});

test("websites.json: unique keys, ids and domains; every id a v4 uuid", () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  for (const field of ["key", "id", "domain"]) {
    const values = registry.websites.map((w) => w[field]);
    assert.equal(new Set(values).size, values.length, `${field} is unique`);
  }
  for (const w of registry.websites) assert.match(w.id, uuid, w.key);
  assert.match(registry.readerUserId, uuid);
  assert.ok(!registry.websites.some((w) => w.id === registry.readerUserId));
});
