import type pg from "pg";

/** Run `fn` in one transaction on one connection: everything it writes is kept, or nothing is. */
export async function inTransaction<T>(
  pool: Pick<pg.Pool, "connect">,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
