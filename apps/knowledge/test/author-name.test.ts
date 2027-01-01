import { beforeEach, describe, expect, it, vi } from "vitest";
import { removeAuthorNameAction, saveAuthorNameAction } from "../app/account/profile-actions";
import { checkAuthorName } from "../lib/authors";
import { db } from "../lib/db";
import { gate } from "../lib/gate";
import { learnerGate } from "../lib/learner";
import { DONE, ERRORS } from "../lib/messages";

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("../lib/db", () => ({ db: vi.fn() }));
vi.mock("../lib/gate", () => ({ gate: vi.fn() }));
vi.mock("../lib/learner", () => ({ learnerGate: vi.fn() }));

const query = vi.fn();
const form = (name: string, extra: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ name, ...extra })) f.set(k, v);
  return f;
};

beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue({ rows: [] });
  vi.mocked(db).mockResolvedValue({ query } as unknown as Awaited<ReturnType<typeof db>>);
});

describe("a typed author name", () => {
  it("keeps real names, tidied", () => {
    for (const name of ["Ali Safari", "Zoë O'Neil-Ng", "علی صفری", "李小龙", "n".repeat(80)])
      expect(checkAuthorName(`  ${name} `)).toEqual({ ok: true, name });
  });

  it("says what is wrong instead of shortening or ignoring it", () => {
    const bad = {
      author_name_email: ["ali@example.com", "Ali @ home", "ali\uff20example.com"],
      author_name_empty: ["", "   ", "\u200b\u202e", null],
      author_name_long: ["n".repeat(81)],
      author_name_invalid: ["123", "---"],
    };
    for (const [error, values] of Object.entries(bad)) {
      expect(ERRORS[error]).toBeTruthy();
      for (const v of values) expect(checkAuthorName(v), String(v)).toEqual({ ok: false, error });
    }
  });
});

describe("author name actions", () => {
  it("refuse a learner, a guest and an unknown permission without writing", async () => {
    for (const [status, body, code] of [
      [403, "forbidden", "author_name_forbidden"],
      [401, "unauthenticated", "learning_unauthenticated"],
      [503, "permissions_unavailable", "permissions_unavailable"],
      [503, "app_inactive", "app_inactive"],
    ] as const) {
      vi.mocked(gate).mockResolvedValue({ ok: false, status, body: { error: body, message: "" } });
      await expect(saveAuthorNameAction(form("Lena Learner"))).rejects.toThrow(
        `redirect /account?error=${code}#author`,
      );
      expect(ERRORS[code]).toBeTruthy();
    }
    expect(gate).toHaveBeenCalledWith("knowledge.content.create");
    expect(query).not.toHaveBeenCalled();
  });

  it("save for the signed-in author, whatever subject the form names", async () => {
    vi.mocked(gate).mockResolvedValue({ ok: true, subject: "writer", roles: [], permissions: [] });
    await expect(saveAuthorNameAction(form("Ada Writer", { subject: "someone-else" }))).rejects.toThrow(
      "redirect /account?done=author_name_saved#author",
    );
    expect(query.mock.calls.map((c) => c[1])).toEqual([["writer", "Ada Writer"]]);
    expect(DONE.author_name_saved).toBeTruthy();
  });

  it("let a former author take their name off", async () => {
    vi.mocked(learnerGate).mockResolvedValue({ ok: true, subject: "former" });
    await expect(removeAuthorNameAction()).rejects.toThrow("redirect /account?done=author_name_removed#author");
    expect(gate).not.toHaveBeenCalled();
    expect(query.mock.calls.map((c) => c[1])).toEqual([["former"]]);
    expect(DONE.author_name_removed).toBeTruthy();
  });
});
