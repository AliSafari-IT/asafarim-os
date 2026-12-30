import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isUnreachable, waitForDatabase } from "../lib/db-wait";

const coded = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe("isUnreachable", () => {
  it.each(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "57P03"])("%s: not there yet", (code) => {
    expect(isUnreachable(coded(code))).toBe(true);
  });
  it("a connection closed during the handshake: not there yet", () => {
    expect(isUnreachable(new Error("Connection terminated unexpectedly"))).toBe(true);
  });
  // Wrong password, no such database, a broken migration, and a plain error.
  it.each([coded("28P01"), coded("3D000"), coded("42601"), new Error("DATABASE_URL is not set"), "text"])(
    "%s: a real failure",
    (err) => {
      expect(isUnreachable(err)).toBe(false);
    },
  );
});

describe("waitForDatabase", () => {
  it("retries with a capped delay until the database answers", async () => {
    let calls = 0;
    const delays: number[] = [];
    const result = await waitForDatabase(
      async () => {
        if (++calls <= 6) throw coded(calls < 4 ? "EAI_AGAIN" : "57P03");
        return "pool";
      },
      async (ms) => delays.push(ms),
    );
    expect(result).toBe("pool");
    expect(delays).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });

  it("throws any other error at once", async () => {
    const sleep = vi.fn(async () => {});
    const connect = vi.fn(async () => Promise.reject(coded("28P01")));
    await expect(waitForDatabase(connect, sleep)).rejects.toMatchObject({ code: "28P01" });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
