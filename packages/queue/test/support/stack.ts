// One Postgres and one PgBouncer in transaction mode. Free of test-runner imports, so it
// can also be used by scripts that need their own throwaway database.
import { createServer } from 'node:net';
import { GenericContainer, Network, Wait } from 'testcontainers';
import pg from 'pg';
import { waitFor } from './wait.js';

const POSTGRES_IMAGE = process.env.POSTGRES_IMAGE ?? 'postgres:16-alpine';
const PGBOUNCER_IMAGE = process.env.PGBOUNCER_IMAGE ?? 'edoburu/pgbouncer:v1.26.2-p0';

export const SUPERUSER = { user: 'postgres', password: 'postgres' };
/** Owner of the queue tables in every test database. Not a superuser. */
export const APP_ROLE = { user: 'app', password: 'app' };

export interface StackInfo {
  host: string;
  postgresPort: number;
  pgbouncerPort: number;
  postgresContainerId: string;
}

export interface Stack extends StackInfo {
  stop: () => Promise<void>;
}

export function connectionString(
  info: StackInfo,
  database: string,
  { user, password }: { user: string; password: string },
  mode: 'direct' | 'pooled',
): string {
  const port = mode === 'direct' ? info.postgresPort : info.pgbouncerPort;
  return `postgresql://${user}:${password}@${info.host}:${port}/${database}`;
}

// Prepared statements are off, as in a transaction pooler that does not support them.
const PGBOUNCER_INI = `
[databases]
* = host=postgres port=5432

[pgbouncer]
listen_addr = *
listen_port = 5432
unix_socket_dir =
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
auth_user = ${SUPERUSER.user}
auth_dbname = postgres
pool_mode = transaction
max_prepared_statements = 0
max_client_conn = 1000
default_pool_size = 10
server_idle_timeout = 5
server_login_retry = 1
ignore_startup_parameters = extra_float_digits
`;

// A fixed host port survives a database restart; a random mapping would change.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Could not find a free port'));
      });
    });
  });
}

export async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } finally {
    await client.end().catch(() => {});
  }
}

export async function startStack(): Promise<Stack> {
  const network = await new Network().start();
  const postgres = await new GenericContainer(POSTGRES_IMAGE)
    .withNetwork(network)
    .withNetworkAliases('postgres')
    .withEnvironment({ POSTGRES_PASSWORD: SUPERUSER.password })
    .withCommand(['postgres', '-c', 'max_connections=300'])
    .withExposedPorts({ container: 5432, host: await freePort() })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();

  const pgbouncer = await new GenericContainer(PGBOUNCER_IMAGE)
    .withNetwork(network)
    .withCopyContentToContainer([
      { content: PGBOUNCER_INI, target: '/etc/pgbouncer/pgbouncer.ini', mode: 0o644 },
      {
        content: `"${SUPERUSER.user}" "${SUPERUSER.password}"\n`,
        target: '/etc/pgbouncer/userlist.txt',
        mode: 0o644,
      },
    ])
    .withExposedPorts(5432)
    .start();

  const info: StackInfo = {
    host: postgres.getHost(),
    postgresPort: postgres.getMappedPort(5432),
    pgbouncerPort: pgbouncer.getMappedPort(5432),
    postgresContainerId: postgres.getId(),
  };
  const stop = async () => {
    await pgbouncer.stop();
    await postgres.stop();
    await network.stop();
  };

  try {
    const admin = connectionString(info, 'postgres', SUPERUSER, 'direct');
    await waitFor(() => canConnect(admin), { timeoutMs: 30_000, message: 'Postgres' });
    const client = new pg.Client({ connectionString: admin });
    await client.connect();
    await client.query(`CREATE ROLE ${APP_ROLE.user} LOGIN PASSWORD '${APP_ROLE.password}'`);
    await client.end();
    await waitFor(() => canConnect(connectionString(info, 'postgres', APP_ROLE, 'pooled')), {
      timeoutMs: 30_000,
      message: 'PgBouncer',
    });
  } catch (error) {
    await stop();
    throw error;
  }

  return { ...info, stop };
}
