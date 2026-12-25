# recado-server

A self-hosted service that delivers the notifications of your applications: to Android through Firebase, to browsers through Web Push, and by email through Brevo. An application asks for a notification over HTTP and gets an answer at once. The service stores it, sends it, retries when a provider fails and remembers what happened.

Each application still decides who is notified, when, and with which words. The service knows nothing about your users beyond an identifier you choose. What it takes off your applications is the part that is always the same: device tokens, credentials, the formats and errors of each provider, retries and history.

It runs on Node.js 22.12 or later and Postgres 15 or later, and its jobs go through [recado](../queue/README.md), the queue of this repository.

## Run it

From the root of a clone:

```sh
docker build -f packages/server/Dockerfile -t recado-server .
export POSTGRES_PASSWORD=$(openssl rand -hex 16)
export RECADO_ENCRYPTION_KEY=$(docker run --rm recado-server secret)
docker compose -f packages/server/compose.yaml up -d --wait
```

**Keep the encryption key, and keep it apart from the backups of the database.** Without it, credentials, device tokens and pending texts cannot be read again.

Add an application. The command prints its API key, which is shown only once:

```sh
alias recado-server='docker compose -f packages/server/compose.yaml exec -T recado node dist/cli.js'
recado-server project create shop
```

Give it the credentials of the providers it uses. They are read from standard input and stored encrypted:

```sh
recado-server credentials set shop fcm < service-account.json   # as downloaded from Firebase
recado-server credentials set shop webpush < webpush.json
recado-server credentials set shop brevo < brevo.json
```

`webpush.json` is `{ "subject": "mailto:you@example.com", "publicKey": "…", "privateKey": "…" }`, with the keys printed by `recado-server vapid`.

`brevo.json` is:

```json
{
  "apiKey": "…",
  "senders": {
    "default": { "email": "hello@shop.example", "name": "Shop" },
    "billing": { "email": "billing@shop.example", "replyTo": "help@shop.example" }
  },
  "webhookToken": "at least 20 random characters, only to receive bounces"
}
```

## Use it

From TypeScript, with [the client](../client/README.md). From anything else:

```sh
curl http://localhost:8080/v1/notifications \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Idempotency-Key: order-sent:42' \
  -d '{
    "type": "order.sent",
    "userRef": "user-7",
    "push": { "title": "Your order is on its way", "data": { "orderId": "42" } },
    "email": { "to": "ana@example.com", "subject": "Your order is on its way", "text": "It arrives tomorrow." }
  }'
```

```json
{ "id": "0b9d…", "status": "pending" }
```

| Route                                | What it does                                                           |
| ------------------------------------ | ---------------------------------------------------------------------- |
| `POST /v1/notifications`             | Asks for a notification. Needs `Idempotency-Key`                       |
| `POST /v1/notifications/batch`       | Up to 100, each with its `idempotencyKey`. Each is accepted or refused |
| `POST /v1/confirmations`             | Says that a device showed the push of an `idempotencyKey`              |
| `GET /v1/notifications/{id}`         | Its state, deliveries and attempts. Never the texts or the address     |
| `POST /v1/notifications/{id}/resend` | Tries a failed or expired one again                                    |
| `PUT /v1/devices`                    | Registers a phone or a browser, or says that it is still in use        |
| `DELETE /v1/devices`                 | Removes it, with `{ "target": "<token or endpoint>" }`                 |
| `PUT /v1/users/{userRef}/devices`    | Leaves a person with exactly these `devices`                           |
| `DELETE /v1/users/{userRef}`         | Erases a person: devices, notifications and bounced addresses          |
| `GET /v1/stats`                      | The last 7 days, paused providers and emails used today                |

### Fields of a notification

| Field        | Default  | Meaning                                                                         |
| ------------ | -------- | ------------------------------------------------------------------------------- |
| `type`       | required | Your name for this kind of notification                                         |
| `userRef`    | none     | Whose devices get the push. Needed for `push`                                   |
| `push`       | none     | `title`, `body`, `data` (texts only), `collapseKey`, `channelId` and `dataOnly` |
| `email`      | none     | `to`, `subject`, `html` or `text`, `sender` and `replyTo`                       |
| `fallback`   | none     | `{ "afterSeconds": 180, "unless": "confirmed" }`: see below                     |
| `priority`   | `normal` | `urgent`, `transactional` or `normal`                                           |
| `ttlSeconds` | 1 day    | After this it is not delivered any more                                         |

With `push` and `email` and no `fallback`, both are sent. A push without a `title` shows nothing: it only carries `data` to the application, and is not sent to Web Push, where every message has to be shown.

With `dataOnly`, a push reaches an Android application as data, with `title`, `body` and `channelId` among it, and the application shows it. It is for applications that draw their own notifications, with buttons for example. Browsers already work that way.

`replyTo` is where the answers to that one email go, such as the person who wrote the message it is about. Without it, they go to the `replyTo` of the sender, if it has one. Whoever gets the email sees that address, so only send one its owner agreed to share.

### Email only when the push does not arrive

With a `fallback`, the email is held back. If no device confirms the push within `afterSeconds`, counted from the request, the email goes out. It goes at once if the person has no device or every device turns out to be gone.

The push of such a notification arrives with a `recadoAck` value in its data. The application on the device shows the notification and sends that value back:

```http
POST https://<public address>/v1/acks
Content-Type: application/json

{ "token": "<recadoAck>" }
```

On Android the push arrives as data only, with `title`, `body` and `channelId` among the data, because a push that the system shows by itself does not wake the application up. The answer is always `204`, whether the token is real or not.

An application whose devices already tell it that a push arrived does not need any of this on them: it can say so itself with `POST /v1/confirmations`.

Not every message deserves an email because a phone was off for three minutes. With `"unless": "accepted"`, a push that some push service accepted is enough: nothing has to be confirmed, the push can wait for its device until the notification expires, and the email goes out only if there is no device, all of them are gone or no push service has taken it within `afterSeconds`.

## What it promises

1. **An accepted notification is not lost.** Each of its deliveries ends as sent, expired or failed with a code.
2. **Asking twice creates one.** The same key with the same content returns the first notification; with other content, `409`. This holds for as long as the history is kept.
3. **What expires does not arrive late.** The remaining time is also given to Firebase and Web Push.
4. **The email of a fallback goes out unless a confirmation came first.** Never the email and then a push that had been waiting here.
5. **An application never sees anything of another one.**

## What it does not promise

- **That the person sees it.** `sent` means that the provider accepted it. The phone may be off or have notifications disabled.
- **Exactly once.** If the process dies after calling a provider and before writing it down, no provider can say whether the message went out. It is sent again: a repeated notification is a nuisance, and a lost one can matter. After the third time in doubt it is set aside as failed with the code `unknown`.
- **One message for each fallback.** If the confirmation is lost on its way, both the push and the email arrive. With a fallback that went out and was never confirmed, the notification is `sent` only if the email was.
- **Order** between notifications.

## When a provider fails

- A passing failure is retried with growing waits, from 10 seconds to 1 hour, until the notification expires. `Retry-After` is obeyed. Only the destination that failed is retried.
- After 5 failures in a row Firebase or Brevo is paused for that application, first for 1 minute and at most for 15. What waits is not lost, only delayed.
- Rejected or missing credentials also pause it, with an error in the log, until they are fixed or the notifications expire.
- A browser whose push service refuses the keys of the application fails alone if other browsers accept them, as it subscribed with older ones.
- A device that no longer exists is forgotten. If the application lists it again among all those of a person, it stays forgotten; registering it on its own brings it back.
- An address that bounces for good or complains is not written to again while the history is kept. For this, add a webhook in Brevo for transactional events, pointing at `https://<public address>/hooks/brevo/<project>` with the `webhookToken` as bearer token.
- Emails have a daily limit for each application, 300 by default, counted in UTC. `normal` notifications can use 80 % of it; the rest is kept for the others. What does not fit waits for the next day.

## Two ports

- **8080, the API.** For your applications, on a private network. Do not publish it.
- **8081, the public one.** Only `/v1/acks` and `/hooks/brevo/…`. Put it behind a proxy with TLS if you use fallbacks or bounces. Otherwise it does not have to be reachable either.

Both answer `/healthz`. The one of the API also checks the database.

## Personal data

- Texts, addresses, device tokens and credentials are stored encrypted with AES-256-GCM. What has to be searched is found by a keyed digest.
- Texts and addresses are erased 72 hours after a notification ends, and the history after 60 days. Devices not registered again in 270 days are forgotten.
- The log carries identifiers and codes, never texts, addresses or tokens. `userRef` is stored as you send it, so use an opaque identifier and not an email.

These times are settings of each project:

```sh
recado-server project set shop content-hours 24
```

The settings are `content-hours`, `history-days`, `device-days`, `max-devices` (10 for each person) and `email-limit`.

## Configuration

| Variable                | Default   | Meaning                                                    |
| ----------------------- | --------- | ---------------------------------------------------------- |
| `DATABASE_URL`          | required  | A database of its own. The service creates its tables      |
| `RECADO_ENCRYPTION_KEY` | required  | 32 bytes in base64                                         |
| `HOST`                  | `0.0.0.0` | Address to listen on                                       |
| `PORT`                  | `8080`    | The API                                                    |
| `PUBLIC_PORT`           | `8081`    | Confirmations and bounces                                  |
| `CONCURRENCY`           | `8`       | Deliveries at the same time                                |
| `WEBPUSH_HOSTS`         | none      | More push services to accept, by host, separated by commas |

Subscriptions are only accepted for the push services of Chrome, Firefox, Safari and Edge. The address comes from a browser and the service calls it from inside your network, so it cannot be just any address.

Several copies can run on the same database. `recado-server --help` lists the commands, among them those that add and revoke API keys: an application can have two at once while you change them.

## How it is tested

Against a real Postgres, with HTTP servers that stand in for the providers. What is sent to Web Push is opened in the tests with a decryption written from the RFC, not with the library that encrypts it. `pnpm test:torture` kills the service over and over under load, takes the database away and makes the provider fail, hang and recover, and then checks that every email arrived and that only those left in doubt were repeated.

It has not been run yet against the real Firebase or Brevo.

## License

[MIT](LICENSE)
