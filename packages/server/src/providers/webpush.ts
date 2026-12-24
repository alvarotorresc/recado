// Web Push (RFC 8030, 8291 and 8292), straight to the push service of each browser.
import { generateRequestDetails } from 'web-push';
import { z } from 'zod';
import { call, isOutcome, retryAfter, type Providers } from './provider.js';

export const webpushConfig = z.object({
  /** How the push services can reach whoever runs this: a mailto: or https: address. */
  subject: z.string().regex(/^(mailto:|https:\/\/)/),
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
});

const DEFAULT_HOSTS = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  '*.push.apple.com',
  '*.notify.windows.com',
];

/**
 * The endpoint comes from a browser, and this service calls it from inside its network.
 * Only the hosts of known push services are accepted.
 */
export function createEndpointCheck(extraHosts: string[] = []): (endpoint: string) => boolean {
  const hosts = [...DEFAULT_HOSTS, ...extraHosts];
  return (endpoint) => {
    const { host } = new URL(endpoint);
    return hosts.some((allowed) =>
      allowed.startsWith('*.') ? host.endsWith(allowed.slice(1)) : host === allowed,
    );
  };
}

export function createWebPush(isAllowed: (endpoint: string) => boolean): Providers['webpush'] {
  return async (rawConfig, subscription, message, signal) => {
    if (!isAllowed(subscription.endpoint)) {
      return { result: 'permanent', code: 'endpoint_not_allowed' };
    }
    const vapidDetails = webpushConfig.parse(rawConfig);
    const { title, body, data, collapseKey } = message.content;

    let request;
    try {
      request = generateRequestDetails(
        subscription,
        JSON.stringify({
          title,
          body,
          data,
          ...(message.ackToken && { recadoAck: message.ackToken }),
        }),
        {
          vapidDetails,
          TTL: message.ttlSeconds,
          urgency: message.urgent ? 'high' : 'normal',
          ...(collapseKey && { topic: collapseKey }),
        },
      );
    } catch {
      // The keys of the subscription have the right length but are not a point of the curve,
      // or the ones of the project are wrong. The second is checked when they are stored.
      return { result: 'permanent', code: 'invalid_subscription', gone: true };
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (name !== 'Content-Length') headers.set(name, String(value));
    }
    const reply = await call(
      request.endpoint,
      { method: 'POST', headers, body: new Uint8Array(request.body) },
      signal,
    );
    if (isOutcome(reply)) return reply;

    const { status } = reply.response;
    if (status >= 200 && status < 300) return { result: 'sent', code: 'sent' };
    if (status === 404 || status === 410) {
      return { result: 'permanent', code: 'unregistered', gone: true };
    }
    if (status === 429 || status >= 500) {
      return { result: 'retry', code: `http_${status}`, ...retryAfter(reply.response) };
    }
    // 401 and 403 included: the usual cause is one subscription made with other keys, which
    // is no reason to stop sending to the rest.
    return { result: 'permanent', code: `http_${status}` };
  };
}
