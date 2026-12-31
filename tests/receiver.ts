import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReceivedMessage {
  path: string;
  headers: IncomingHttpHeaders;
  content: Record<string, unknown>;
}

export interface Receiver {
  address: string;
  received: ReceivedMessage[];
  /** How it answers from now on. */
  answer: (response: ServerResponse) => void;
  stop: () => Promise<void>;
}

export const answerWith =
  (status: number, headers: Record<string, string> = {}) =>
  (response: ServerResponse) =>
    void response.writeHead(status, headers).end();
export const neverAnswer = () => undefined;

/** Stands in for a webhook, for ntfy and for Discord: it takes every message, at any path. */
export async function startReceiver(): Promise<Receiver> {
  const receiver: Receiver = { address: '', received: [], answer: answerWith(200), stop };
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      const content = JSON.parse(text) as Record<string, unknown>;
      receiver.received.push({ path: request.url ?? '', headers: request.headers, content });
      receiver.answer(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  receiver.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return receiver;

  function stop() {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export const exampleDiscordPath = '/api/webhooks/123456/example-Token_1';
export const exampleDiscordAddress = `https://discord.com${exampleDiscordPath}`;
