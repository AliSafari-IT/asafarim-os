/**
 * Wait at startup for a database that can't be reached yet (#517). After a server reboot Docker starts every container
 * at once, so Knowledge can be up before os-postgres resolves or accepts connections. Next.js keeps a failed
 * `register()` for the life of the process: one early miss would then answer 500 until somebody restarts the container.
 */
const UNREACHABLE = new Set([
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  // Postgres itself: shutting down (admin, crash), and still starting up.
  "57P01",
  "57P02",
  "57P03",
]);

/** The database isn't there yet, as opposed to refusing us (a wrong password, a failed migration). */
export function isUnreachable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  if (typeof code === "string") return UNREACHABLE.has(code);
  // pg gives a connection closed during the handshake no code.
  return err.message.startsWith("Connection terminated");
}

const MAX_DELAY_MS = 5_000;

/** Run `connect` until it succeeds, for as long as the database is unreachable. Any other error is thrown at once. */
export async function waitForDatabase<T>(
  connect: () => Promise<T>,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connect();
    } catch (err) {
      if (!isUnreachable(err)) throw err;
      const retryInMs = Math.min(500 * 2 ** (attempt - 1), MAX_DELAY_MS);
      console.warn(
        JSON.stringify({
          app: "knowledge",
          level: "warn",
          msg: "db.startup_wait",
          attempt,
          retryInMs,
          error: (err as Error).message,
        }),
      );
      await sleep(retryInMs);
    }
  }
}
