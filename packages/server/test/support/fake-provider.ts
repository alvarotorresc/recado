// An HTTP server that stands in for Firebase, Brevo and the push services.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json: () => any;
}

export interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}
/** Null leaves the request without an answer. */
export type Reply = (request: Received) => Answer | null | Promise<Answer | null>;

export interface FakeProvider {
  url: string;
  requests: Received[];
  reply: Reply;
  close: () => Promise<void>;
}

export async function startFakeProvider(reply: Reply): Promise<FakeProvider> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const received: Received = {
        method: request.method!,
        path: request.url!,
        headers: request.headers,
        body,
        json: () => JSON.parse(body.toString('utf8')) as unknown,
      };
      fake.requests.push(received);
      void Promise.resolve(fake.reply(received)).then((answer) => {
        if (!answer) return;
        response.writeHead(answer.status, {
          'content-type': 'application/json',
          ...answer.headers,
        });
        response.end(answer.body === undefined ? '' : JSON.stringify(answer.body));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const fake: FakeProvider = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: [],
    reply,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return fake;
}
