/** The slice of `pg` the package uses: a `pg.Pool` fits, and so does a fake in tests. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface MigrationClient extends Queryable {
  release(): void;
}

/** A `pg.Pool`: writes need one connection for their transaction. */
export interface MigrationPool {
  connect(): Promise<MigrationClient>;
}

export type PoolLike = Queryable & MigrationPool;

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** `"schema"."table"`, or `"table"`; refuses anything but a plain lower-case identifier. */
export function qualify(schema: string | undefined, table: string): string {
  for (const part of [schema, table]) {
    if (part !== undefined && !IDENT.test(part)) throw new Error(`email-templates: bad SQL identifier "${part}"`);
  }
  return schema ? `"${schema}"."${table}"` : `"${table}"`;
}

export async function inTransaction<T>(db: MigrationPool, work: (tx: Queryable) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    const result = await work(tx);
    await tx.query("COMMIT");
    return result;
  } catch (err) {
    await tx.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}
