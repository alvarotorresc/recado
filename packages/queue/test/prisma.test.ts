import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { checkInstallation } from '../src/installation.js';
import { defineJob } from '../src/job.js';
import { fromPrisma, type PrismaLike } from '../src/prisma.js';
import { describeBothModes, waitFor } from './support/index.js';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** What these tests use of the generated client, whose types only exist once generated. */
interface Transaction extends PrismaLike {
  notice: { create: (args: { data: { text: string } }) => Promise<{ id: number }> };
}
interface Client extends Transaction {
  $transaction: <T>(
    work: (tx: Transaction) => Promise<T>,
    options?: { isolationLevel?: 'Serializable' },
  ) => Promise<T>;
  $disconnect: () => Promise<void>;
}
type ClientConstructor = new (options: { datasourceUrl: string }) => Client;

let PrismaClient: ClientConstructor;

beforeAll(async () => {
  await run(
    process.execPath,
    [
      require.resolve('prisma/build/index.js'),
      'generate',
      '--schema',
      path('prisma/schema.prisma'),
    ],
    {
      cwd: path('../'),
      // No update checks or usage reports from a test run.
      env: { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    },
  );
  ({ PrismaClient } = require(path('.generated/prisma/index.js')) as {
    PrismaClient: ClientConstructor;
  });
}, 120_000);

const notice = defineJob<{ noticeId: string }>('notice.send', { maxAttempts: 3 });

/** A promise that the test settles when it wants. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('fromPrisma types', () => {
  it('should accept the real client and transaction when type checked', async () => {
    await mkdir(path('.generated/types'), { recursive: true });
    await writeFile(
      path('.generated/types/usage.ts'),
      `
        import { fromPrisma } from '../../../src/prisma.js';
        import { PrismaClient } from '../prisma/index.js';

        const prisma = new PrismaClient();
        fromPrisma(prisma);
        void prisma.$transaction(async (tx) => fromPrisma(tx));
        void prisma.$extends({}).$transaction(async (tx) => fromPrisma(tx));
      `,
    );
    await writeFile(
      path('.generated/types/tsconfig.json'),
      JSON.stringify({ extends: '../../../tsconfig.json', include: ['usage.ts'], exclude: [] }),
    );

    const compiling = run(process.execPath, [
      require.resolve('typescript/bin/tsc'),
      '-p',
      path('.generated/types/tsconfig.json'),
    ]).catch((error: { stdout: string }) => Promise.reject(new Error(error.stdout)));

    await expect(compiling).resolves.toBeDefined();
  });
});

describeBothModes('fromPrisma', (ctx) => {
  let prisma: Client;

  const connect = () => {
    const url = new URL(ctx.connectionString);
    url.searchParams.set('connection_limit', '5');
    if (ctx.mode === 'pooled') {
      // Tells Prisma not to count on prepared statements surviving between transactions.
      url.searchParams.set('pgbouncer', 'true');
    }
    return new PrismaClient({ datasourceUrl: url.href });
  };

  const rowsOf = async (sql: string) =>
    (await ctx.adminPool.query<Record<string, unknown>>(sql)).rows;
  const jobs = () =>
    rowsOf('SELECT id::text, name, payload, run_at, max_attempts, dedupe_key FROM queue.jobs');
  const notices = () => rowsOf('SELECT text FROM notices');

  beforeAll(async () => {
    await ctx.pool.query('CREATE TABLE notices (id serial PRIMARY KEY, text text NOT NULL)');
    prisma = connect();
  });

  beforeEach(async () => {
    await ctx.adminPool.query('TRUNCATE notices');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('should commit the job with the application data inside $transaction', async () => {
    const payload = { noticeId: `O'Brien "x" \\ ñ 🎉` };

    const result = await prisma.$transaction(async (tx) => {
      await tx.notice.create({ data: { text: 'hello' } });
      const enqueued = await enqueue(fromPrisma(tx), notice, payload);
      // Not visible from outside until the transaction commits.
      expect(await jobs()).toEqual([]);
      return enqueued;
    });

    const stored = await jobs();
    expect(stored).toMatchObject([{ name: 'notice.send', payload, max_attempts: 3 }]);
    expect(result).toEqual({ status: 'enqueued', id: stored[0]?.id });
    expect(stored[0]?.id).toMatch(/^\d+$/);
    expect(await notices()).toEqual([{ text: 'hello' }]);
  });

  it('should leave neither job nor data when the transaction is rolled back', async () => {
    const failing = prisma.$transaction(async (tx) => {
      await tx.notice.create({ data: { text: 'hello' } });
      await enqueue(fromPrisma(tx), notice, { noticeId: 'a' });
      throw new Error('change of plans');
    });

    await expect(failing).rejects.toThrow('change of plans');
    expect(await jobs()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it('should deduplicate without breaking the transaction when the key is taken', async () => {
    await enqueue(fromPrisma(prisma), notice, { noticeId: 'a' }, { dedupeKey: 'k' });

    const repeated = await prisma.$transaction(async (tx) => {
      const result = await enqueue(fromPrisma(tx), notice, { noticeId: 'b' }, { dedupeKey: 'k' });
      await tx.notice.create({ data: { text: 'still alive' } });
      return result;
    });

    expect(repeated).toEqual({ status: 'deduplicated' });
    expect(await jobs()).toMatchObject([{ payload: { noticeId: 'a' }, dedupe_key: 'k' }]);
    expect(await notices()).toEqual([{ text: 'still alive' }]);
  });

  it('should store the exact instant when runAt is given', async () => {
    const runAt = new Date('2031-03-30T01:30:00.123Z');

    await prisma.$transaction((tx) =>
      enqueue(fromPrisma(tx), notice, { noticeId: 'a' }, { runAt }),
    );

    expect(await jobs()).toMatchObject([{ run_at: runAt }]);
  });

  it('should work inside a Serializable transaction', async () => {
    const result = await prisma.$transaction(
      async (tx) => {
        const db = fromPrisma(tx);
        const { rows } = await db.query<{ level: string }>(
          `SELECT current_setting('transaction_isolation') AS level`,
        );
        expect(rows).toEqual([{ level: 'serializable' }]);
        return enqueue(db, notice, { noticeId: 'a' }, { dedupeKey: 'k' });
      },
      { isolationLevel: 'Serializable' },
    );

    expect(result.status).toBe('enqueued');
    expect(await jobs()).toHaveLength(1);
  });

  it('should fail one of two Serializable transactions that use the same key', async () => {
    const commit = gate();
    const secondReady = gate();
    const firstEnqueued = gate();
    const serializable = { isolationLevel: 'Serializable' } as const;

    const first = prisma.$transaction(async (tx) => {
      await secondReady.promise;
      await enqueue(fromPrisma(tx), notice, { noticeId: 'a' }, { dedupeKey: 'k' });
      firstEnqueued.open();
      await commit.promise;
    }, serializable);
    const second = prisma
      .$transaction(async (tx) => {
        // Takes its snapshot before the first transaction writes.
        await fromPrisma(tx).query('SELECT count(*)::int AS count FROM queue.jobs');
        secondReady.open();
        await firstEnqueued.promise;
        await enqueue(fromPrisma(tx), notice, { noticeId: 'b' }, { dedupeKey: 'k' });
      }, serializable)
      .then(
        () => 'committed',
        (error: { meta?: { code?: string } }) => error.meta?.code,
      );

    await waitFor(
      async () => {
        const { rows } = await ctx.adminPool.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return rows.length > 0;
      },
      { message: 'the second transaction to block on the first' },
    );
    commit.open();

    await first;
    // serialization_failure: an ordinary error the application already retries.
    expect(await second).toBe('40001');
    expect(await jobs()).toMatchObject([{ payload: { noticeId: 'a' } }]);
  });

  it('should report as many rows as the query returns', async () => {
    const result = await fromPrisma(prisma).query('SELECT 1 AS n UNION ALL SELECT 2');

    expect(result).toEqual({ rows: [{ n: 1 }, { n: 2 }], rowCount: 2 });
  });

  it('should be usable to check the installation', async () => {
    await expect(checkInstallation(fromPrisma(prisma))).resolves.toBeUndefined();
  });

  it('should keep working when several clients share the server connections', async () => {
    const other = connect();
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          (index % 2 ? other : prisma).$transaction((tx) =>
            enqueue(fromPrisma(tx), notice, { noticeId: `${index}` }),
          ),
        ),
      );

      expect(new Set(results.map((result) => result.status))).toEqual(new Set(['enqueued']));
      expect(await jobs()).toHaveLength(40);
    } finally {
      await other.$disconnect();
    }
  });
});
