// The phones and browsers of each person, and forgetting a person altogether.
import type { Vault } from './crypto.js';
import type { Queryable } from './database.js';
import { deviceContext } from './deliveries.js';
import { lockUser } from './notifications.js';
import type { Device, DeviceRequest, ListedDevice } from './requests.js';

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
  const { address, platform, target } = parts(device);
  await client.query(
    `INSERT INTO notify.devices
       (project_id, user_ref, provider, platform, target_hash, target_encrypted)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, target_hash) DO UPDATE SET user_ref = EXCLUDED.user_ref,
       provider = EXCLUDED.provider, platform = EXCLUDED.platform,
       target_encrypted = EXCLUDED.target_encrypted, gone_at = NULL,
       last_seen_at = clock_timestamp()`,
    [
      projectId,
      device.userRef,
      device.provider,
      platform,
      vault.digest(address, 'device'),
      vault.encrypt(target, deviceContext(projectId)),
    ],
  );
  await dropOverLimit(client, projectId, device.userRef);
}

/** What identifies a device, and what is kept to reach it. */
function parts(device: Device) {
  return device.provider === 'fcm'
    ? {
        address: device.token,
        platform: device.platform,
        target: { token: device.token, platform: device.platform },
      }
    : { address: device.subscription.endpoint, platform: 'web', target: device.subscription };
}

/** The ones not seen for longest go. */
async function dropOverLimit(client: Queryable, projectId: string, userRef: string) {
  await client.query(
    `DELETE FROM notify.devices WHERE id IN (
       SELECT id FROM notify.devices WHERE project_id = $1 AND user_ref = $2 AND gone_at IS NULL
       ORDER BY last_seen_at DESC, id
       OFFSET (SELECT max_devices_per_user FROM notify.projects WHERE id = $1)
     )`,
    [projectId, userRef],
  );
}

/**
 * Leaves a person with these devices and no others, for an application that keeps its own
 * list. One that its push service has given up on stays that way, unless it registered
 * again since: push services are sometimes wrong.
 */
export async function replaceDevices(
  client: Queryable,
  vault: Vault,
  projectId: string,
  userRef: string,
  devices: ListedDevice[],
): Promise<void> {
  await lockUser(client, projectId, userRef, 'exclusive');
  const listed = devices.map((device) => {
    const { address, ...rest } = parts(device);
    const { provider, registeredAt = null } = device;
    return { ...rest, provider, registeredAt, hash: vault.digest(address, 'device') };
  });
  await client.query(
    `DELETE FROM notify.devices
     WHERE project_id = $1 AND user_ref = $2 AND NOT (target_hash = ANY($3::bytea[]))`,
    [projectId, userRef, listed.map(({ hash }) => hash)],
  );
  for (const { provider, platform, target, hash, registeredAt } of listed) {
    await client.query(
      `INSERT INTO notify.devices AS d
         (project_id, user_ref, provider, platform, target_hash, target_encrypted)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (project_id, target_hash) DO UPDATE SET user_ref = EXCLUDED.user_ref,
         target_encrypted = CASE WHEN d.gone_at IS NULL OR d.gone_at < $7::timestamptz
           THEN EXCLUDED.target_encrypted END,
         gone_at = CASE WHEN d.gone_at < $7::timestamptz THEN NULL ELSE d.gone_at END,
         last_seen_at = clock_timestamp()`,
      [
        projectId,
        userRef,
        provider,
        platform,
        hash,
        vault.encrypt(target, deviceContext(projectId)),
        registeredAt,
      ],
    );
  }
  await dropOverLimit(client, projectId, userRef);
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
