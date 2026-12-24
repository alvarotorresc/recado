// Transactional email through the API of Brevo.
import { z } from 'zod';
import { call, isOutcome, retryAfter, type Providers } from './provider.js';

const sender = z.object({
  email: z.email(),
  name: z.string().min(1).max(70).optional(),
  replyTo: z.email().optional(),
});

export const brevoConfig = z.object({
  apiKey: z.string().min(1),
  senders: z.record(z.string(), sender).refine((senders) => 'default' in senders, {
    message: 'There has to be a sender called "default".',
  }),
  /** What Brevo has to present when it reports bounces. Without it they are not accepted. */
  webhookToken: z.string().min(20).optional(),
});

export function createBrevo(baseUrl = 'https://api.brevo.com'): Providers['brevo'] {
  return async (rawConfig, { content, deliveryId }, signal) => {
    const config = brevoConfig.parse(rawConfig);
    const from = config.senders[content.sender ?? 'default'];
    if (!from) return { result: 'permanent', code: 'unknown_sender' };
    const replyTo = content.replyTo ?? from.replyTo;

    const reply = await call(
      `${baseUrl}/v3/smtp/email`,
      {
        method: 'POST',
        headers: { 'api-key': config.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          sender: { email: from.email, ...(from.name && { name: from.name }) },
          ...(replyTo && { replyTo: { email: replyTo } }),
          to: [{ email: content.to }],
          subject: content.subject,
          ...(content.html && { htmlContent: content.html }),
          ...(content.text && { textContent: content.text }),
          // Brevo sends it back with each event, which is how a bounce finds its delivery.
          headers: { 'X-Mailin-custom': deliveryId },
        }),
      },
      signal,
    );
    if (isOutcome(reply)) return reply;

    const { status } = reply.response;
    if (reply.response.ok) {
      const { data } = z.object({ messageId: z.string() }).safeParse(reply.body);
      return { result: 'sent', code: 'sent', ...(data ? { messageId: data.messageId } : {}) };
    }
    if (status === 402) return { result: 'misconfigured', code: 'no_credits' };
    if (status === 401 || status === 403) {
      return { result: 'misconfigured', code: `http_${status}` };
    }
    if (status === 429 || status >= 500) {
      return { result: 'retry', code: `http_${status}`, ...retryAfter(reply.response) };
    }
    return { result: 'permanent', code: `http_${status}` };
  };
}
