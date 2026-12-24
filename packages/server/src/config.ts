import { z } from 'zod';

const port = z.coerce.number().int().min(0).max(65_535);

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  /** 32 random bytes in base64. Without it, what is stored cannot be read again. */
  RECADO_ENCRYPTION_KEY: z
    .string()
    .transform((value) => Buffer.from(value, 'base64'))
    .refine((key) => key.length === 32, 'It has to be 32 bytes in base64.'),
  HOST: z.string().default('0.0.0.0'),
  PORT: port.default(8080),
  PUBLIC_PORT: port.default(8081),
  PANEL_PORT: port.default(8082),
  /** Turns the panel on. Its user is always "admin". */
  PANEL_PASSWORD: z.string().min(12).optional(),
  CONCURRENCY: z.coerce.number().int().min(1).max(100).default(8),
  /** More hosts of Web Push services, separated by commas. */
  WEBPUSH_HOSTS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean),
    ),
  // Only to point the service at fake providers.
  FCM_URL: z.url().optional(),
  BREVO_URL: z.url().optional(),
});

export type Config = z.infer<typeof schema>;

export function readConfig(env: NodeJS.ProcessEnv): Config {
  // An empty variable is a missing one, as in a compose file with nothing after the colon.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const result = schema.safeParse(present);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  throw new Error(`The configuration is not valid. ${problems.join(' ')}`);
}
