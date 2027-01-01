/**
 * Playwright's global setup: a fresh `knowledge_e2e` database, migrated and seeded through lib/ exactly as the studio
 * would write it. The guest journey (courses.spec.ts) then reads it through the production build.
 *
 * Seeded: four published articles; a published course "Ship a web app" with three lessons in two modules, plus a
 * fourth lesson whose article is withdrawn after the course was published, and three study cards; then a new draft of the first lesson's
 * article, which the published course must not show. And an article with a YouTube video (#359), and one whose
 * first image is SVG code (the home page's card thumbnail).
 * article, which the published course must not show. And an article with a YouTube video (#359). The course has an
 * open assessment of four approved questions (one of them multiple-correct, one with an SVG picture).
 */
import pg from "pg";
import { migrateEngagement } from "@asafarim/engagement";
import { createArticle, publishRevision, saveDraft, withdrawArticle } from "../lib/content";
import { COVER_SVG } from "./cover";
import { GUIDE_CODE } from "./guide";
import { NO_IMAGE } from "../lib/assessment-core";
import { changeBank, saveQuestion, startAttempt, submitAttempt, updateSettings } from "../lib/assessments";
import { createCourse, editCourse, getPublishedCourse, publishCourse, type CourseEdit } from "../lib/courses";
import { setUsername } from "../lib/profile";
import { joinBoard } from "../lib/rankings";
import { createClass, decideMember, listStudioClasses, requestToJoin, setOnClassBoard } from "../lib/classes";
import { savePath } from "../lib/paths";
import { parseDoc } from "../lib/doc";
import { classify, createTag } from "../lib/taxonomy";
import { migrate } from "../lib/migrations";
import type { Actor } from "../lib/policy";
import { E2E_DATABASE_URL } from "../playwright.config";

const author: Actor = {
  subject: "e2e-author",
  permissions: [
    "knowledge.content.create",
    "knowledge.content.edit.own",
    "knowledge.content.publish.own",
    "knowledge.courses.manage.own",
  ],
};

function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`seed step failed: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

export default async function seed() {
  const target = new URL(E2E_DATABASE_URL);
  const adminUrl = new URL(target);
  adminUrl.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS knowledge_e2e WITH (FORCE)");
  await admin.query("CREATE DATABASE knowledge_e2e");
  await admin.end();

  const pool = new pg.Pool({ connectionString: E2E_DATABASE_URL, max: 2 });
  try {
    const c = await pool.connect();
    await migrate(c)
      .then(() => migrateEngagement(c))
      .finally(() => c.release());

    const article = async (slug: string, title: string, body: string) => {
      const a = ok(await createArticle(pool, author, { slug, draft: { title, summary: "", body } }));
      ok(await publishRevision(pool, author, { id: a.id, revisionId: a.revisionId }));
      return a;
    };
    // The oldest article: several sections and code, for the reader's contents list and Copy (e2e/reading.spec.ts).
    const guide = parseDoc({
      type: "doc",
      content: ["First", "Second", "Third"].flatMap((name) => [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: `${name} section` }] },
        ...Array.from({ length: 8 }, () => ({
          type: "paragraph",
          content: [{ type: "text", text: "A paragraph long enough to give the page something to scroll. ".repeat(4) }],
        })),
        ...(name === "First"
          ? [{ type: "codeBlock", attrs: { language: "python" }, content: [{ type: "text", text: GUIDE_CODE }] }]
          : []),
      ]),
    });
    if (!guide.ok) throw new Error(guide.error);
    const long = ok(
      await createArticle(pool, author, {
        slug: "reading-guide",
        draft: { title: "Reading guide", summary: "Three sections.", body: guide.text, doc: guide.doc },
      }),
    );
    ok(await publishRevision(pool, author, { id: long.id, revisionId: long.revisionId }));

    const plan = await article("plan-the-app", "Plan the app", "Write down what the app must do.");
    await article("build-the-api", "Build the API", "Expose the data over HTTP.");
    await article("deploy-it", "Deploy it", "Ship the container to the server.");
    const extra = await article("bonus-tuning", "Bonus: tuning", "Make it fast.");

    const editor = { ...author, permissions: [...author.permissions, "knowledge.taxonomy.manage"] };
    ok(await createTag(pool, editor, { slug: "planning", name: "Planning", kind: "subject", aliases: ["plans"] }));
    ok(await createTag(pool, editor, { slug: "tuning", name: "Tuning", kind: "subject" }));
    ok(await classify(pool, author, { id: plan.id, topicSlug: null, level: null, tags: ["plans"] }));
    ok(await classify(pool, author, { id: extra.id, topicSlug: null, level: null, tags: ["tuning"] }));

    const course = ok(
      await createCourse(pool, author, {
        slug: "ship-a-web-app",
        title: "Ship a web app",
        summary: "Plan, build, ship.",
      }),
    );
    let rev = course.revisionId;
    const edits: CourseEdit[] = [
      { op: "add_module", title: "Design" },
      { op: "add_lesson", module: 0, articleSlug: "plan-the-app" },
      { op: "add_module", title: "Delivery" },
      { op: "add_lesson", module: 1, articleSlug: "build-the-api" },
      { op: "add_lesson", module: 1, articleSlug: "deploy-it" },
      { op: "add_lesson", module: 1, articleSlug: "bonus-tuning" },
      { op: "cover", url: "", svg: COVER_SVG, alt: "A rocket over a browser window" },
      { op: "add_card", front: "What does a course lesson pin?", back: "One published revision of its article." },
      {
        op: "add_card",
        front: "When do guests see a course change?",
        back: "Only after the course is published again.",
      },
      {
        op: "add_card",
        front: "Where is a learner's progress kept?",
        back: "In their own browser,\nnot on the server.",
      },
    ];
    for (const edit of edits) {
      rev = ok(await editCourse(pool, author, { id: course.id, expectedRevisionId: rev, edit })).revisionId;
    }
    ok(await publishCourse(pool, author, { id: course.id, revisionId: rev, publication: 0 }));

    ok(
      await savePath(
        pool,
        { ...author, permissions: [...author.permissions, "knowledge.courses.manage.any"] },
        {
          id: null,
          slug: "web-apps",
          title: "Web apps, from the basics",
          outcome: "Plan, build and ship a small web app.",
          prerequisites: "",
          level: "beginner",
          kind: "guided",
          position: 0,
          published: true,
          courseIds: [course.id],
        },
      ),
    );

    // The course assessment: four approved questions, three asked per attempt (assessment.spec.ts).
    const lessons = (await getPublishedCourse(pool, "ship-a-web-app"))!.modules.flatMap((m) => m.lessons);
    const byTitle = (t: string) => lessons.find((l) => l.title === t)!.lessonId;
    const q = (prompt: string, lesson: string | null, options: [string, boolean][], extra: object = {}) => ({
      kind: options.filter(([, c]) => c).length > 1 ? ("multiple" as const) : ("single" as const),
      prompt,
      options: options.map(([text, correct], i) => ({ id: `o${i + 1}`, text, correct })),
      explanation: `About: ${prompt}`,
      lessonId: lesson,
      difficulty: "medium" as const,
      image: NO_IMAGE,
      ...extra,
    });
    let version = 0;
    for (const question of [
      q("What should you write down first?", byTitle("Plan the app"), [
        ["What the app must do", true],
        ["The database schema", false],
        ["The logo", false],
      ]),
      q("Which are ways to expose data over HTTP? Choose all that apply.", byTitle("Build the API"), [
        ["A REST endpoint", true],
        ["A GraphQL endpoint", true],
        ["A CSS file", false],
        ["A screenshot", false],
      ]),
      q(
        "In the diagram, where does the container go?",
        byTitle("Deploy it"),
        [
          ["To the server", true],
          ["To the browser", false],
          ["Nowhere", false],
        ],
        {
          image: {
            ...NO_IMAGE,
            alt: "A box labelled container with an arrow to a box labelled server",
            // Drawn for a light page like the AI's diagrams (currentColor, default black text, no fills): the dark
            // theme shows it inverted (components/QuestionImage.tsx).
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80"><g fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="20" width="80" height="40" rx="6"/><rect x="156" y="20" width="80" height="40" rx="6"/><path d="M84 40h60"/></g><path d="M144 34l12 6-12 6z"/><text x="44" y="45" font-size="12" text-anchor="middle">container</text><text x="196" y="45" font-size="12" text-anchor="middle" fill="#2563eb">server</text></svg>',
          },
        },
      ),
      q("Where is a learner's assessment result kept?", null, [
        ["On the server, for that learner", true],
        ["Only in the browser", false],
      ]),
    ]) {
      ok(
        await saveQuestion(pool, author, {
          courseId: course.id,
          version,
          questionId: null,
          question,
          status: "active",
        }),
      );
      version += 1;
    }
    ok(await changeBank(pool, author, { courseId: course.id, version, change: { op: "approve_drafts" } }));
    version += 1;
    ok(
      await updateSettings(pool, author, {
        courseId: course.id,
        version,
        status: "open",
        questionsPerAttempt: 3,
        passPercent: 60,
      }),
    );

    // The ranking (rankings.spec.ts): the best score belongs to someone without a username, the next to someone who
    // never joined. Neither may leave a trace. Two others took part.
    for (const [subject, username, right, joins] of [
      ["e2e-ghost@example.test", null, 3, true],
      ["e2e-quiet@example.test", "quiet_one", 3, false],
      ["e2e-nora@example.test", "Nora", 2, true],
      ["e2e-omar@example.test", "omar_k", 1, true],
    ] as const) {
      const { id } = ok(await startAttempt(pool, subject, "ship-a-web-app"));
      const { rows } = await pool.query("SELECT questions FROM assessment_attempts WHERE id = $1", [id]);
      const asked = rows[0].questions as { id: string; options: { id: string; correct: boolean }[] }[];
      const answers = Object.fromEntries(
        asked.map((a, i) => [a.id, i < right ? a.options.filter((o) => o.correct).map((o) => o.id) : []]),
      );
      ok(await submitAttempt(pool, subject, id, answers));
      if (username) ok(await setUsername(pool, subject, username));
      if (joins) await joinBoard(pool, subject, course.id);
    }

    // A class with one approved member; its ranking is for them and the author alone (rankings.spec.ts).
    const group = ok(await createClass(pool, author, course.id, "Evening group"));
    await pool.query("UPDATE classes SET join_code = 'EVENING234' WHERE id = $1", [group.id]);
    ok(await requestToJoin(pool, "e2e-nora@example.test", "EVENING234"));
    const [seeded] = (await listStudioClasses(pool, author, course.id))!;
    await decideMember(pool, author, seeded!.members[0]!.id, "active");
    await setOnClassBoard(pool, "e2e-nora@example.test", group.id, true);

    // A second course, still a draft and without an assessment: the Studio's Assessments list offers to start one.
    ok(await createCourse(pool, author, { slug: "testing-in-practice", title: "Testing in practice" }));

    // After publication: one lesson's article is withdrawn, another's gets a new (unpublished) draft.
    ok(await withdrawArticle(pool, author, { id: extra.id }));
    ok(
      await saveDraft(pool, author, {
        id: plan.id,
        expectedRevisionId: plan.revisionId,
        draft: { title: "Plan the app (rewritten)", summary: "", body: "A draft nobody may see yet." },
      }),
    );

    // #359: an article with a video, which a guest loads only on request.
    const video = parseDoc({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Watch the demo." }] },
        { type: "video", attrs: { provider: "youtube", videoId: "dQw4w9WgXcQ", title: "The demo" } },
      ],
    });
    if (!video.ok) throw new Error(video.error);
    const demo = ok(
      await createArticle(pool, author, {
        slug: "video-demo",
        draft: { title: "Video demo", summary: "", body: video.text, doc: video.doc },
      }),
    );
    ok(await publishRevision(pool, author, { id: demo.id, revisionId: demo.revisionId }));

    // The home page's card thumbnail: an article whose first image is SVG code (no network needed to show it), and
    // a Mermaid diagram.
    const picture = parseDoc({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "A picture says it all." }] },
        {
          type: "image",
          attrs: {
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect width="200" height="120" fill="#0b6bcb"/><circle cx="150" cy="40" r="22" fill="#ffd166"/><path d="M0 120 70 50l40 40 30-25 60 55z" fill="#06d6a0"/></svg>',
            alt: "A landscape with a sun over green hills",
          },
        },
        // A Mermaid diagram, drawn to match the theme and again when it changes (e2e/diagrams.spec.ts).
        {
          type: "mermaid",
          attrs: {
            source: "flowchart LR\n  A[Plan] --> B[Build] --> C[Ship]",
            description: "Plan, then build, then ship",
          },
        },
      ],
    });
    if (!picture.ok) throw new Error(picture.error);
    const pictured = ok(
      await createArticle(pool, author, {
        slug: "picture-post",
        draft: { title: "Picture post", summary: "An article with an image.", body: picture.text, doc: picture.doc },
      }),
    );
    ok(await publishRevision(pool, author, { id: pictured.id, revisionId: pictured.revisionId }));
  } finally {
    await pool.end();
  }
}
