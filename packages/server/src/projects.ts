// The applications that use the service, their keys and the credentials of their providers.
import { createECDH } from 'node:crypto';
import type pg from 'pg';
import { setVapidDetails } from 'web-push';
import { createApiKey, parseApiKey, sameBytes, type Vault } from './crypto.js';
import type { Queryable } from './database.js';
import { credentialContext } from './deliveries.js';
import { brevoConfig } from './providers/brevo.js';
import { fcmConfig } from './providers/fcm.js';
import type { ProviderName } from './providers/provider.js';
import { webpushConfig } from './providers/webpush.js';

const CONFIGS = { fcm: fcmConfig, webpush: webpushConfig, brevo: brevoConfig };

/** Settings of a project, by the name of their column. */
export const PROJECT_SETTINGS = {
  'content-hours': 'content_hours',
  'history-days': 'history_days',
  'device-days': 'device_days',
  'max-devices': 'max_devices_per_user',
  'email-limit': 'email_daily_limit',
} as const;
export type ProjectSetting = keyof typeof PROJECT_SETTINGS;

export async function createProject(db: Queryable, slug: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO notify.projects (slug) VALUES ($1) RETURNING id',
    [slug],
  );
  return rows[0]!.id;
}

export async function findProject(db: Queryable, slug: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM notify.projects WHERE slug = $1',
    [slug],
  );
  return rows[0]?.id ?? null;
}

export async function changeSetting(
  db: Queryable,
  projectId: string,
  setting: ProjectSetting,
  value: number,
): Promise<void> {
  await db.query(`UPDATE notify.projects SET ${PROJECT_SETTINGS[setting]} = $2 WHERE id = $1`, [
    projectId,
    value,
  ]);
}

/** The key is returned once and cannot be read again. */
export async function issueKey(db: Queryable, projectId: string): Promise<string> {
  const { id, key, secretHash } = createApiKey();
  await db.query('INSERT INTO notify.api_keys (id, project_id, secret_hash) VALUES ($1, $2, $3)', [
    id,
    projectId,
    secretHash,
  ]);
  return key;
}

/** Takes the whole key or only its identifier. */
export async function revokeKey(db: Queryable, key: string): Promise<boolean> {
  const id = parseApiKey(key)?.id ?? key.replace(/^rcd_/, '');
  const { rowCount } = await db.query(
    'UPDATE notify.api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
    [id],
  );
  return rowCount === 1;
}

/** The project a key opens, or null. */
export async function authenticate(db: pg.Pool, key: string): Promise<string | null> {
  const parsed = parseApiKey(key);
  if (!parsed) return null;
  const { rows } = await db.query<{ project_id: string; secret_hash: Buffer }>(
    'SELECT project_id, secret_hash FROM notify.api_keys WHERE id = $1 AND revoked_at IS NULL',
    [parsed.id],
  );
  const known = rows[0];
  return known && sameBytes(known.secret_hash, parsed.secretHash) ? known.project_id : null;
}

/**
 * Validates and stores the credentials of a provider, and lifts the pause it may have been
 * under because of the previous ones.
 */
export async function setCredentials(
  db: Queryable,
  vault: Vault,
  projectId: string,
  provider: ProviderName,
  raw: unknown,
): Promise<void> {
  const config = CONFIGS[provider].parse(raw);
  if (provider === 'webpush') {
    const { subject, publicKey, privateKey } = webpushConfig.parse(config);
    setVapidDetails(subject, publicKey, privateKey);
    const pair = createECDH('prime256v1');
    pair.setPrivateKey(privateKey, 'base64url');
    if (!pair.getPublicKey().equals(Buffer.from(publicKey, 'base64url'))) {
      throw new Error('The public key does not belong to the private key.');
    }
  }
  await db.query(
    `INSERT INTO notify.credentials (project_id, provider, config_encrypted) VALUES ($1, $2, $3)
     ON CONFLICT (project_id, provider)
     DO UPDATE SET config_encrypted = EXCLUDED.config_encrypted, updated_at = now()`,
    [projectId, provider, vault.encrypt(config, credentialContext(projectId, provider))],
  );
  await db.query('DELETE FROM notify.provider_state WHERE project_id = $1 AND provider = $2', [
    projectId,
    provider,
  ]);
}
