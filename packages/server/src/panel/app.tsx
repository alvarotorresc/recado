// The panel, for whoever runs the service: what did not arrive, why, and sending it again.
import { Hono, type Context } from 'hono';
import { basicAuth } from 'hono/basic-auth';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import type pg from 'pg';
import type { Logger } from 'recado';
import { z } from 'zod';
import { transaction } from '../database.js';
import { resend } from '../notifications.js';
import { DetailPage, ListPage, MessagePage } from './pages.js';
import { listNotifications, readOverview, readPage } from './queries.js';
import { STYLE } from './style.js';

const PANEL_USER = 'admin';

// A filter that makes no sense is ignored, as if it had not been given.
const text = z.string().trim().min(1).max(200).optional().catch(undefined);
const filterSchema = z.object({
  project: text,
  status: z.enum(['failed,expired', 'pending', 'sent', 'skipped']).optional().catch(undefined),
  type: text,
  before: z
    .string()
    .regex(/^\d{1,18}_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    .optional()
    .catch(undefined),
});

export function createPanel(options: { pool: pg.Pool; logger: Logger; password: string }) {
  const { pool, logger, password } = options;
  const app = new Hono();

  const page = (c: Context, body: unknown, status: 200 | 404 | 409 | 500 = 200) =>
    c.html(`<!doctype html>${String(body)}`, status);
  const missing = (c: Context) =>
    page(
      c,
      <MessagePage title="Not found">
        There is nothing here. Old notifications are erased with time.
      </MessagePage>,
      404,
    );

  app.use(async (c, next) => {
    await next();
    c.header(
      'content-security-policy',
      "default-src 'none'; style-src 'self'; img-src data:; form-action 'self'; " +
        "frame-ancestors 'none'; base-uri 'none'",
    );
    c.header('x-content-type-options', 'nosniff');
    c.header('referrer-policy', 'no-referrer');
    c.header('cache-control', 'no-store');
  });
  app.use(basicAuth({ username: PANEL_USER, password, realm: 'Recado' }));
  // The browser sends the password by itself, also when another page submits the form.
  app.use(csrf());

  app.notFound(missing);
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    logger.error('A page of the panel failed.', { route: routePath(c), error });
    return page(
      c,
      <MessagePage title="The page could not be loaded">
        The log of the service has the details. If the database is down, try again once it is back.
      </MessagePage>,
      500,
    );
  });

  app.get('/style.css', (c) => c.body(STYLE, 200, { 'content-type': 'text/css; charset=utf-8' }));

  app.get('/', async (c) => {
    const filters = filterSchema.parse(c.req.query());
    const overview = await readOverview(pool, filters.project);
    const notifications = await listNotifications(pool, filters);
    return page(
      c,
      <ListPage overview={overview} notifications={notifications} filters={filters} />,
    );
  });

  app.get('/notifications/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')).data;
    const notification = id && (await readPage(pool, id));
    return notification ? page(c, <DetailPage notification={notification} />) : missing(c);
  });

  app.post('/notifications/:id/resend', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')).data;
    const notification = id && (await readPage(pool, id));
    if (!notification) return missing(c);
    const outcome = await transaction(pool, (client) =>
      resend(client, notification.projectId, notification.id),
    );
    if (outcome === 'purged') {
      return page(
        c,
        <MessagePage title="It cannot be sent again">Its text has been erased.</MessagePage>,
        409,
      );
    }
    // If it was already on its way, its page says so.
    return c.redirect(`/notifications/${notification.id}`, 303);
  });

  return app;
}
