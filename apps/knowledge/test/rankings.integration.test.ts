/**
 * Usernames and course rankings on a real PostgreSQL (#519): who may appear, what is compared, and that nothing about
 * anyone else leaves the queries: no row, no gap in the ranks, no count, no address, no account id.
 */
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { changeBank, getStudioAssessment, startAttempt, submitAttempt, updateSettings } from "../lib/assessments";
import { withdrawArticle } from "../lib/content";
import { MIGRATIONS } from "../lib/migrations";
import {
  checkUsername,
  getProfile,
  getUsername,
  joinedBoards,
  removeUsername,
  setAvatar,
  setUsername,
} from "../lib/profile";
import { firstBoard, getBoard, hasBoard, inATopTen, joinBoard, leaveBoard, myScore } from "../lib/rankings";
import {
  ADMIN_URL,
  alice,
  DAY,
  freshDatabase,
  ok,
  openTestAssessment,
  publishTestCourse,
  take,
} from "./learning-fixture";

describe("usernames", () => {
  it.each(["", "  ", "ab", "a".repeat(25), "with space", "dash-ed", "naïve", "a.b.c", "___", null, 7])(
    "refuses %j",
    (raw) => expect(checkUsername(raw)).toEqual({ ok: false, error: "username_invalid" }),
  );
  it("refuses an address and reserved names, and trims", () => {
    expect(checkUsername("lena@example.test")).toEqual({ ok: false, error: "username_email" });
    expect(checkUsername("Admin")).toEqual({ ok: false, error: "username_reserved" });
    expect(checkUsername("  Lena_99 ")).toEqual({ ok: true, username: "Lena_99" });
  });
});

describe.skipIf(!ADMIN_URL)("rankings on PostgreSQL", () => {
  let pool: pg.Pool;
  let drop: () => Promise<void>;
  let course: Awaited<ReturnType<typeof publishTestCourse>>;
  let other: Awaited<ReturnType<typeof publishTestCourse>>;
  const t0 = new Date("2026-06-01T10:00:00Z");
  const later = (days: number) => new Date(t0.getTime() + days * DAY);
  // Accounts look like production's worst case: an address as the account's id.
  const id = (name: string) => `${name}.private@example.test`;

  async function learner(name: string, right: number, { username = name as string | null, join = true, at = t0 } = {}) {
    await take(pool, id(name), course.slug, right, at);
    if (username) ok(await setUsername(pool, id(name), username));
    if (join) await joinBoard(pool, id(name), course.id);
  }
  const names = async (viewer: string | null = null) =>
    (await getBoard(pool, course.id, viewer)).top.map((r) => [r.rank, r.username, r.score]);

  beforeAll(async () => {
    ({ pool, drop } = await freshDatabase("rankings"));
    course = await publishTestCourse(pool, "ranked", [["One", "Two"]]);
    other = await publishTestCourse(pool, "unranked", [["Three"]]);
    await openTestAssessment(pool, course);
  });
  afterAll(async () => drop?.());
  afterEach(() => vi.unstubAllEnvs());

  it("has a board only where there is an open assessment, and starts empty", async () => {
    expect(await hasBoard(pool, course.id)).toBe(true);
    expect(await hasBoard(pool, other.id)).toBe(false);
    expect(await getBoard(pool, course.id, null)).toEqual({ top: [], mine: null, participants: 0 });
    expect(await firstBoard(pool, [other, course], null)).toBeNull();
    expect(await joinBoard(pool, id("nobody"), other.id)).toEqual({ ok: false, error: "not_open" });
  });

  it("leaves the highest scorer without a username out completely", async () => {
    await learner("ghost", 10, { username: null });
    expect(await joinBoard(pool, id("ghost"), course.id)).toEqual({ ok: false, error: "no_username" });
    await learner("private", 10, { join: false }); // Has a username, never opted in.
    await learner("bea", 9);
    await learner("Abe", 9);
    await learner("cas", 7);
    const board = await getBoard(pool, course.id, null);
    // Ranks start at 1 with no gap for those left out; ties share a rank and are ordered by name.
    expect(board).toEqual({
      top: [
        { rank: 1, username: "Abe", avatar: null, score: 90, me: false },
        { rank: 1, username: "bea", avatar: null, score: 90, me: false },
        { rank: 3, username: "cas", avatar: null, score: 70, me: false },
      ],
      mine: null,
      participants: 3,
    });
    // Even when asked by the person themselves.
    expect(JSON.stringify(await getBoard(pool, course.id, id("ghost")))).not.toContain("100");
    expect((await getBoard(pool, course.id, id("ghost"), { preview: true })).participants).toBe(3);
    expect(await myScore(pool, course.id, id("ghost"))).toBe(100);
  });

  it("answers with a rank, a username and a score only", async () => {
    for (const viewer of [null, id("bea")]) {
      const board = await getBoard(pool, course.id, viewer);
      expect(JSON.stringify(board)).not.toMatch(/@|example|private|subject|ghost/);
      for (const row of board.top)
        expect(Object.keys(row).sort()).toEqual(["avatar", "me", "rank", "score", "username"]);
    }
    expect((await getBoard(pool, course.id, id("bea"))).top.filter((r) => r.me).map((r) => r.username)).toEqual([
      "bea",
    ]);
  });

  it("previews the learner's place to them alone", async () => {
    const preview = await getBoard(pool, course.id, id("private"), { preview: true });
    expect(preview.top[0]).toEqual({ rank: 1, username: "private", avatar: null, score: 100, me: true });
    expect((await names()).map((r) => r[1])).not.toContain("private");
  });

  it("keeps usernames unique whatever the case, also when two ask at once", async () => {
    expect(await setUsername(pool, id("thief"), "BEA")).toEqual({ ok: false, error: "username_taken" });
    const both = await Promise.all([setUsername(pool, "x1", "Twin"), setUsername(pool, "x2", "twin")]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    ok(await setUsername(pool, id("bea"), "Bea")); // Changing the case of one's own is fine.
    await expect(
      pool.query("INSERT INTO learner_profiles (subject, username) VALUES ('raw', 'raw@example.test')"),
    ).rejects.toThrow(/check constraint/);
  });

  it("ranks the best attempt once, and a worse retake changes nothing", async () => {
    await take(pool, id("cas"), course.slug, 8, later(4));
    expect(await names()).toContainEqual([3, "cas", 80]);
    await take(pool, id("cas"), course.slug, 2, later(8));
    expect(await names()).toEqual([
      [1, "Abe", 90],
      [1, "Bea", 90],
      [3, "cas", 80],
    ]);
    // Inside the cooldown there is no further attempt.
    expect((await startAttempt(pool, id("cas"), course.slug, later(9))).ok).toBe(false);
  });

  it("ignores an unfinished, an expired and a late attempt", async () => {
    ok(await setUsername(pool, id("slow"), "slow"));
    const { id: attempt } = ok(await startAttempt(pool, id("slow"), course.slug, t0));
    ok(await joinBoard(pool, id("slow"), course.id));
    expect((await names()).map((r) => r[1])).not.toContain("slow");
    const asked = (await pool.query("SELECT questions FROM assessment_attempts WHERE id = $1", [attempt])).rows[0]
      .questions as { id: string }[];
    ok(await submitAttempt(pool, id("slow"), attempt, Object.fromEntries(asked.map((q) => [q.id, ["o1"]])), later(1)));
    expect((await names()).map((r) => r[1])).not.toContain("slow");
    expect(await myScore(pool, course.id, id("slow"))).toBeNull();
  });

  it("shows ten ranks and the viewer's own place below them", async () => {
    // Twelve more at 60%: they share rank 4, all shown. Then one at 50% on rank 16.
    for (let i = 0; i < 12; i++) await learner(`tie_${String(i).padStart(2, "0")}`, 6);
    await learner("last", 5);
    const board = await getBoard(pool, course.id, id("last"));
    expect(board.top).toHaveLength(15);
    expect(board.top.at(-1)).toMatchObject({ rank: 4, username: "tie_11" });
    expect(board.mine).toEqual({ rank: 16, username: "last", avatar: null, score: 50, me: true });
    expect(board.participants).toBe(16);
    expect((await getBoard(pool, course.id, null)).mine).toBeNull();
    expect(await inATopTen(pool, id("bea"))).toBe(true);
    expect(await inATopTen(pool, id("last"))).toBe(false);
  });

  it("shows only an avatar from the set, and forgets it with the username", async () => {
    const avatar = async () => (await getBoard(pool, course.id, id("Abe"))).top.find((r) => r.me)?.avatar;
    expect(await setAvatar(pool, id("Abe"), "fox-teal")).toBe(true);
    expect(await avatar()).toBe("fox-teal");
    for (const bad of [
      "",
      "fox",
      "fox-",
      "fox-pink",
      "wolf-teal",
      "fox-teal-x",
      "constructor-teal",
      "https://x.example/me.png",
    ])
      expect(await setAvatar(pool, id("Abe"), bad), bad).toBe(false);
    expect(await avatar()).toBe("fox-teal");
    expect(await setAvatar(pool, id("Abe"), null)).toBe(true);
    expect(await avatar()).toBeNull();
    expect(await setAvatar(pool, "no-profile", "fox-teal")).toBe(false);
    await setUsername(pool, "temporary", "temporary");
    await setAvatar(pool, "temporary", "owl-blue");
    await removeUsername(pool, "temporary");
    await setUsername(pool, "temporary", "temporary");
    expect(await getProfile(pool, "temporary")).toEqual({ username: "temporary", avatar: null });
  });

  it("forgets a learner at once when they leave or remove their username", async () => {
    await leaveBoard(pool, id("last"), course.id);
    expect((await getBoard(pool, course.id, id("last"))).mine).toBeNull();
    expect((await joinedBoards(pool, id("Abe"))).map((b) => b.slug)).toEqual(["ranked"]);
    await removeUsername(pool, id("Abe"));
    expect(await getUsername(pool, id("Abe"))).toBeNull();
    expect((await names())[0]).toEqual([1, "Bea", 90]);
    // Choosing a name again doesn't bring the consent back.
    ok(await setUsername(pool, id("Abe"), "Abe"));
    expect((await names()).map((r) => r[1])).not.toContain("Abe");
  });

  it("drops a deleted or disabled account when the accounts are Knowledge's own", async () => {
    await pool.query("CREATE TABLE app_auth_users (id text PRIMARY KEY, disabled_at timestamptz)");
    await pool.query("INSERT INTO app_auth_users VALUES ($1, NULL), ($2, now())", [id("bea"), id("cas")]);
    vi.stubEnv("KNOWLEDGE_AUTH_MODE", "app-auth");
    expect(await names()).toEqual([[1, "Bea", 90]]);
  });

  it("starts again when the questions change, not when something else is saved", async () => {
    const version = async () => (await getStudioAssessment(pool, alice, course.id))!.settings.version;
    const settings = { courseId: course.id, status: "open" as const, passPercent: 60 };
    ok(await updateSettings(pool, alice, { ...settings, version: await version(), questionsPerAttempt: 10 }));
    expect((await names()).length).toBeGreaterThan(0);
    const [q] = (await pool.query("SELECT id FROM assessment_questions WHERE course_id = $1", [course.id])).rows;
    ok(
      await changeBank(pool, alice, {
        courseId: course.id,
        version: await version(),
        change: { op: "delete", questionId: q.id },
      }),
    );
    expect(await getBoard(pool, course.id, null)).toEqual({ top: [], mine: null, participants: 0 });
    await take(pool, id("bea"), course.slug, 5, later(30));
    expect(await names()).toEqual([[1, "Bea", 56]]);
  });

  it("gives an earlier attempt no edition once a lesson it asked about is withdrawn", async () => {
    const old = await publishTestCourse(pool, "earlier", [["One", "Two"]]);
    await openTestAssessment(pool, old);
    await take(pool, "before", old.slug, 9);
    const [, backfill] = MIGRATIONS.find((m) => m.version === 20)!.sql.split("ADD COLUMN edition text;");
    const editions = async () => {
      await pool.query("UPDATE assessment_attempts SET edition = NULL WHERE course_id = $1", [old.id]);
      await pool.query(backfill!);
      return (await pool.query("SELECT edition FROM assessment_attempts WHERE course_id = $1", [old.id])).rows[0]
        .edition;
    };
    expect(await editions()).toMatch(/^[0-9a-f]{32}$/);
    ok(await withdrawArticle(pool, alice, { id: old.articles[1]! }));
    expect(await editions()).toBeNull();
  });

  it("closes with the assessment", async () => {
    const version = (await getStudioAssessment(pool, alice, course.id))!.settings.version;
    ok(
      await updateSettings(pool, alice, {
        courseId: course.id,
        version,
        status: "draft",
        questionsPerAttempt: 9,
        passPercent: 60,
      }),
    );
    expect(await hasBoard(pool, course.id)).toBe(false);
    expect(await joinedBoards(pool, id("bea"))).toMatchObject([{ slug: "ranked", open: false }]);
    expect(await firstBoard(pool, [course], null)).toBeNull();
  });
});
