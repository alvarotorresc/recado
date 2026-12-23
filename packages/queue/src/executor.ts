/**
 * The minimum the library needs to talk to Postgres. Pass the executor of an open
 * transaction to make a job part of it.
 */
export interface SqlExecutor {
  query<Row extends object>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number }>;
}

/** Structural shape of a `pg` Pool, PoolClient or Client. */
export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

export function fromPg(client: PgQueryable): SqlExecutor {
  return {
    async query<Row extends object>(sql: string, params: readonly unknown[] = []) {
      const result = await client.query(sql, [...params]);
      return { rows: result.rows as Row[], rowCount: result.rowCount ?? result.rows.length };
    },
  };
}
