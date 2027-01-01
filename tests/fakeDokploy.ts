import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import recorded from './recorded/dokploy.json' with { type: 'json' };

export const [readOnlyKey, setupKey] = ['read-only-key-0123456789', 'setup-key-0123456789abcd'];
export const dokployAnswers = recorded;
const notForReadOnlyKeys = ['server.all', 'sshKey.all', 'certificates.all'];

/** Dokploy with one server `copper`, and a project with an application and a Compose service on it and a database on Dokploy's own server. */
export async function startFakeDokploy() {
  const requests: { method: string; path: string; search: string; key: string; body: unknown }[] = [];
  /** By the name of the call. Comes before what was recorded. */
  const answers = new Map<string, (response: ServerResponse, body: unknown) => unknown>();
  const answerRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const { pathname, search } = new URL(request.url ?? '/', 'http://localhost');
    const path = pathname.replace('/api/', '');
    const key = String(request.headers['x-api-key']);
    const sent = await text(request);
    const body: unknown = sent ? JSON.parse(sent) : null;
    requests.push({ method: request.method ?? '', path, search, key, body });
    const refuse = (status: number) => response.writeHead(status).end('{"message":"Unauthorized"}');
    if (![readOnlyKey, setupKey].includes(key)) return refuse(401);
    if (key === readOnlyKey && notForReadOnlyKeys.includes(path)) return refuse(401);
    if (key === readOnlyKey && request.method === 'POST') return refuse(403);
    const answer = answers.get(path);
    if (answer) return answer(response, body);
    const known: Record<string, unknown> = key === setupKey ? recorded.setupKey : recorded.readKey;
    // Any other key is told only that the request is not complete.
    if (request.method === 'POST' && Object.keys(body as object).length === 0) return refuse(400);
    const found = path === 'server.all' ? known['server.withSSHKey'] : known[path];
    return found === undefined ? refuse(404) : response.end(JSON.stringify(found));
  };
  const server = createServer((request, response) => void answerRequest(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    address,
    readAccess: { address, key: readOnlyKey },
    setupAccess: { address, key: setupKey },
    requests,
    answers,
    answerWith: (path: string, value: unknown) =>
      answers.set(path, (response) => response.end(typeof value === 'string' ? value : JSON.stringify(value))),
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
export type FakeDokploy = Awaited<ReturnType<typeof startFakeDokploy>>;
