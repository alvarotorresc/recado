import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eraseOld } from '../src/maintenance.js';
import { createPanel } from '../src/panel/app.js';
import { createHarness, email, push, type Harness, type TestProject } from './support/harness.js';

const PASSWORD = 'a-long-password';
const ORIGIN = 'http://localhost:8082';

let h: Harness;
let project: TestProject;
let panel: ReturnType<typeof createPanel>;
const errors: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  const logger = { info: () => {}, warn: () => {}, error: (text: string) => errors.push(text) };
  panel = createPanel({ pool: h.pool, logger, password: PASSWORD });
});
beforeEach(async () => {
  await h.reset();
  errors.length = 0;
  project = await h.createProject();
});
afterAll(() => h.close());

const authorization = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}`;
const request = async (path: string, init: RequestInit = {}) =>
  panel.request(`${ORIGIN}${path}`, {
    ...init,
    headers: { authorization, ...(init.headers as Record<string, string>) },
  });
const open = async (path: string) => {
  const response = await request(path);
  return { status: response.status, html: await response.text() };
};
const press = (id: string, headers: Record<string, string> = { origin: ORIGIN }) =>
  request(`/notifications/${id}/resend`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  });
const fail = async (type = 'order.sent') => {
  h.answer = () => ({ result: 'permanent', code: 'http_400' });
  const id = await project.notify({ type, email });
  await h.run();
  h.answer = () => ({ result: 'sent', code: 'sent' });
  return id;
};

describe('entering', () => {
  it.each([
    ['nothing', undefined],
    ['another password', `Basic ${Buffer.from('admin:wrong').toString('base64')}`],
    ['the key of an application', 'Bearer rcd_x'],
  ])('should not let in who brings %s', async (_case, header) => {
    const id = await fail();
    for (const path of ['/', `/notifications/${id}`, '/style.css']) {
      const response = await panel.request(`${ORIGIN}${path}`, {
        headers: header ? { authorization: header } : {},
      });
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain('order.sent');
    }
  });

  it('should not allow scripts, frames or copies in the cache', async () => {
    const response = await request('/');

    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('the list', () => {
  it('should say what to do when there is nothing yet', async () => {
    expect((await open('/')).html).toContain('No application has asked for a notification yet.');
    await h.reset();
    expect((await open('/')).html).toContain('recado-server project create');
  });

  it('should say what failed and why', async () => {
    await fail();
    const { html } = await open('/');

    expect(html).toContain('1 notification did not arrive this week');
    expect(html).toContain('The provider answered 400.');
  });

  it('should say that it waits for a device to confirm', async () => {
    await project.addPhone('ana');
    await project.notify({
      type: 'x',
      userRef: 'ana',
      push,
      email,
      fallback: { afterSeconds: 60 },
    });
    await h.run();

    expect((await open('/')).html).toContain('No device has confirmed it yet.');
  });

  it('should filter by project, state and type', async () => {
    await fail('type.failed');
    await project.notify({ type: 'type.sent', email });
    await h.run();
    const other = await h.createProject();
    await other.notify({ type: 'type.other', email });

    const shown = async (query: string) => {
      const { html } = await open(`/?${query}`);
      return ['type.failed', 'type.sent', 'type.other'].filter((type) =>
        html.includes(`${type}<span`),
      );
    };
    expect(await shown('project=&status=&type=')).toHaveLength(3);
    expect(await shown('status=failed,expired')).toEqual(['type.failed']);
    expect(await shown(`project=${other.slug}`)).toEqual(['type.other']);
    expect(await shown('type=type.sent')).toEqual(['type.sent']);
    expect(await shown('status=nonsense&before=nonsense')).toHaveLength(3);
    expect((await open('/?type=nothing')).html).toContain('No notification matches.');
  });

  it('should go through all the pages without skipping or repeating any', async () => {
    for (let index = 0; index < 120; index += 1) await project.notify({ type: 'x', email });
    // Many share the same instant, as in a batch.
    await h.pool.query(`UPDATE notify.notifications SET created_at = date_trunc('hour', now())`);

    const seen: string[] = [];
    let path: string | undefined = '/';
    while (path) {
      const { html }: { html: string } = await open(path);
      seen.push(...[...html.matchAll(/\/notifications\/([0-9a-f-]{36})/g)].map(([, id]) => id!));
      path = /class="next" href="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
    }

    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });

  it('should tell which providers are paused and how many emails are used', async () => {
    h.answer = () => ({ result: 'misconfigured', code: 'http_401' });
    await project.notify({ type: 'x', email });
    await h.run();
    await h.pool.query(
      `INSERT INTO notify.email_usage (project_id, day, sent)
       VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 7)
       ON CONFLICT (project_id, day) DO UPDATE SET sent = 7`,
      [project.id],
    );
    const { html } = await open('/');

    expect(html).toContain(`Email is paused for ${project.slug}`);
    expect(html).toContain('used 7 of its 300 emails');
  });

  it('should show what applications send as text, never as HTML', async () => {
    await project.addPhone('<script>alert(1)</script>');
    const id = await project.notify({ type: 'x', userRef: '<script>alert(1)</script>', push });

    for (const path of ['/', `/notifications/${id}`, '/?type=%22%3E%3Cscript%3E']) {
      expect((await open(path)).html).not.toContain('<script');
    }
  });
});

describe('a notification', () => {
  it('should show each attempt, and neither the text nor the address', async () => {
    const id = await fail();
    const { status, html } = await open(`/notifications/${id}`);

    expect(status).toBe(200);
    expect(html).toContain('Refused');
    expect(html).toContain('Send again');
    for (const secret of [email.to, email.subject, email.text]) expect(html).not.toContain(secret);
  });

  it('should show the last attempts when there are very many', async () => {
    const id = await fail();
    await h.pool.query(
      `INSERT INTO notify.attempts (delivery_id, finished_at, result, code)
       SELECT d.id, now(), 'retry', 'timeout' FROM notify.deliveries d, generate_series(1, 30)`,
    );
    const { html } = await open(`/notifications/${id}`);

    expect(html.match(/<li>/g)).toHaveLength(20);
    expect(html).toContain('11 earlier attempts are not shown');
  });

  it('should send it again', async () => {
    const id = await fail();
    const response = await press(id);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`/notifications/${id}`);

    await h.run();

    const { html } = await open(`/notifications/${id}`);
    expect(html).toContain('Accepted by the provider');
    expect(html).not.toContain('Send again');
    // The button of a page left open does nothing now.
    expect((await press(id)).status).toBe(303);
    expect(await h.run()).toBe(0);
  });

  it('should not send again because another page asks for it', async () => {
    const id = await fail();

    for (const headers of [
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      { origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' },
      {},
    ]) {
      expect((await press(id, headers as Record<string, string>)).status).toBe(403);
    }
    expect(await h.run()).toBe(0);
  });

  it('should not offer to send what has been erased', async () => {
    const id = await fail();
    await h.advance(80 * 3600);
    await eraseOld(h.pool);

    expect((await open(`/notifications/${id}`)).html).toContain('cannot be sent again');
    expect((await press(id)).status).toBe(409);
  });

  it('should say when there is no such notification', async () => {
    for (const id of ['nonsense', '00000000-0000-4000-8000-000000000000']) {
      expect((await open(`/notifications/${id}`)).status).toBe(404);
      expect((await press(id)).status).toBe(404);
    }
  });
});

it('should show a page and log it when the database fails', async () => {
  await h.pool.query('ALTER TABLE notify.projects RENAME TO gone');
  try {
    const { status, html } = await open('/');
    expect(status).toBe(500);
    expect(html).toContain('The page could not be loaded');
    expect(html).not.toContain('relation');
    expect(errors).toHaveLength(1);
  } finally {
    await h.pool.query('ALTER TABLE notify.gone RENAME TO projects');
  }
});
