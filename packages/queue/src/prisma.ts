import type { SqlExecutor } from './executor.js';

/**
 * Structural shape of a Prisma client or of the client of an interactive transaction.
 * The library does not import Prisma, so it does not depend on its version.
 */
export interface PrismaLike {
  $queryRawUnsafe(query: string, ...values: unknown[]): PromiseLike<unknown>;
}

/** Pass the client of a `$transaction` to make a job part of that transaction. */
export function fromPrisma(tx: PrismaLike): SqlExecutor {
  return {
    async query<Row extends object>(sql: string, params: readonly unknown[] = []) {
      // "Unsafe" refers to the text of the query, which the library writes itself.
      // The values travel as parameters.
      const rows = (await tx.$queryRawUnsafe(sql, ...params)) as Row[];
      return { rows, rowCount: rows.length };
    },
  };
}
