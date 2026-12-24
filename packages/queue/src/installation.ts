import { readdirSync, readFileSync } from 'node:fs';
import { ConfigurationError, InstallationError } from './errors.js';
import type { SqlExecutor } from './executor.js';

/** Version of the queue schema this copy of the library works with. */
export const SCHEMA_VERSION = 1;

// Resolves to the sql/ directory of the package both from src/ and from the flat dist/.
const SQL_DIRECTORY = new URL('../sql/', import.meta.url);
const MIGRATION_FILE = /^(\d+)_.*\.sql$/;

/**
 * The SQL that takes the schema from version `from` (exclusive) to version `to`, to be
 * added to the application's own migrations.
 */
export function migrationSql(from = 0, to = SCHEMA_VERSION): string {
  const isVersion = (value: number) =>
    Number.isInteger(value) && value >= 0 && value <= SCHEMA_VERSION;
  if (!isVersion(from) || !isVersion(to) || from > to) {
    throw new ConfigurationError(
      `Cannot print the SQL from version ${from} to ${to}: both must be between 0 and ` +
        `${SCHEMA_VERSION}, and the first one cannot be greater than the second.`,
    );
  }
  return readdirSync(SQL_DIRECTORY)
    .map((file) => ({ file, version: Number(MIGRATION_FILE.exec(file)?.[1]) }))
    .filter(({ version }) => version > from && version <= to)
    .sort((a, b) => a.version - b.version)
    .map(({ file }) => readFileSync(new URL(file, SQL_DIRECTORY), 'utf8'))
    .join('\n');
}

// One row for each privilege the worker needs on each object. Only the catalogs are read,
// which any role may do, so this works however little the role has been granted.
//
// `hidden` covers row level security. When it is active for the role, rows are visible
// only through policies, and a role that sees none gets no error: the worker would just
// look idle. A policy is accepted when it applies to the role and its condition is the
// constant true, with no restrictive policy narrowing it.
const ACCESS_SQL = `
  WITH needed (relation, privilege, command) AS (
    VALUES
      ('meta', 'SELECT', 'r'),
      ('jobs', 'SELECT', 'r'),
      ('jobs', 'INSERT', 'a'),
      ('jobs', 'UPDATE', 'w'),
      ('jobs', 'DELETE', 'd'),
      ('schedules', 'SELECT', 'r'),
      ('schedules', 'INSERT', 'a'),
      ('schedules', 'UPDATE', 'w')
  )
  SELECT
    current_user::text AS role,
    needed.relation,
    needed.privilege,
    c.oid IS NOT NULL AS present,
    coalesce(has_schema_privilege(n.oid, 'USAGE'), false) AS usage,
    coalesce(has_table_privilege(c.oid, needed.privilege), false) AS granted,
    coalesce(row_security_active(c.oid), false) AND NOT (
      EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = c.oid
          AND p.polcmd::text IN ('*', needed.command)
          AND EXISTS (
            SELECT 1 FROM unnest(p.polroles) AS r (id)
            WHERE CASE WHEN r.id = 0 THEN true ELSE pg_has_role(r.id, 'USAGE') END
          )
          AND (needed.command = 'a' OR pg_get_expr(p.polqual, p.polrelid) = 'true')
          AND (
            needed.command IN ('r', 'd')
            OR pg_get_expr(coalesce(p.polwithcheck, p.polqual), p.polrelid) = 'true'
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = c.oid
          AND NOT p.polpermissive
          AND p.polcmd::text IN ('*', needed.command)
          AND EXISTS (
            SELECT 1 FROM unnest(p.polroles) AS r (id)
            WHERE CASE WHEN r.id = 0 THEN true ELSE pg_has_role(r.id, 'USAGE') END
          )
      )
    ) AS hidden
  FROM needed
  LEFT JOIN pg_namespace n ON n.nspname = 'queue'
  LEFT JOIN pg_class c
    ON c.relnamespace = n.oid AND c.relname = needed.relation AND c.relkind IN ('r', 'p')
`;

// `granted` is NULL when the function does not exist.
const FUNCTIONS_SQL = `
  SELECT needed.name, bool_and(has_function_privilege(p.oid, 'EXECUTE')) AS granted
  FROM (VALUES ('claim'), ('enqueue'), ('retry_job')) AS needed (name)
  LEFT JOIN pg_namespace n ON n.nspname = 'queue'
  LEFT JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = needed.name
  GROUP BY needed.name
  ORDER BY needed.name
`;

interface AccessRow {
  role: string;
  relation: string;
  privilege: string;
  present: boolean;
  usage: boolean;
  granted: boolean;
  hidden: boolean;
}

interface FunctionRow {
  name: string;
  granted: boolean | null;
}

const APPLY = 'to your migrations and apply them';

function incomplete(object: string): InstallationError {
  return new InstallationError(
    `The queue installation is incomplete: ${object} does not exist. ` +
      `Add the SQL printed by \`recado sql\` ${APPLY}.`,
  );
}

function assertAccess(rows: AccessRow[], functions: FunctionRow[]): void {
  const role = rows[0]?.role;
  const missing = rows
    .filter((row) => !row.granted)
    .map((row) => `${row.privilege} on queue.${row.relation}`);
  if (rows.some((row) => !row.usage)) {
    missing.unshift('USAGE on schema queue');
  }
  for (const { name, granted } of functions) {
    if (granted === false) missing.push(`EXECUTE on queue.${name}`);
  }
  if (missing.length > 0) {
    throw new InstallationError(
      `Role "${role}" is missing privileges on the queue: ${missing.join(', ')}. ` +
        'Connect as the role that owns the tables, or grant them with sql/separate-role.sql ' +
        'from the recado package.',
    );
  }

  const hidden = rows.filter((row) => row.hidden).map((row) => `queue.${row.relation}`);
  if (hidden.length > 0) {
    throw new InstallationError(
      `Row level security hides rows of ${[...new Set(hidden)].join(', ')} from role "${role}": ` +
        'the worker would find no work and report no error. Connect as the role that owns ' +
        'the tables, or add the policies in sql/separate-role.sql from the recado package.',
    );
  }
}

/**
 * Throws an `InstallationError` that says what to do unless the schema is installed at
 * the version of this library and the current role can work with it. Changes nothing.
 */
export async function checkInstallation(db: SqlExecutor): Promise<void> {
  const { rows } = await db.query<AccessRow>(ACCESS_SQL);
  const { rows: functions } = await db.query<FunctionRow>(FUNCTIONS_SQL);

  const meta = rows.filter((row) => row.relation === 'meta');
  if (meta.some((row) => !row.present)) {
    throw new InstallationError(
      `The queue schema is not installed. Add the SQL printed by \`recado sql\` ${APPLY}.`,
    );
  }
  // The version can only be trusted, or read at all, with access to its table.
  if (meta.some((row) => !row.usage || !row.granted || row.hidden)) {
    assertAccess(
      rows.filter((row) => row.present),
      functions,
    );
  }

  // Checked before the other objects: an older version may simply not have them yet.
  const version = (await db.query<{ version: number }>('SELECT version FROM queue.meta')).rows[0]
    ?.version;
  if (version === undefined) {
    throw incomplete('the recorded schema version');
  }
  if (version < SCHEMA_VERSION) {
    throw new InstallationError(
      `The queue schema is at version ${version} and this version of recado needs version ` +
        `${SCHEMA_VERSION}. Add the SQL printed by \`recado sql --from ${version}\` ${APPLY}.`,
    );
  }
  if (version > SCHEMA_VERSION) {
    throw new InstallationError(
      `The queue schema is at version ${version}, newer than the version ${SCHEMA_VERSION} ` +
        'this copy of recado knows. Upgrade recado.',
    );
  }

  const absent = rows.find((row) => !row.present);
  if (absent) {
    throw incomplete(`table queue.${absent.relation}`);
  }
  const missing = functions.find(({ granted }) => granted === null);
  if (missing) {
    throw incomplete(`function queue.${missing.name}`);
  }
  assertAccess(rows, functions);
}
