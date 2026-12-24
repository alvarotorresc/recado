import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { createWorker, type Logger } from 'recado';
import { createApi, createPublicApi } from './api.js';
import type { Config } from './config.js';
import { createVault } from './crypto.js';
import { migrate, transaction } from './database.js';
import { runDelivery } from './deliveries.js';
import { clean, eraseOld, rescue, rescueOpen } from './maintenance.js';
import { deliver, fallBack, fallBackIfWaiting } from './notifications.js';
import { createPanel } from './panel/app.js';
import { createBrevo } from './providers/brevo.js';
import { createFcm } from './providers/fcm.js';
import { createEndpointCheck, createWebPush } from './providers/webpush.js';

/** Connections for the API and the bookkeeping of the queue, besides one for each job. */
const SPARE_CONNECTIONS = 10;
/** What a request may take to finish once the service is stopping. */
const CLOSE_TIMEOUT_MS = 3000;

export interface Service {
  port: number;
  publicPort: number;
  /** Undefined when the panel is off. */
  panelPort: number | undefined;
  stop: () => Promise<void>;
}

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const cut = setTimeout(() => server.closeAllConnections(), CLOSE_TIMEOUT_MS);
  await closed;
  clearTimeout(cut);
}

export async function startService(config: Config, logger: Logger): Promise<Service> {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.CONCURRENCY + SPARE_CONNECTIONS,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (error) => logger.warn('A database connection was lost.', { error }));

  const vault = createVault(config.RECADO_ENCRYPTION_KEY);
  const isEndpointAllowed = createEndpointCheck(config.WEBPUSH_HOSTS);
  const providers = {
    fcm: createFcm(config.FCM_URL),
    webpush: createWebPush(isEndpointAllowed),
    brevo: createBrevo(config.BREVO_URL),
  };
  const context = { pool, vault, providers, logger, isEndpointAllowed };

  const servers: Server[] = [];
  const worker = createWorker({
    pool,
    logger,
    concurrency: config.CONCURRENCY,
    pollIntervalMs: 500,
    // The rows of the queue only say which delivery to look at.
    retention: { completedDays: 1, failedDays: 30 },
  });
  worker.handle(deliver, ({ payload, signal }) => runDelivery(context, payload, signal));
  worker.handle(fallBack, ({ payload }) =>
    transaction(pool, (client) => fallBackIfWaiting(client, payload.notificationId)),
  );
  worker.handle(clean, () => eraseOld(pool));
  worker.handle(rescue, () => transaction(pool, rescueOpen));
  worker.schedule('notify-clean', '17 * * * *', { timezone: 'UTC' }, clean, {});
  worker.schedule('notify-rescue', '*/5 * * * *', { timezone: 'UTC' }, rescue, {});

  const stop = async () => {
    // Both at once: a client that keeps its connection busy must not hold the worker back.
    await Promise.all([worker.stop(), ...servers.map(closeServer)]);
    await pool.end();
  };

  const listen = async (fetch: Parameters<typeof serve>[0]['fetch'], port: number) => {
    const server = serve({ fetch, port, hostname: config.HOST }) as Server;
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      if (server.listening) return resolve();
      server.once('listening', resolve).once('error', reject);
    });
    return (server.address() as AddressInfo).port;
  };

  try {
    await migrate(pool);
    await worker.start();
    const port = await listen(createApi(context).fetch, config.PORT);
    const publicPort = await listen(createPublicApi(context).fetch, config.PUBLIC_PORT);
    const panelPort = config.PANEL_PASSWORD
      ? await listen(
          createPanel({ pool, logger, password: config.PANEL_PASSWORD }).fetch,
          config.PANEL_PORT,
        )
      : undefined;
    return { port, publicPort, panelPort, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
