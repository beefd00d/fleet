import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const logReadToken = 'c'.repeat(64);

/** The part of a log server that the setup of TrueNAS asks: whether a session is in the audit log. */
export interface FakeLogServer {
  /** One of its own, so that two can use the same port for syslog. */
  address: string;
  port: number;
  /** The IDs of the sessions whose lines arrived. */
  sessions: string[];
  /** What it was asked. */
  questions: string[];
  /** In place of its own answer. */
  answer: string | null;
  stop: () => Promise<void>;
}

const unauthorizedStatus = 401;

export async function startFakeLogServer(address: string): Promise<FakeLogServer> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (part: Buffer) => (body += part.toString()));
    request.on('end', () => {
      const query = new URLSearchParams(body).get('query') ?? '';
      fake.questions.push(query);
      if (request.headers.authorization !== `Bearer ${logReadToken}`) {
        response.writeHead(unauthorizedStatus).end();
        return;
      }
      const isThere = fake.sessions.some((session) => query.includes(JSON.stringify(session)));
      response.end(fake.answer ?? (isThere ? '{"_time":"2027-01-01T14:37:38.647Z"}\n' : ''));
    });
  });
  const fake: FakeLogServer = {
    address,
    port: 0,
    sessions: [],
    questions: [],
    answer: null,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  await new Promise<void>((resolve) => {
    server.listen(0, address, resolve);
  });
  fake.port = (server.address() as AddressInfo).port;
  return fake;
}
