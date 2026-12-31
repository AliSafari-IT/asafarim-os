/** Classes on a real PostgreSQL (#519): who is in, who may look, and consent kept apart from the public ranking. */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changeClass,
  createClass,
  decideMember,
  getClass,
  leaveClass,
  listStudioClasses,
  myClasses,
  requestToJoin,
  setOnClassBoard,
} from "../lib/classes";
import { getStudioCourse, withdrawCourse } from "../lib/courses";
import { removeUsername, setUsername } from "../lib/profile";
import { getBoard, joinBoard } from "../lib/rankings";
import {
  ADMIN_URL,
  alice,
  bob,
  erin,
  freshDatabase,
  ok,
  openTestAssessment,
  publishTestCourse,
  take,
} from "./learning-fixture";

describe.skipIf(!ADMIN_URL)("classes on PostgreSQL", () => {
  let pool: pg.Pool;
  let drop: () => Promise<void>;
  let course: Awaited<ReturnType<typeof publishTestCourse>>;
  let classId: string;
  let code: string;
  const id = (name: string) => `${name}.private@example.test`;
  const as = (name: string) => ({ subject: id(name), permissions: [] as string[] });
  const roster = async () => (await listStudioClasses(pool, alice, course.id))!.find((c) => c.id === classId)!.members;
  const memberId = async (username: string) => (await roster()).find((m) => m.username === username)!.id;
  const board = async (name: string) => (await getClass(pool, as(name), classId))!.board;

  beforeAll(async () => {
    ({ pool, drop } = await freshDatabase("classes"));
    course = await publishTestCourse(pool, "taught", [["One"]]);
    await openTestAssessment(pool, course);
    for (const [name, right] of [
      ["ann", 9],
      ["ben", 8],
      ["cyd", 7],
      ["out", 10],
    ] as const) {
      await take(pool, id(name), course.slug, right);
      ok(await setUsername(pool, id(name), name));
    }
  });
  afterAll(async () => drop?.());

  it("only someone who manages the course creates and sees its classes", async () => {
    expect(await createClass(pool, bob, course.id, "Mine")).toEqual({ ok: false, error: "not_found" });
    expect(await createClass(pool, alice, course.id, "   ")).toEqual({ ok: false, error: "invalid" });
    classId = ok(await createClass(pool, alice, course.id, " Spring  2027 ")).id;
    expect(await listStudioClasses(pool, bob, course.id)).toBeNull();
    const [c] = (await listStudioClasses(pool, erin, course.id))!;
    expect(c!.name).toBe("Spring 2027");
    expect(c!.joinCode).toMatch(/^[A-Z2-9]{10}$/);
    code = c!.joinCode;
  });

  it("lets a learner ask with the code, and nobody in before approval", async () => {
    expect(await requestToJoin(pool, id("ann"), "WRONGCODE2")).toEqual({ ok: false, error: "unknown_code" });
    expect(await requestToJoin(pool, id("nameless"), code)).toEqual({ ok: false, error: "no_username" });
    expect(await requestToJoin(pool, id("ann"), ` ${code.slice(0, 5)}-${code.slice(5).toLowerCase()}`)).toEqual({
      ok: true,
      already: false,
    });
    expect(await requestToJoin(pool, id("ann"), code)).toEqual({ ok: true, already: true });
    ok(await requestToJoin(pool, id("ben"), code));
    ok(await requestToJoin(pool, id("cyd"), code));
    expect((await myClasses(pool, id("ann")))[0]).toMatchObject({ name: "Spring 2027", status: "pending" });
    expect(await getClass(pool, as("ann"), classId)).toBeNull();
    expect(await setOnClassBoard(pool, id("ann"), classId, true)).toBe(false);
  });

  it("shows the instructor usernames only", async () => {
    const text = JSON.stringify(await listStudioClasses(pool, alice, course.id));
    expect(text).toContain('"ann"');
    expect(text).not.toMatch(/@|private|subject/);
  });

  it("approval is the course's instructors' alone", async () => {
    const ann = await memberId("ann");
    expect(await decideMember(pool, bob, ann, "active")).toBeNull();
    expect(await decideMember(pool, as("ann"), ann, "active")).toBeNull();
    expect(await changeClass(pool, bob, classId, "archive")).toBeNull();
    for (const name of ["ann", "ben", "cyd"])
      expect(await decideMember(pool, alice, await memberId(name), "active")).toBe(course.id);
    expect((await getClass(pool, as("ann"), classId))!.board.participants).toBe(0);
  });

  it("ranks consenting members only, apart from the public ranking", async () => {
    ok(await joinBoard(pool, id("ann"), course.id)); // Public consent isn't class consent.
    ok(await joinBoard(pool, id("out"), course.id));
    expect((await board("ben")).participants).toBe(0);
    const preview = (await getClass(pool, as("ben"), classId, { preview: true }))!.board;
    expect(preview.top).toEqual([{ rank: 1, username: "ben", avatar: null, score: 80, me: true }]);
    expect(await setOnClassBoard(pool, id("ben"), classId, true)).toBe(true);
    expect(await setOnClassBoard(pool, id("cyd"), classId, true)).toBe(true);
    // The best scorer of the course isn't in the class; ann is, but didn't join the ranking.
    expect((await board("ann")).top.map((r) => [r.rank, r.username])).toEqual([
      [1, "ben"],
      [2, "cyd"],
    ]);
    expect((await getBoard(pool, course.id, null)).top.map((r) => r.username)).toEqual(["out", "ann"]);
  });

  it("is a 404 to anyone else, and open to the course's instructors", async () => {
    expect(await getClass(pool, as("out"), classId)).toBeNull();
    expect(await getClass(pool, bob, classId)).toBeNull();
    for (const instructor of [alice, erin])
      expect(await getClass(pool, instructor, classId)).toMatchObject({
        instructor: true,
        member: null,
        board: { participants: 2 },
      });
  });

  it("drops a removed member at once, who can't get back in with the code", async () => {
    await decideMember(pool, alice, await memberId("ben"), "removed");
    expect((await board("ann")).top.map((r) => [r.rank, r.username])).toEqual([[1, "cyd"]]);
    expect(await getClass(pool, as("ben"), classId)).toBeNull();
    await leaveClass(pool, id("ben"), classId);
    expect(await requestToJoin(pool, id("ben"), code)).toEqual({ ok: false, error: "removed" });
    // Approved again, their consent is asked again.
    await decideMember(pool, alice, await memberId("ben"), "active");
    expect((await board("ben")).participants).toBe(1);
  });

  it("forgets class consent with the username", async () => {
    await removeUsername(pool, id("cyd"));
    ok(await setUsername(pool, id("cyd"), "cyd"));
    expect((await board("ann")).participants).toBe(0);
  });

  it("leaves no consent behind when joining and giving up the username cross", async () => {
    ok(await setUsername(pool, id("cyd"), "cyd"));
    const c = await pool.connect();
    try {
      // The opt-in as setOnClassBoard makes it, held open while the username goes.
      await c.query("BEGIN");
      expect(await setOnClassBoard(c as unknown as pg.Pool, id("cyd"), classId, true)).toBe(true);
      const removed = removeUsername(pool, id("cyd"));
      await new Promise((r) => setTimeout(r, 200));
      await c.query("COMMIT");
      await removed;
    } finally {
      c.release();
    }
    const { rows } = await pool.query("SELECT on_board FROM class_members WHERE subject = $1", [id("cyd")]);
    expect(rows).toEqual([{ on_board: false }]);
  });

  it("opens for the instructor, and nobody else, while the course isn't published", async () => {
    const { publication } = (await getStudioCourse(pool, alice, course.id))!;
    ok(await withdrawCourse(pool, alice, { id: course.id, publication }));
    expect(await getClass(pool, alice, classId)).toMatchObject({ course: { public: false }, instructor: true });
    expect(await getClass(pool, as("ann"), classId)).toBeNull();
  });

  it("stops an old code, and closes an archived class", async () => {
    await changeClass(pool, alice, classId, "new_code");
    expect(await requestToJoin(pool, id("out"), code)).toEqual({ ok: false, error: "unknown_code" });
    expect(await changeClass(pool, alice, classId, "archive")).toBe(course.id);
    expect(await getClass(pool, as("ann"), classId)).toBeNull();
    expect(await getClass(pool, alice, classId)).toBeNull();
    expect(await myClasses(pool, id("ann"))).toEqual([]);
  });
});
