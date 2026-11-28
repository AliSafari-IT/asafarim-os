import { describe, expect, it } from "vitest";
import { createNotifyStore, DEFAULT_DURATION_MS, flashFromParams } from "../src/index.ts";

describe("the notification store", () => {
  it("shows notifications in order and tells subscribers", () => {
    const store = createNotifyStore();
    const seen: number[] = [];
    store.subscribe((v) => seen.push(v.length));
    store.success("Saved.");
    store.error("Couldn't save.", { description: "Try again." });
    expect(store.visible().map((n) => [n.variant, n.message, n.description])).toEqual([
      ["success", "Saved.", undefined],
      ["error", "Couldn't save.", "Try again."],
    ]);
    expect(seen).toEqual([0, 1, 2]);
  });

  it("success and info close by themselves; warnings and errors stay until closed", () => {
    const store = createNotifyStore();
    store.success("a");
    store.info("b");
    store.warning("c");
    store.error("d");
    store.success("e", { durationMs: 0 });
    expect(store.visible().map((n) => n.durationMs)).toEqual([DEFAULT_DURATION_MS, DEFAULT_DURATION_MS, 0, 0]);
  });

  it("keeps at most maxVisible on screen, queues the rest, and moves the queue up on dismiss", () => {
    const store = createNotifyStore({ maxVisible: 2 });
    const a = store.info("a");
    store.info("b");
    store.info("c");
    expect(store.visible().map((n) => n.message)).toEqual(["a", "b"]);
    store.dismiss(a);
    expect(store.visible().map((n) => n.message)).toEqual(["b", "c"]);
    store.clear();
    expect(store.visible()).toEqual([]);
  });

  it("a dedupe key replaces the notification in place instead of stacking another", () => {
    const store = createNotifyStore();
    const first = store.success("Saved.", { dedupeKey: "save" });
    store.info("other");
    const second = store.success("Saved again.", { dedupeKey: "save" });
    expect(second).not.toBe(first);
    expect(store.visible().map((n) => n.message)).toEqual(["Saved again.", "other"]);
  });

  it("a dedupe key keeps a queued notification's place, and lowering the limit queues the overflow first", () => {
    const store = createNotifyStore({ maxVisible: 1 });
    const a = store.info("a");
    store.info("b", { dedupeKey: "k" });
    store.info("c");
    store.info("b2", { dedupeKey: "k" });
    store.dismiss(a);
    expect(store.visible().map((n) => n.message)).toEqual(["b2"]);

    const wide = createNotifyStore({ maxVisible: 4 });
    for (const m of ["1", "2", "3", "4", "5"]) wide.info(m);
    wide.setMaxVisible(2);
    expect(wide.visible().map((n) => n.message)).toEqual(["1", "2"]);
    wide.setMaxVisible(4);
    expect(wide.visible().map((n) => n.message)).toEqual(["1", "2", "3", "4"]);
  });

  it("clips very long text, and dismissing an unknown id changes nothing", () => {
    const store = createNotifyStore();
    let calls = 0;
    store.subscribe(() => calls++);
    store.info("x".repeat(1000));
    expect(store.visible()[0]!.message.length).toBe(300);
    store.dismiss("nope");
    expect(calls).toBe(2);
  });
});

describe("flashFromParams", () => {
  const messages = { done: { saved: "Saved." }, error: { conflict: "Someone else changed it." } };

  it("maps ?done= and ?error= codes to the app's own messages", () => {
    expect(flashFromParams({ done: "saved" }, messages)).toEqual([
      { variant: "success", message: "Saved.", key: "done:saved" },
    ]);
    expect(flashFromParams({ error: "conflict", done: "saved" }, messages).map((f) => f.variant)).toEqual([
      "error",
      "success",
    ]);
  });

  it("ignores unknown codes and inherited keys: the query's text is never shown", () => {
    expect(flashFromParams({ done: "<b>hi</b>", error: "toString" }, messages)).toEqual([]);
    expect(flashFromParams({}, messages)).toEqual([]);
  });
});
