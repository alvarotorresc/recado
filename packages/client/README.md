# recado-client

Typed client for the [recado notification service](../server/README.md). It has no dependencies and needs Node.js 22.12 or later.

```ts
import { RecadoClient } from 'recado-client';

const recado = new RecadoClient({ url: 'http://recado:8080', apiKey: process.env.RECADO_API_KEY! });

await recado.registerDevice({ userRef: 'user-7', provider: 'fcm', platform: 'android', token });

await recado.notify({
  idempotencyKey: 'order-sent:42',
  type: 'order.sent',
  userRef: 'user-7',
  push: { title: 'Your order is on its way', data: { orderId: '42' } },
});
```

The other methods are `notifyMany`, `getNotification`, `confirm`, `replaceDevices`, `removeDevice` and `forgetUser`.

## When it fails

Every failure is a `RecadoError` with a `code`, the `status` and `retryable`. Repeating a request is always safe, as the idempotency key keeps it from creating a second notification. The client does not retry by itself: call it from a job of a queue, so that the notification also survives a restart of your application.

With [recado](../queue/README.md):

```ts
worker.handle(notifyOrderSent, async ({ payload }) => {
  try {
    await recado.notify(buildNotification(payload));
  } catch (error) {
    if (error instanceof RecadoError && !error.retryable) {
      throw new PermanentError(error.message);
    }
    throw error;
  }
});
```

The identifiers and texts have to be the same each time. If the text depends on data that may have changed since the first attempt, the service answers `idempotency_conflict`, which means that the first request had been accepted.

## License

[MIT](LICENSE)
