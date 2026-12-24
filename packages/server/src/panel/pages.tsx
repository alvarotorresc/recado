import type { Child } from 'hono/jsx';
import {
  PAGE_SIZE,
  type AttemptResult,
  type DeliverySummary,
  type Filters,
  type NotificationPage,
  type NotificationSummary,
  type Overview,
} from './queries.js';
import {
  explain,
  formatMoment,
  formatShort,
  plural,
  PROVIDERS,
  RESULTS,
  STATUSES,
} from './words.js';

/** Marks shown for each destination in the list. */
const LONGEST_TRAIL = 6;
/** Attempts shown in the page of a notification, the last ones. */
const LONGEST_HISTORY = 20;

const Layout = ({ title, children }: { title: string; children?: Child }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{`${title} | Recado`}</title>
      <link rel="stylesheet" href="/style.css" />
      <link rel="icon" href="data:," />
    </head>
    <body>
      <div class="page">
        <nav class="top">
          <a href="/">Recado</a>
        </nav>
        <main>{children}</main>
      </div>
    </body>
  </html>
);

const Mark = ({ result }: { result: AttemptResult }) => {
  const words = result ? RESULTS[result] : 'On its way';
  return (
    <span class={`mark ${result ?? 'open'}`} title={words}>
      <span class="hidden">{words}</span>
    </span>
  );
};

const Status = ({ status }: { status: keyof typeof STATUSES }) => (
  <span class={`status ${status}`}>{STATUSES[status]}</span>
);

const Trail = ({ delivery }: { delivery: DeliverySummary }) => {
  const earlier = delivery.attempts.length - LONGEST_TRAIL;
  return (
    <div class="trail">
      <span class="to">{PROVIDERS[delivery.provider]}</span>
      {earlier > 0 && <span class="more">{earlier} more, then </span>}
      {delivery.attempts.slice(-LONGEST_TRAIL).map((result) => (
        <Mark result={result} />
      ))}
      {delivery.attempts.length === 0 && <span class="more">not tried</span>}
    </div>
  );
};

/** Why it is not delivered, said once even if several destinations share the reason. */
function reasons({ status, unconfirmed, deliveries }: NotificationSummary): string[] {
  if (status === 'sent') return [];
  if (unconfirmed && deliveries.some((delivery) => delivery.status === 'sent')) {
    return ['No device has confirmed it yet.'];
  }
  const pending = deliveries.filter((delivery) => delivery.status !== 'sent');
  return [...new Set(pending.map(({ code }) => explain(code)).filter((text) => text !== null))];
}

const Row = ({ notification }: { notification: NotificationSummary }) => (
  <tr>
    <td class="when">
      <a href={`/notifications/${notification.id}`}>{formatShort(notification.createdAt)}</a>
    </td>
    <td>
      {notification.type}
      <span class="reason">
        {notification.project}
        {notification.userRef && `, for ${notification.userRef}`}
      </span>
    </td>
    <td>
      <Status status={notification.status} />
      {reasons(notification).map((reason) => (
        <span class="reason">{reason}</span>
      ))}
    </td>
    <td>
      <div class="trails">
        {notification.deliveries.map((delivery) => (
          <Trail delivery={delivery} />
        ))}
      </div>
    </td>
  </tr>
);

const link = (filters: Filters) => {
  const query = new URLSearchParams(
    Object.entries(filters).filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  return `/?${query.toString()}`;
};

const FilterForm = ({ filters, projects }: { filters: Filters; projects: string[] }) => (
  <form class="filters" method="get" action="/">
    <label>
      Project
      <select name="project">
        <option value="">All</option>
        {projects.map((slug) => (
          <option value={slug} selected={slug === filters.project}>
            {slug}
          </option>
        ))}
      </select>
    </label>
    <label>
      State
      <select name="status">
        <option value="">Any</option>
        {[
          ['failed,expired', 'Did not arrive'],
          ['pending', 'Waiting'],
          ['sent', 'Sent'],
          ['skipped', 'No destination'],
        ].map(([value, label]) => (
          <option value={value} selected={value === filters.status}>
            {label}
          </option>
        ))}
      </select>
    </label>
    <label>
      Type
      <input name="type" value={filters.type ?? ''} autocomplete="off" />
    </label>
    <button type="submit">Filter</button>
  </form>
);

export const ListPage = ({
  overview,
  notifications,
  filters,
}: {
  overview: Overview;
  notifications: NotificationSummary[];
  filters: Filters;
}) => {
  const { failed, paused, emails, projects } = overview;
  const page = notifications.slice(0, PAGE_SIZE);
  const filtered = Boolean(filters.status ?? filters.type ?? filters.before);
  return (
    <Layout title="Notifications">
      <h1>
        {failed > 0
          ? `${plural(failed, 'notification', 'notifications')} did not arrive this week`
          : 'Nothing failed this week'}
      </h1>
      {failed > 0 && filters.status !== 'failed,expired' && (
        <p>
          <a href={link({ project: filters.project, status: 'failed,expired' })}>See which</a>
        </p>
      )}
      {emails.map(({ project, sent, limit }) => (
        <p class="quiet">
          {project} has used {sent} of its {limit} emails of today.
        </p>
      ))}
      {paused.length > 0 && (
        <ul class="notices">
          {paused.map(({ project, provider, until, reason }) => (
            <li>
              {PROVIDERS[provider]} is paused for {project} until {formatShort(until)}.{' '}
              {explain(reason)}
            </li>
          ))}
        </ul>
      )}
      <FilterForm filters={filters} projects={projects} />
      {page.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th scope="col">Asked for</th>
              <th scope="col">Notification</th>
              <th scope="col">State</th>
              <th scope="col">Attempts</th>
            </tr>
          </thead>
          <tbody>
            {page.map((notification) => (
              <Row notification={notification} />
            ))}
          </tbody>
        </table>
      ) : (
        <div class="empty">
          {filtered ? (
            <p>
              No notification matches. <a href="/">See them all</a>
            </p>
          ) : projects.length > 0 ? (
            <p>No application has asked for a notification yet.</p>
          ) : (
            <p>
              There are no projects yet. Add one with <code>recado-server project create</code>.
            </p>
          )}
        </div>
      )}
      {notifications.length > PAGE_SIZE && (
        <a class="next" href={link({ ...filters, before: page.at(-1)!.cursor })}>
          Older notifications
        </a>
      )}
    </Layout>
  );
};

const FALLBACKS = {
  waiting: (at: string) => `Email at ${at} if no device confirms`,
  sent: () => 'Email sent, as no device confirmed',
  cancelled: () => 'Email not needed, a device confirmed',
};

const Attempts = ({
  attempts,
}: {
  attempts: NotificationPage['deliveries'][number]['attempts'];
}) => {
  const earlier = attempts.length - LONGEST_HISTORY;
  return (
    <>
      {earlier > 0 && (
        <p class="quiet">
          {plural(earlier, 'earlier attempt is', 'earlier attempts are')} not shown. The first was
          on {formatMoment(attempts[0]!.startedAt)}.
        </p>
      )}
      {attempts.length > 0 && (
        <ol>
          {attempts.slice(-LONGEST_HISTORY).map(({ startedAt, result, code }) => (
            <li>
              <Mark result={result} />
              <span>{formatMoment(startedAt)}</span>
              <span>
                {result ? RESULTS[result] : 'On its way'}
                {explain(code) && <span class="reason">{explain(code)}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </>
  );
};

export const DetailPage = ({ notification }: { notification: NotificationPage }) => {
  const { fallback, fallbackAt, confirmedAt, status, purged } = notification;
  const undelivered = status === 'failed' || status === 'expired';
  return (
    <Layout title={notification.type}>
      <h1>{notification.type}</h1>
      <p>
        <Status status={status} />
      </p>
      {undelivered && !purged && (
        <form method="post" action={`/notifications/${notification.id}/resend`}>
          <button class="main" type="submit">
            Send again
          </button>
        </form>
      )}
      {undelivered && purged && (
        <p class="quiet">Its text has been erased, so it cannot be sent again.</p>
      )}
      <dl>
        <dt>Project</dt>
        <dd>{notification.project}</dd>
        <dt>For</dt>
        <dd>{notification.userRef ?? 'An address, without a user'}</dd>
        <dt>Priority</dt>
        <dd>{notification.priority}</dd>
        <dt>Asked for</dt>
        <dd>{formatMoment(notification.createdAt)}</dd>
        <dt>Expires</dt>
        <dd>{formatMoment(notification.expiresAt)}</dd>
        {fallback && fallbackAt && (
          <>
            <dt>Fallback</dt>
            <dd>{FALLBACKS[fallback](formatMoment(fallbackAt))}</dd>
          </>
        )}
        {confirmedAt && (
          <>
            <dt>Confirmed</dt>
            <dd>{formatMoment(confirmedAt)}</dd>
          </>
        )}
        <dt>Identifier</dt>
        <dd>{notification.id}</dd>
      </dl>
      {notification.deliveries.length === 0 && (
        <div class="empty">
          <p>The person had no device to send it to.</p>
        </div>
      )}
      {notification.deliveries.map((delivery) => (
        <section class="delivery">
          <header>
            <h2>{PROVIDERS[delivery.provider]}</h2>
            <Status status={delivery.status} />
          </header>
          {explain(delivery.code) && <p>{explain(delivery.code)}</p>}
          {delivery.providerEvent && (
            <p class="quiet">Last report of the provider: {delivery.providerEvent}</p>
          )}
          {delivery.status === 'pending' && (
            <p class="quiet">Next attempt: {formatMoment(delivery.dueAt)}</p>
          )}
          <Attempts attempts={delivery.attempts} />
        </section>
      ))}
    </Layout>
  );
};

export const MessagePage = ({ title, children }: { title: string; children?: Child }) => (
  <Layout title={title}>
    <h1>{title}</h1>
    <p>{children}</p>
    <p>
      <a href="/">Back to the list</a>
    </p>
  </Layout>
);
