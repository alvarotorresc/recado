// What applications may ask for. Unknown fields are rejected, so a misspelled option is an
// error and not a surprise.
import { z } from 'zod';

const MAX_PUSH_BYTES = 3000;
// FCM refuses these keys, and the service uses the last four itself.
const RESERVED_DATA_KEY =
  /^(from|message_type|collapse_key|google.*|gcm.*|title|body|channelId|recadoAck)$/;

export const userRef = z.string().min(1).max(200);
export const idempotencyKey = z.string().min(1).max(200);

const pushSchema = z
  .strictObject({
    title: z.string().min(1).max(200).optional(),
    body: z.string().max(1000).optional(),
    data: z.record(z.string().min(1).max(100), z.string()).optional(),
    /** A newer push with the same key replaces one the device has not received yet. */
    collapseKey: z
      .string()
      .regex(/^[\w-]{1,32}$/)
      .optional(),
    /** Android notification channel. */
    channelId: z.string().min(1).max(100).optional(),
    /** On Android, hand the push to the application instead of letting the system show it. */
    dataOnly: z.boolean().optional(),
  })
  .refine((push) => push.title !== undefined || push.body === undefined, {
    message: 'A body needs a title.',
    path: ['title'],
  })
  .refine((push) => push.title !== undefined || Object.keys(push.data ?? {}).length > 0, {
    message: 'A push needs a title or data.',
  })
  .refine((push) => !Object.keys(push.data ?? {}).some((key) => RESERVED_DATA_KEY.test(key)), {
    message: 'A key of data is reserved.',
    path: ['data'],
  })
  .refine((push) => Buffer.byteLength(JSON.stringify(push)) <= MAX_PUSH_BYTES, {
    message: `A push cannot be longer than ${MAX_PUSH_BYTES} bytes.`,
  });

const emailSchema = z
  .strictObject({
    to: z.email().max(254),
    subject: z
      .string()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]*$/),
    html: z.string().min(1).max(500_000).optional(),
    text: z.string().min(1).max(200_000).optional(),
    /** One of the senders configured for the project. "default" when missing. */
    sender: z.string().min(1).max(40).optional(),
    /** Where answers to this email go. The reply address of the sender when missing. */
    replyTo: z.email().max(254).optional(),
  })
  .refine((email) => email.html !== undefined || email.text !== undefined, {
    message: 'An email needs html, text or both.',
  });

// No defaults here: they would become part of what is compared when a request is repeated,
// and adding one in a later version would make old requests look different.
export const notificationSchema = z
  .strictObject({
    userRef: userRef.optional(),
    type: z.string().regex(/^[\w.:-]{1,80}$/),
    priority: z.enum(['urgent', 'transactional', 'normal']).optional(),
    push: pushSchema.optional(),
    email: emailSchema.optional(),
    /** Hold the email back, and send it only if the push does not make it in time. */
    fallback: z
      .strictObject({
        afterSeconds: z.int().min(10).max(86_400),
        /** What counts as making it. "confirmed" when missing. */
        unless: z.enum(['confirmed', 'accepted']).optional(),
      })
      .optional(),
    /** After this long the notification is no longer worth delivering. One day if missing. */
    ttlSeconds: z.int().min(60).max(2_419_200).optional(),
  })
  .refine((request) => request.push ?? request.email, {
    message: 'A notification needs push, email or both.',
  })
  .refine((request) => !request.push || request.userRef !== undefined, {
    message: 'A push needs a userRef.',
    path: ['userRef'],
  })
  .refine((request) => !request.fallback || (request.push && request.email), {
    message: 'A fallback needs both push and email.',
    path: ['fallback'],
  })
  .refine((request) => !request.fallback || request.fallback.afterSeconds < ttlSecondsOf(request), {
    message: 'The fallback has to come before the notification expires.',
    path: ['fallback'],
  });

export type NotificationRequest = z.infer<typeof notificationSchema>;
export type PushContent = z.infer<typeof pushSchema>;
export type EmailContent = z.infer<typeof emailSchema>;
export type Priority = NonNullable<NotificationRequest['priority']>;

const DEFAULT_TTL_SECONDS = 86_400;

export function ttlSecondsOf(request: { ttlSeconds?: number | undefined }): number {
  return request.ttlSeconds ?? DEFAULT_TTL_SECONDS;
}

export const batchSchema = z.strictObject({
  // Each one is validated on its own, so that a wrong one does not hold back the rest.
  notifications: z.array(z.looseObject({})).min(1).max(100),
});

const base64url = (bytes: number) =>
  z.string().refine((value) => /^[\w-]+={0,2}$/.test(value) && decodedLength(value) === bytes);

function decodedLength(value: string): number {
  return Buffer.from(value, 'base64url').length;
}

export const subscriptionSchema = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2000),
  keys: z.object({ p256dh: base64url(65), auth: base64url(16) }),
});

const fcmDevice = z.strictObject({
  provider: z.literal('fcm'),
  platform: z.enum(['android', 'web']),
  token: z.string().min(1).max(4096),
});
const webpushDevice = z.strictObject({
  provider: z.literal('webpush'),
  subscription: subscriptionSchema,
});
export type Device = z.infer<typeof fcmDevice> | z.infer<typeof webpushDevice>;

export const deviceSchema = z.discriminatedUnion('provider', [
  fcmDevice.extend({ userRef }),
  webpushDevice.extend({ userRef }),
]);
/** When the device itself last registered with the application. */
const listed = { registeredAt: z.iso.datetime({ offset: true }).optional() };
/** Everything a person has. */
export type ListedDevice = Device & { registeredAt?: string | undefined };
export const deviceListSchema = z.strictObject({
  devices: z
    .array(
      z.discriminatedUnion('provider', [fcmDevice.extend(listed), webpushDevice.extend(listed)]),
    )
    .max(100),
});
export type DeviceRequest = z.infer<typeof deviceSchema>;
export type Subscription = z.infer<typeof subscriptionSchema>;

/** The token of FCM or the endpoint of Web Push. */
export const deviceRemovalSchema = z.strictObject({ target: z.string().min(1).max(4096) });

export const ackSchema = z.object({ token: z.string().max(200) });
