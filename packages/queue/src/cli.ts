#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { migrationSql, SCHEMA_VERSION } from './installation.js';

const USAGE = `Usage: recado sql [--from N] [--to N]

Prints the SQL of the queue schema, to be added to your own migrations.

Options:
  --from N   schema version you already have; 0 by default
  --to N     schema version to reach; ${SCHEMA_VERSION} by default
  --help     show this help
  --version  show the version of recado
`;

function packageVersion(): string {
  const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return (JSON.parse(manifest) as { version: string }).version;
}

function toVersion(option: string, value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`${option} expects a schema version number, not "${value}".`);
  }
  return Number(value);
}

/** Returns what goes to standard output. */
function run(args: string[]): string {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      help: { type: 'boolean' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) {
    return USAGE;
  }
  if (values.version) {
    return `${packageVersion()}\n`;
  }
  if (positionals.length !== 1 || positionals[0] !== 'sql') {
    throw new Error(
      positionals.length === 0 ? 'Missing command.' : `Unknown command "${positionals.join(' ')}".`,
    );
  }
  return migrationSql(toVersion('--from', values.from), toVersion('--to', values.to));
}

try {
  const output = run(process.argv.slice(2));
  if (output) {
    process.stdout.write(output);
  } else {
    // Kept off standard output, which may be redirected into a migration file.
    process.stderr.write('Nothing to apply: both versions are the same.\n');
  }
} catch (error) {
  process.stderr.write(`recado: ${error instanceof Error ? error.message : String(error)}\n\n`);
  process.stderr.write(USAGE);
  process.exitCode = 1;
}
