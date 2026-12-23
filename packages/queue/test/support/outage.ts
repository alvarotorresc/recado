// Takes the shared database down and brings it back. Torture mode only: in the regular
// suite other files would be using it at the same time.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inject } from 'vitest';
import { canConnect, connectionString, SUPERUSER } from './stack.js';
import { waitFor } from './wait.js';

const run = promisify(execFile);

async function docker(...args: string[]): Promise<void> {
  if (!inject('torture')) {
    throw new Error('The shared database can only be stopped in torture mode');
  }
  await run('docker', [...args, inject('stack').postgresContainerId]);
}

/** `kill` sends SIGKILL, as in a crash; otherwise Postgres shuts down on its own. */
export async function stopDatabase({ kill = false } = {}): Promise<void> {
  await (kill ? docker('kill') : docker('stop'));
}

/** Resolves once Postgres accepts connections again, directly and through PgBouncer. */
export async function startDatabase(): Promise<void> {
  await docker('start');
  for (const mode of ['direct', 'pooled'] as const) {
    const url = connectionString(inject('stack'), 'postgres', SUPERUSER, mode);
    await waitFor(() => canConnect(url), { timeoutMs: 60_000, message: `Postgres (${mode})` });
  }
}
