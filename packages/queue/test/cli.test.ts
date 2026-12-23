import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import config from '../tsdown.config.js';

const PACKAGE_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));

// The command is tested as it ships: compiled, next to sql/ and package.json. It is built
// into a temporary directory so that it does not depend on, or overwrite, dist/.
let installed: string;

beforeAll(async () => {
  installed = await mkdtemp(join(tmpdir(), 'recado-cli-'));
  await cp(join(PACKAGE_DIRECTORY, 'sql'), join(installed, 'sql'), { recursive: true });
  await cp(join(PACKAGE_DIRECTORY, 'package.json'), join(installed, 'package.json'));
  await build({
    ...config,
    config: false,
    cwd: PACKAGE_DIRECTORY,
    entry: { cli: 'src/cli.ts' },
    outDir: join(installed, 'dist'),
    dts: false,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await rm(installed, { recursive: true, force: true });
});

interface Result {
  code: number | string;
  stdout: string;
  stderr: string;
}

describe.each([
  ['ESM', 'cli.js'],
  ['CommonJS', 'cli.cjs'],
])('recado command (%s)', (_format, file) => {
  // Run from somewhere else: the files of the package must not depend on the directory.
  const recado = (...args: string[]) =>
    new Promise<Result>((resolve) => {
      execFile(
        process.execPath,
        [join(installed, 'dist', file), ...args],
        { cwd: tmpdir() },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
      );
    });

  const schema = () => readFile(join(PACKAGE_DIRECTORY, 'sql/0001_init.sql'), 'utf8');

  it('should start with a shebang', async () => {
    const code = await readFile(join(installed, 'dist', file), 'utf8');

    expect(code.split('\n')[0]).toBe('#!/usr/bin/env node');
  });

  it.each([[['sql']], [['sql', '--from', '0', '--to', '1']], [['sql', '--from=0']]])(
    'should print the SQL and only the SQL when called with %j',
    async (args) => {
      expect(await recado(...args)).toEqual({ code: 0, stdout: await schema(), stderr: '' });
    },
  );

  it('should keep standard output empty when there is nothing to apply', async () => {
    expect(await recado('sql', '--from', '1')).toEqual({
      code: 0,
      stdout: '',
      stderr: 'Nothing to apply: both versions are the same.\n',
    });
  });

  it('should show the usage when asked for help', async () => {
    const result = await recado('--help');

    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Usage: recado sql [--from N] [--to N]');
  });

  it('should print the version of the package', async () => {
    const manifest = JSON.parse(
      await readFile(join(PACKAGE_DIRECTORY, 'package.json'), 'utf8'),
    ) as { version: string };

    expect(await recado('--version')).toEqual({
      code: 0,
      stdout: `${manifest.version}\n`,
      stderr: '',
    });
  });

  it.each([
    [[], 'Missing command.'],
    [['migrate'], 'Unknown command "migrate".'],
    [['sql', 'now'], 'Unknown command "sql now".'],
    [['sql', '--nope'], '--nope'],
    [['sql', '--from'], '--from'],
    [['sql', '--from', 'one'], '--from expects a schema version number, not "one".'],
    [['sql', '--to', '1.0'], '--to expects a schema version number, not "1.0".'],
    [['sql', '--to='], '--to expects a schema version number, not "".'],
    [['sql', '--from', '2'], 'Cannot print the SQL from version 2 to 1'],
    [['sql', '--to', '9'], 'Cannot print the SQL from version 0 to 9'],
    [['sql', '--from', '1', '--to', '0'], 'Cannot print the SQL from version 1 to 0'],
  ])('should exit with code 1 and explain why when called with %j', async (args, reason) => {
    const result = await recado(...args);

    expect(result).toMatchObject({ code: 1, stdout: '' });
    expect(result.stderr).toMatch(/^recado: /);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain('Usage: recado sql');
  });
});
