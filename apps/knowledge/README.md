# apps/knowledge

**ASafariM Knowledge** (`knowledge`): a personal learning platform and library on ASafariM OS (#354, #519). Authors publish courses, learning paths, assessments and articles; learners follow them, keep their progress and, if they want to, compare best scores. The design is in asafarim-docs, `ventures/asafarim-os/specs/ai-publishing-learning-platform.md` and `ventures/asafarim-os/specs/knowledge-learning.md`.

| Path                                            | Who                                        | What                                                             |
| ----------------------------------------------- | ------------------------------------------ | ---------------------------------------------------------------- |
| `/`                                             | anyone                                     | featured path, topics and new lessons; signed in: your next step |
| `/library`, `/courses`, `/paths/<slug>`         | anyone                                     | articles and videos, courses, one learning path                  |
| `/learning`, `/account`                         | signed in                                  | progress, goals, study cards, classes; username and rankings     |
| `/courses/<slug>/rankings`                      | anyone                                     | best scores of learners who opted in                             |
| `/classes/<id>`                                 | members and the course's instructors       | one class and its ranking                                        |
| `/studio/paths`, `/studio/courses/<id>/classes` | editors; the course's managers             | learning paths; class rosters                                    |
| `/articles/<slug>`                              | anyone                                     | one published article; anything else is a 404                    |
| `/studio`                                       | `knowledge.content.create` (gateway + app) | your articles (every article for an editor), create              |
| `/studio/content/<id>`                          | the owner, or an editor                    | edit and save the draft, publish a revision, withdraw            |
| `/studio/content/<id>/preview`                  | the owner, or an editor                    | the draft head (or `?rev=<n>`) as the public page would show it  |
| `/studio/content/<id>/compare`                  | the owner, or an editor                    | `?from=&to=`: two revision numbers, `head`, or `autosave`        |

## Permissions and roles

| Permission                      | `knowledge.author` | `knowledge.editor` |
| ------------------------------- | :----------------: | :----------------: |
| `knowledge.content.create`      |         ✓          |         ✓          |
| `knowledge.content.edit.own`    |         ✓          |         ✓          |
| `knowledge.content.publish.own` |         ✓          |         ✓          |
| `knowledge.content.edit.any`    |                    |         ✓          |
| `knowledge.content.publish.any` |                    |         ✓          |
| `knowledge.taxonomy.manage`     |                    |         ✓          |
| `knowledge.courses.manage.own`  |         ✓          |         ✓          |
| `knowledge.courses.manage.any`  |                    |         ✓          |

Publishing covers withdrawing. Roles are granted only by an admin; registering the app grants nothing. The gateway asks for `knowledge.content.create` on `/studio/**`, and every studio action asks again and checks ownership against the row it locks (`lib/policy.ts`, `lib/content.ts`). An article someone may not see is "not found" to them.

**Platform administrators as authors.** Every `core.admin` holder is eligible to write. The platform has no role mapping yet (an app sees only its own permissions, and core grants a role only on an admin's explicit action), so onboard them explicitly:

```bash
pnpm platform role holders core.admin
pnpm platform role grant knowledge.author <subject>   # for each holder; `role revoke` when they leave
```

A revoked role takes effect within the permission cache / access-token lifetime (60 s in production, 1 s in development).

## Content model

- `content_items`: owner, slug, a **draft head** (newest saved revision) and a **published revision** pointer (NULL = not public).
- `content_revisions`: immutable. Since #356 a revision is a **structured document** (`format = 'tiptap'`: Tiptap JSON in `doc`, validated and normalised by `lib/doc.ts`, with `schema_version`; `body` holds its plain text) or a Phase 0 **Markdown** body (`format = 'markdown'`). New articles start structured; a Markdown draft converts in the editor, which lists what the conversion drops (`lib/markdown-check.ts`). Structured bodies render on the server from the parsed document (`components/DocView.tsx`, Shiki for code), never from editor HTML. A trigger refuses UPDATE and DELETE. Each save adds one; a save carries the revision the editor opened and is refused with a conflict if someone saved since, with the author's text kept in the form.
- Publishing points the public pointer at one named revision of the same article (a composite foreign key keeps it inside the article). Later saves stay private until that revision is published. Withdrawing clears the pointer in the same transaction.
- `audit_events`: who created, saved, published, withdrew and moved what; ids only, never text.
- **Pasting from another page.** Text copied from a browser, a document or a wiki keeps its arrangement: headings (any h1 to h6, mapped onto the editor's three levels in order), bold, italic, underline, strike, highlight, sub- and superscript, inline code and links, lists (nested, numbered from where they start), quotes, code blocks with their language, tables with cell alignment, and paragraph and heading alignment (`lib/paste.ts`, `lib/rich-paste.ts`). The pasted HTML is never kept: the editor turns it into its document and `lib/doc.ts` checks that again on save, so no script, style, event handler or unsafe link reaches a page. Colours and fonts are left to the site's theme (they would break dark mode). An image pasted or dropped as a file (a screenshot, "Copy image") is uploaded like any other; an image that points at another site is taken out, and the editor says how many to upload.
- `draft_autosaves` (#372): the editor keeps the author's text a few seconds after they stop typing, one row per article and author, never a revision and never public. It records the revision the editor opened; if someone saved a newer one meanwhile, the autosave is still kept and the editor links a comparison instead of saving over it. Reopening the article offers to restore, compare or discard it. A save deletes it.
- `slug_redirects` (#372): changing the address of an article that has been public keeps the old address, pointing at the article (not at a slug), so `/articles/<old>` answers a permanent redirect (308) to the current address in one hop; redirects can't chain or cycle, a slug is never both an address and a redirect, and no other article can take an old address. Moving a public article needs the publish permission; a never-published draft just moves. A withdrawn article's old addresses are 404 like its current one.

The public pages read only through `published_revision_id`; there is no other query a guest reaches. Knowledge has no data path to the Docs app or any other app. Bodies are Markdown, rendered on the server with raw HTML dropped and `rehype-sanitize`. Studio responses are `private, no-store` and `noindex`.

## Topics, tags and search (#357)

- **Taxonomy.** Topics are a small hierarchy (top level plus one level). Tags are curated: editors (`knowledge.taxonomy.manage`) create them, of kind `subject` or `technology`, with aliases (`js` → `javascript`); authors pick existing tags by slug, name or alias, and an unknown tag is refused. An article has one topic, a level (beginner, intermediate, advanced) and up to 12 tags. Once an article has been public, changing its classification needs the publish permission, like its address.
- **Projection.** `search_documents` (+ `search_terms`, `search_sections`) holds one row per **published** article, rewritten by `lib/search-index.ts` inside the transaction that publishes, withdraws, moves or reclassifies it, and deleted on withdrawal. Search reads nothing else, so drafts and withdrawn articles can't appear.
- **Ranking** (`lib/search.ts`). Candidates come from weighted full text (`simple` configuration, so identifiers aren't stemmed; title A, tags and headings B, summary C, body D), exact identifiers (`useEffect`, `ERR_CONNECTION_RESET`, `C#`, stored lower-cased from code spans, code blocks and code-like words; `lib/identifiers.ts`), identifier prefixes, `pg_trgm` similarity of the title (misspellings) and tags the query names (aliases included). Facets (topic with its subtopics, tag, technology, level, language, kind) filter the candidates before ranking and paging; pages are keyset on (score, id). Each hit has a snippet from its best-matching section and a link to that heading.
- **Limits.** `/search` and `/api/public/search` allow 30 searches a minute per client (bursts of 10), in memory per process; past that, 429 with `Retry-After`. On a seeded 10 000-article set the p95 is about 165 ms, and that is the worst case: one query matching every article. The median is about 30 ms (`test/search.integration.test.ts`).
- The studio has its own authenticated search (`/studio?q=`): titles and slugs of the person's articles, drafts included.

Migrations are in `lib/migrations.ts` (versioned SQL under an advisory lock, recorded in `knowledge_migrations`). Never edit a shipped one: add the next.

## Courses (#358)

- **Model.** `courses` has the same two pointers as an article (draft head, published revision) over immutable `course_revisions`; each revision's `course_modules` and `course_lessons` are immutable with it. A lesson names one **article revision** (its pin), and its `lesson_id` stays the same across the course's revisions, so `/courses/:slug/lessons/:lessonId` keeps working.
- **Pinning.** A lesson is pinned to its article's current published revision when it is added, and again only by "Update to latest". Every other change carries the pin over, so a new draft, or a newer published revision, of the article never changes the published course (`lib/courses.ts`).
- **Eligibility.** A lesson whose article isn't public now (withdrawn) is hidden from guests (outline, navigation, its own page is a 404) and blocks publishing the course; the studio marks it. Publishing locks the lessons' articles while it checks them.
- **Studio.** `/studio/courses`: create, then add modules and lessons (published articles, by slug), reorder, remove, update a lesson to the latest revision, publish and withdraw. Every change names the revision the page showed, so a stale tab is refused (`course_conflict`), not merged.
- **Public pages.** `/courses`, `/courses/:slug` (outline), `/courses/:slug/lessons/:lessonId` (the pinned revision, previous/next, the outline, and the article's own URL as canonical). Learner progress is a later phase.
- **Study cards (v0.5.3).** Each course revision carries ordered flip cards (`course_cards`, migration 15: front up to 300 characters, back up to 1,000, plain text with line breaks; at most 200). Authors add, edit, reorder and remove them in the studio course page; like every course change they reach guests on publish. `/courses/:slug/cards` studies the published revision's cards: tap or Space to flip, Previous/Next (arrows, swipe), "I knew it" / "Still learning", a "To learn" round of the cards not known yet, and shuffle. Known marks are kept per course in the learner's browser (`lib/study-cards.ts`), keyed by the stable `card_id`. Three tiles above the deck: **study streak** (days in a row with a card flipped, any course, `knowledge.study-days`), **cards mastered** (X of N marked known) and **course progress** (% of lessons opened, the same browser progress as the course page). **Course cover and page (v0.5.4).** A course revision may carry a cover image (`cover_url`, `cover_alt` on `course_revisions`, migration 16): an https address on another site, checked like article images without an upload (`checkImageUrl`), set in the studio's "Cover image" form. The course page shows a header with the cover on the right, the same three tiles, the modules as a grid of cards (Module 01, title, lessons, opened), then the full outline; `/courses` shows the cover on each course card. **SVG cover (v0.6.1).** The cover can instead be SVG code pasted in the studio (`cover_svg`, migration 17, at most 100,000 characters; a CHECK keeps only one of `cover_url` / `cover_svg`). The form checks it as you type and previews it; the server checks it again with `checkCoverSvg` (`lib/media/validate.ts`): `checkSvg`'s rules (one well-formed `<svg>`, no script, event handler, foreignObject/iframe/embed/object, `javascript:` or entity declaration) plus no reference to another file (an `href`/`src` other than `#id` or an embedded raster image, a `url(…)` other than `#id`, `@import`; only decoded attribute values and `<style>` text count, so visible text is free). Line endings are normalised first, so the live check and the submitted form count alike; an undeclared `xlink:` prefix is declared on the root, and any other undeclared prefix is refused. It is shown only as a `data:` URL in an `<img>`, never as markup, and is left out of the page's Open Graph image.

## Course assessments (v0.7.1)

Every course can have an assessment (`lib/assessments.ts`, pure rules in `lib/assessment-core.ts`, migration 18). Only the course's owner or someone with `knowledge.courses.manage.any` manages it, at `/studio/courses/:id/assessment` (linked from the studio course page).

**The Assessments area (v0.7.3).** _Assessments_ is linked from Courses and the foot of every page, and is a tab in the Studio:

- `/studio/assessments` (course owners and admins): every course the person manages, with or without an assessment. Each row shows whether it is open, approved questions and drafts to review, attempts and learners, average score, pass rate and the last attempt, with **Generate** (AI), **Open / Close**, and a menu for managing questions, writing one by hand, settings, the learner view and the course. _New assessment_ picks a course and goes straight to the AI generator (`listStudioAssessments`, `setAssessmentStatusAction`, `startAssessmentAction`).
- `/studio/courses/:id/assessment` leads with _Generate questions with AI_, then the question bank (with _Write a question yourself_), then the settings.
- `/assessments` (public; taking one needs a sign-in): the assessments open now (`listAvailableAssessments`), each with where the learner stands (not taken, latest score, next attempt), the learner's results with a link to their insights, and for course builders a way into the Studio's Assessments.

- **Question bank** (`assessment_questions`, at most 300 per course): single answer (radio, exactly one correct) or multiple correct (checkboxes, at least one), 2 to 6 options, an explanation shown after submitting, the lesson it tests (or the course in general), difficulty, and an optional picture: an uploaded image, SVG code (checked with `checkCoverSvg`) or an https address. Questions are edited in place (create, edit, delete, reorder, approve); every change bumps the assessment's `version`, and a form naming an older version is refused. Only approved (`active`) questions are asked.
- **AI generation** (`lib/ai/assessment.ts`, needs `knowledge.ai.use`): Claude reads the draft course's lessons (the pinned article revisions, up to 150,000 characters; longer courses are shortened per lesson and the studio says so) and writes 3 to 30 questions with the chosen type mix, difficulty, lessons, optional SVG diagrams and a focus note. One streamed request (up to 10 minutes) under the usual token budget, logged in `ai_jobs` as `assessment`. The model's questions are checked one by one; they land as **drafts** to review. `KNOWLEDGE_AI_ASSESSMENT_MODEL` can choose a different model than the writing assistant's.
- **Settings** (`assessments`): closed or open to learners (opening needs 3 approved questions; a change leaving fewer closes it), questions per attempt (3 to 30), pass mark.
- **Attempts** (`assessment_attempts`): any signed-in person may take an open assessment of a published course at `/courses/:slug/assessment`. An attempt copies the questions it asks (with answers) when it starts: one per lesson first, then weighted towards questions the learner missed (x3) or hasn't seen (x2); options are shuffled. The browser only gets the questions without answers; the server grades (multiple correct earns partial credit: right picks minus wrong picks over the correct options). Time limit: 2 minutes a question, at least 10; an attempt left open past it is graded with no answers. The next attempt can start **3 days** after the last one was submitted (`RETAKE_DAYS`), enforced on the server. Past results never change when a question is edited or deleted.
- **Insights**: the result page shows each question with the learner's answer, the right one, the explanation and a link to the lesson; the assessment page shows mastery per module and per lesson over all attempts (each older attempt weighs 0.6 of the next newer), a "study next" list (lessons under 70%), the score trend, and splits by difficulty and type. `/assessments` lists the learner's results in every course. The studio shows, per question, how often learners get it fully right and the most chosen wrong answer.
- **Media**: an uploaded image on a question counts as a use (it isn't cleaned up or deletable), and is public only while the question is approved in an open assessment of a published course.

## Notifications (v0.7.4)

Every action's outcome pops up as a toast from the shared `@asafarim/notify` package (`packages/notify`): top right on a wide screen, along the bottom of a phone, in the OS colours for light and dark. `<Toaster />` sits once in `app/layout.tsx`. Server actions still redirect with `?done=<code>` or `?error=<code>`; `components/Notices.tsx` looks the code up in `lib/messages.ts` and renders `<FlashToast />`, which shows it once and takes the code out of the address (the `#section` hash stays), so a reload or a shared link doesn't repeat it. Errors also stay inline at the top of the page. Success toasts close after 5 seconds (paused on hover or focus); errors and warnings stay until closed. Client code can raise one directly with `notify.success("...")`.

## Learning: home, progress, goals and paths (#519)

- **Pages.** `/` asks a guest what they want to learn (search, the beginner path, project paths, courses, then the latest articles) and shows a signed-in learner the exact next lesson, the weekly goal, cards due, their courses, activity and recommendations. `/library` is the full article list (an old `/?after=…` link redirects there). `/learning` is the learner's own page, `/paths/:slug` one learning path, `/studio/paths` edits them (`knowledge.courses.manage.any`).
- **Three different things.** _Opened_: the learner's place (`lesson_progress.last_opened_at`). _Completed_: only by the "Mark complete" button (`completed_at`, the first one counts). _Assessed_: server-graded attempts. A visit never completes a lesson. Progress is counted out of the lessons public now; the history of a withdrawn one is kept.
- **Guests** keep the browser-only progress they had. It is never copied to an account: a shared computer's history may be someone else's.
- **Rules** are pure and unit-tested in `lib/learning-core.ts` (card intervals of 1, 3, 7, 14 and 30 days, streaks and weeks in the learner's own time zone, milestones, achievements). Nothing earned is stored: achievements are worked out from the rows. `lib/learning.ts` holds the SQL; every function takes the session's subject and touches only its rows.
- **Paths** (`learning_paths`, `learning_path_courses`): a path shows only its courses that are public now, and disappears when none is. Migration 19 creates the tables and seeds three paths when the courses they name are published (`lib/path-seed.ts`). Reading time is estimated from the lessons' text.
- **Rolling back** to an older version is safe without undoing migration 19: it only adds tables the old code never reads.

## Author names

Articles show the name of the person who owns them, in the byline, the RSS feed and share previews (`authors`, `lib/authors.ts`). Someone who may write (`knowledge.content.create`) sets it at `/account`; without one, the article is credited to the site. With `oidc`, the name of the account is used until the author chooses another (`authors.chosen`, migration 23). E-mail addresses are refused, and the name is never linked to or suggested from the learner username. Anyone can remove their own name, also after losing the author role.

## Usernames and rankings (#519)

- **Usernames** (`learner_profiles`, `lib/profile.ts`, set at `/account`) are optional and chosen by the learner: 3 to 24 letters, digits or underscores, unique whatever the case. They are never suggested or derived from an e-mail address, a name or an account id.
- **Course rankings** (`/courses/:slug/rankings`, `lib/rankings.ts`) show learners who chose a username **and** joined that ranking (`board_optins`, off by default, with a preview first). Everyone else is left out inside the query, before ranking and counting, so there is no gap, count or anonymous row. Removing the username withdraws every consent; with `app-auth`, a disabled or deleted account is out at once. Pages are never cached. A query returns only rank, username, score and "this is you".
- **What counts:** the best score of an attempt submitted in time on the same _edition_ of the assessment. The edition (`knowledge_assessment_edition`, stored on each attempt) is a fingerprint of the questions that can be asked now and how many are. Changing the questions, or withdrawing a lesson that has questions, starts the ranking again; changing the pass mark doesn't. Attempts from before migration 20 count only when nothing changed since they started.
- **Account ids** no longer leave the server with comments: the engagement routes answer `mine` instead of `userId`, and an address stored as a name shows as "Anonymous".
- **Rolling back** past migration 20 is safe: older code ignores the new tables and column. Attempts made meanwhile have no edition and stay out of rankings.

## Avatars

- A learner with a username can pick an avatar at `/account`: one of the drawings and colours in `lib/avatars.ts` (`learner_profiles.avatar`, migration 22). Without one, the username's first letter is shown. It appears only where the username does: rankings, class rankings and rosters.
- There is no upload, so there is nothing to moderate and no photo or address to leak. Comments keep showing the account's name without this avatar: the same drawing on both would tell who is behind a username.
- **Rolling back** past migration 22 is safe: older code ignores the column.

## Classes (#519)

- A class (`classes`, `class_members`, migration 21, `lib/classes.ts`) belongs to one course. Whoever manages the course runs its classes at `/studio/courses/:id/classes`: create one, share its ten-character code, approve or remove learners, replace the code, archive the class.
- A learner enters the code under My learning and is in the class only once approved. A username is needed to ask, so the instructor knows who it is. The roster shows usernames and membership ids, never an account id or an address, and membership is never inferred from an address.
- `/classes/:id` is for active members and the course's instructors; it is a 404 to anyone else. Its ranking has the course ranking's rules (`rankSql`) plus active membership and the member's own consent for this class, separate from the public ranking. Removal, leaving, archiving or giving up the username ends it at once.
- **Rolling back** past migration 21 is safe: older code ignores the tables.

## Run and test

```bash
pnpm dev                                   # installs and runs every app; Knowledge on http://localhost:4140
pnpm platform role grant knowledge.author dev-member
pnpm --filter @asafarim/knowledge test     # unit tests; with KNOWLEDGE_TEST_DATABASE_URL also the PostgreSQL ones
```

Guest journeys in a browser (Playwright, CI job `knowledge-e2e`): build, then run them against a throwaway `knowledge_e2e` database that `e2e/seed.ts` creates and seeds through `lib/`:

```bash
pnpm --filter @asafarim/knowledge build
KNOWLEDGE_E2E_ADMIN_URL=postgres://postgres:postgres-dev-only@127.0.0.1:55440/postgres pnpm --filter @asafarim/knowledge e2e
```

Two of those specs watch the pages themselves (#528):

- The test browser can't reach `analytics.asafarim.site` (`e2e/browser.ts`, also used by the identity suite), so a run never waits for that server or adds page views to it.
- `e2e/a11y.spec.ts` runs axe-core on the key guest and learner pages, wide in the light theme and phone-sized in the dark one. Any finding fails, except the ones listed in `KNOWN` there. The Studio isn't covered: it needs Core's permission service.
- `e2e/appearance.spec.ts` compares ten pictures with those in `e2e/appearance/`. They come from the CI runner, because another computer draws text with other fonts, and are compared only there. After an intended change of looks (or a new runner image), open the failed job's `knowledge-e2e` artifact, look at each `…-actual.png` in `test-results/`, and copy it over its namesake in `e2e/appearance/` without the `-actual`.

`KNOWLEDGE_TEST_DATABASE_URL` is an admin connection (locally `postgres://postgres:postgres-dev-only@127.0.0.1:55440/postgres`; CI sets its own). Each run creates and drops its own database.

Through the dev gateway: <http://knowledge.localhost:8080>. The address `learn.asafarim.site` in the manifest is proposed only: there is no production route, image or launcher tile yet.

**Where a sign-in comes back to** (`lib/site.ts` `signInOrigins`). Auth.js sends identity a `redirect_uri` on the origin the request arrived on, and sets the session cookie there, so Knowledge returns the browser to that same origin, but only when it is a configured one. Any other origin (a forged or unknown host) gets `KNOWLEDGE_PUBLIC_ORIGIN`, never its own. The return path is always checked (`lib/return-path.ts`).

| Where                           | Trusted origins                     | Set by                                                                          |
| ------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------- |
| Production                      | `https://asafarim.dev`              | the manifest (no variable)                                                      |
| QA                              | `https://learn.qa.asafarim.site`    | `KNOWLEDGE_PUBLIC_ORIGIN`, `deploy/compose.qa.yml`                              |
| `pnpm dev`, directly            | `http://localhost:4140` (canonical) | `KNOWLEDGE_PUBLIC_ORIGIN` in `.dev/app.env`                                     |
| `pnpm dev`, through the gateway | `http://knowledge.localhost:8080`   | `KNOWLEDGE_DEV_SIGNIN_ORIGINS` in `.dev/app.env`, ignored by a production build |
| e2e (`next start`)              | `http://localhost:4141`             | `KNOWLEDGE_PUBLIC_ORIGIN` in `playwright.config.ts`                             |

`scripts/dev/keys.mjs` writes both dev lines, and identity registers both dev callbacks. An older `.dev/app.env` gains the lines on the next `pnpm dev`.

## AI assistance (#360)

Studio authors with `knowledge.ai.use` (in `knowledge.author` and `knowledge.editor`) can ask for four **proposals**: an outline from a brief, a rewrite of the selection, a summary with title and tag ideas, and a Mermaid diagram from a description. A proposal is previewed first; the author applies it to the editor (or discards it) and saves as usual, so the AI never saves, overwrites or publishes, and an AI failure leaves the draft as it was.

- `lib/ai/provider.ts`: Anthropic's Messages API through the official SDK, `claude-opus-5-5` at effort `medium` by default, JSON answers constrained to a schema, one generation attempt per reservation (no retries or refusal fallback); each request reserves its input as counted by the token-counting endpoint (plus a 5% margin) and the operation's output limit. Off (the panel is hidden) without `KNOWLEDGE_AI_API_KEY`.
- `lib/ai/operations.ts`: the four operations, bounded inputs, author text marked as data in the prompt, answers validated into proposals (outlines through `lib/doc.ts`, diagrams through `checkMermaid`).
- `lib/ai/budget.ts`: monthly token caps for the publication (default 2 000 000) and per author (500 000), reserved before the call under row locks and settled to the reported usage.
- `ai_jobs` logs who, which operation, article, revision, outcome and tokens: never a prompt, selection or answer.

**Diagrams.** A `mermaid` node (source + text description) is edited in place with a live preview. Sources are checked (known diagram types, size limits, no `%%{init}` directives or front matter, no click/href, no HTML) and drawn in the browser with `securityLevel: "strict"`.

## Media and video (#359)

- **Storage.** Uploaded images (PNG, JPEG, GIF, WebP, up to 10 MB) and PDFs (up to 25 MB) live in one **private** bucket on an S3-compatible store on the VPS (Garage in dev and CI). `lib/media/store.ts` talks to it with SigV4 (`lib/media/sigv4.ts`, checked against AWS's worked examples). Off without `KNOWLEDGE_MEDIA_ENDPOINT`, `KNOWLEDGE_MEDIA_ACCESS_KEY` and `KNOWLEDGE_MEDIA_SECRET_KEY` (`.env.production.example`): the studio then offers no uploads.
- **Upload.** Direct and in two steps (`lib/media/assets.ts`): the studio asks for an upload (type and size checked, a pending `media_assets` row, a 10-minute presigned PUT for `uploads/<id>`), the browser sends the file to the store, then the server checks what arrived (its size, and that its first bytes are the type it claimed) and only then moves it to `assets/<id>`. Anything else is removed and the asset rejected. `uploads/` (quarantine) is never served. No SVG or HTML.
- **Who may read it.** `/media/:id` streams from the store after checking: public exactly while a public revision uses the asset (an article's published revision, or a lesson of a published course), so withdrawing makes it private again at once; otherwise only its uploader, editors, and people who may see an article that uses it; a 404 for anyone else. Served with the checked type, `nosniff`, a sandboxing CSP, and files as downloads.
- **In articles.** `image` (alt text required, optional caption), `attachment` (a label) and `video` nodes (`lib/doc.ts`). A revision may only use ready assets its author may use, of the right kind (`media_unavailable` otherwise); `content_revision_media` records them with the revision. A video is a provider (YouTube, Vimeo) and a validated id, never a URL or HTML; the reader sees a placeholder and the player (youtube-nocookie.com, Vimeo with `dnt`) loads only when they press play. Any other node type, an iframe or embed included, is refused.
- **Cleanup.** Hourly: unfinished or rejected uploads after a day, and ready assets no revision and no autosave has used after a week. `/studio/media` lists your uploads and deletes the unused ones.
- **Local store.** `docker compose -f compose.dev.yml --profile media up -d` starts [Garage](https://garagehq.deuxfleurs.fr/) on 127.0.0.1:59000; its `garage-init` step (`scripts/dev/garage/init.sh`) creates the `knowledge-media` bucket and the dev key, and lets a local browser upload (CORS). Put `KNOWLEDGE_MEDIA_ENDPOINT=http://127.0.0.1:59000`, and the `GARAGE_KEY_ID` and `GARAGE_SECRET_KEY` from `compose.dev.yml` as `KNOWLEDGE_MEDIA_ACCESS_KEY` and `KNOWLEDGE_MEDIA_SECRET_KEY`, in `.dev/knowledge.env`. `KNOWLEDGE_TEST_S3_URL=http://<key id>:<secret>@127.0.0.1:59000` runs the store's own tests against it. (MinIO no longer publishes its images on Docker Hub.)
- **Production** needs, once: an S3-compatible service next to `os-knowledge` with a bucket and an access key for it only, a public host for uploads (e.g. `media.learn.asafarim.site` proxied to it, with CORS allowing `https://learn.asafarim.site`), and the `KNOWLEDGE_MEDIA_*` values in `.env.production.age`. Until then uploads stay off.

## Not in Phase 0

Events, scheduling, author profiles, SEO/RSS/LinkedIn, translations, production deployment. Each has its own issue.
