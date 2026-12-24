#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { generateVAPIDKeys } from 'web-push';
import { ZodError } from 'zod';
import { readConfig } from './config.js';
import { createVault } from './crypto.js';
import { migrate, transaction } from './database.js';
import { createLogger } from './logger.js';
import {
  changeSetting,
  createProject,
  findProject,
  issueKey,
  PROJECT_SETTINGS,
  revokeKey,
  setCredentials,
  type ProjectSetting,
} from './projects.js';
import type { ProviderName } from './providers/provider.js';
import { startService } from './service.js';

const USAGE = `Usage: recado-server <command>

  start                              run the service
  secret                             print a new encryption key
  vapid                              print a new pair of Web Push keys
  project create <slug>              add an application and print its API key
  project set <slug> <setting> <n>   ${Object.keys(PROJECT_SETTINGS).join(', ')}
  key create <slug>                  print another API key for an application
  key revoke <key>                   stop accepting an API key
  credentials set <slug> <provider>  read the JSON of fcm, webpush or brevo from standard input

DATABASE_URL and RECADO_ENCRYPTION_KEY are read from the environment.
`;

class UsageError extends Error {}

const print = (line: string) => process.stdout.write(`${line}\n`);

async function start(): Promise<void> {
  const logger = createLogger(print);
  const service = await startService(readConfig(process.env), logger);
  const { port, publicPort, panelPort } = service;
  logger.info('Listening.', { port, publicPort, panelPort });

  const stop = (signal: string) => {
    logger.info('Stopping.', { signal });
    service.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error('Could not stop cleanly.', { error });
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', stop).once('SIGINT', stop);
}

async function administer(command: string[]): Promise<void> {
  const [area, action, subject, ...rest] = command;
  const config = readConfig(process.env);
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 1 });
  const known = async (slug: string) => {
    const id = await findProject(pool, slug);
    if (!id) throw new UsageError(`There is no project called "${slug}".`);
    return id;
  };
  try {
    await migrate(pool);
    if (area === 'project' && action === 'create' && subject && rest.length === 0) {
      if (await findProject(pool, subject)) throw new UsageError(`"${subject}" already exists.`);
      print(
        await transaction(pool, async (client) =>
          issueKey(client, await createProject(client, subject)),
        ),
      );
    } else if (area === 'project' && action === 'set' && subject && rest.length === 2) {
      const [setting = '', value = ''] = rest;
      if (!(setting in PROJECT_SETTINGS) || !/^\d{1,6}$/.test(value)) {
        throw new UsageError('That setting or its value is not valid.');
      }
      await changeSetting(pool, await known(subject), setting as ProjectSetting, Number(value));
    } else if (area === 'key' && action === 'create' && subject && rest.length === 0) {
      print(await issueKey(pool, await known(subject)));
    } else if (area === 'key' && action === 'revoke' && subject && rest.length === 0) {
      if (!(await revokeKey(pool, subject))) throw new UsageError('There is no such active key.');
    } else if (area === 'credentials' && action === 'set' && subject && rest.length === 1) {
      const provider = rest[0] as ProviderName;
      if (!['fcm', 'webpush', 'brevo'].includes(provider)) {
        throw new UsageError('The provider has to be fcm, webpush or brevo.');
      }
      const projectId = await known(subject);
      const raw: unknown = JSON.parse(await text(process.stdin));
      const vault = createVault(config.RECADO_ENCRYPTION_KEY);
      await transaction(pool, (client) => setCredentials(client, vault, projectId, provider, raw));
    } else {
      throw new UsageError('Unknown command.');
    }
  } finally {
    await pool.end();
  }
}

/** Never shows a value that was read: it may be a secret. */
function explain(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join('\n');
  }
  if (error instanceof SyntaxError) return 'Standard input is not valid JSON.';
  return error instanceof Error ? error.message : String(error);
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean' } },
  });
  const command = positionals.join(' ');
  if (values.help) print(USAGE);
  else if (command === 'start') await start();
  else if (command === 'secret') print(randomBytes(32).toString('base64'));
  else if (command === 'vapid') print(JSON.stringify(generateVAPIDKeys(), null, 2));
  else await administer(positionals);
} catch (error) {
  process.stderr.write(`recado-server: ${explain(error)}\n`);
  if (error instanceof UsageError) process.stderr.write(`\n${USAGE}`);
  process.exitCode = 1;
}
