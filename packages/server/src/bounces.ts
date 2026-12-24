// What Brevo reports after accepting an email.
import { z } from 'zod';
import { sameBytes, type Vault } from './crypto.js';
import type { Queryable } from './database.js';
import { credentialContext, emailHash } from './deliveries.js';
import { brevoConfig } from './providers/brevo.js';

const eventSchema = z.object({
  event: z.string().max(40),
  email: z.string().max(320),
  'X-Mailin-custom': z.uuid(),
});

/** Events after which writing to the address again only harms the sender. */
const SUPPRESSING = new Set(['hard_bounce', 'invalid_email', 'spam', 'blocked']);

/** The project whose webhook this token belongs to, or null. */
export async function authenticateBrevo(
  db: Queryable,
  vault: Vault,
  slug: string,
  token: string,
): Promise<string | null> {
  const { rows } = await db.query<{ project_id: string; config_encrypted: Buffer }>(
    `SELECT c.project_id, c.config_encrypted FROM notify.credentials c
     JOIN notify.projects p ON p.id = c.project_id
     WHERE p.slug = $1 AND c.provider = 'brevo'`,
    [slug],
  );
  if (!rows[0]) return null;
  const { project_id: projectId, config_encrypted: sealed } = rows[0];
  const { webhookToken } = brevoConfig.parse(
    vault.decrypt(sealed, credentialContext(projectId, 'brevo')),
  );
  if (!webhookToken) return null;
  const matches = sameBytes(vault.digest(token, 'webhook'), vault.digest(webhookToken, 'webhook'));
  return matches ? projectId : null;
}

/** Events that are not about an email of this project are ignored. */
export async function recordEvents(
  db: Queryable,
  vault: Vault,
  projectId: string,
  body: unknown,
): Promise<void> {
  for (const item of Array.isArray(body) ? body : [body]) {
    const parsed = eventSchema.safeParse(item);
    if (!parsed.success) continue;
    const { event, email, 'X-Mailin-custom': deliveryId } = parsed.data;
    const { rows } = await db.query<{ user_ref: string | null }>(
      `UPDATE notify.deliveries d SET provider_event = $3 FROM notify.notifications n
       WHERE d.id = $1 AND d.project_id = $2 AND d.provider = 'brevo' AND n.id = d.notification_id
       RETURNING n.user_ref`,
      [deliveryId, projectId, event],
    );
    if (!rows[0] || !SUPPRESSING.has(event)) continue;
    await db.query(
      `INSERT INTO notify.suppressions (project_id, email_hash, user_ref, reason)
       VALUES ($1, $2, $3, $4) ON CONFLICT (project_id, email_hash) DO NOTHING`,
      [projectId, emailHash(vault, email), rows[0].user_ref, event],
    );
  }
}
