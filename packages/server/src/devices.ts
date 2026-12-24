// The phones and browsers of each person, and forgetting a person altogether.
import type { Vault } from './crypto.js';
import type { Queryable } from './database.js';
import { deviceContext } from './deliveries.js';
import { lockUser } from './notifications.js';
import type { DeviceRequest } from './requests.js';

/**
 * Adds a device or notes that it is still in use. The same device registered by another
 * person changes hands: it is one phone, with somebody else using it now.
 */
export async function registerDevice(
  client: Queryable,
  vault: Vault,
  projectId: string,
  device: DeviceRequest,
): Promise<void> {
  const [address, platform, target] =
    device.provider === 'fcm'
      ? [device.token, device.platform, { token: device.token, platform: device.platform }]
      : [device.subscription.endpoint, 'web', device.subscription];

  await client.query(
    `INSERT INTO notify.devices
       (project_id, user_ref, provider, platform, target_hash, target_encrypted)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, target_hash) DO UPDATE SET user_ref = EXCLUDED.user_ref,
       provider = EXCLUDED.provider, platform = EXCLUDED.platform,
       target_encrypted = EXCLUDED.target_encrypted, last_seen_at = clock_timestamp()`,
    [
      projectId,
      device.userRef,
      device.provider,
      platform,
      vault.digest(address, 'device'),
      vault.encrypt(target, deviceContext(projectId)),
    ],
  );
  // Over the limit, the ones not seen for longest go.
  await client.query(
    `DELETE FROM notify.devices WHERE id IN (
       SELECT id FROM notify.devices WHERE project_id = $1 AND user_ref = $2
       ORDER BY last_seen_at DESC, id
       OFFSET (SELECT max_devices_per_user FROM notify.projects WHERE id = $1)
     )`,
    [projectId, device.userRef],
  );
}

export async function removeDevice(
  client: Queryable,
  vault: Vault,
  projectId: string,
  target: string,
): Promise<void> {
  await client.query('DELETE FROM notify.devices WHERE project_id = $1 AND target_hash = $2', [
    projectId,
    vault.digest(target, 'device'),
  ]);
}

/** Erases a person: devices, notifications with their history, and bounced addresses. */
export async function forgetUser(
  client: Queryable,
  projectId: string,
  userRef: string,
): Promise<void> {
  await lockUser(client, projectId, userRef, 'exclusive');
  // In the order everybody else takes them: a delivery holds its notification when it finds
  // out that the device is gone.
  await client.query(
    `SELECT 1 FROM notify.notifications WHERE project_id = $1 AND user_ref = $2
     ORDER BY id FOR UPDATE`,
    [projectId, userRef],
  );
  await client.query('DELETE FROM notify.devices WHERE project_id = $1 AND user_ref = $2', [
    projectId,
    userRef,
  ]);
  await client.query('DELETE FROM notify.notifications WHERE project_id = $1 AND user_ref = $2', [
    projectId,
    userRef,
  ]);
  await client.query('DELETE FROM notify.suppressions WHERE project_id = $1 AND user_ref = $2', [
    projectId,
    userRef,
  ]);
}
