import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import recorded from './recorded/trueNas.json' with { type: 'json' };

export const { degradedPools, degradedAlert, failedReplication, replicationAlert } = recorded;
export const trueNasUser = 'fleet';
export const trueNasKeyText = `1-${'k'.repeat(64)}`;

/** Made for each run, because a private key does not belong in the repository. */
function makeCertificate() {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-certificate-'));
  try {
    const [key, certificate] = ['key', 'certificate'].map((name) => join(directory, name)) as [string, string];
    const parameters = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2'];
    const files = ['-subj', '/CN=localhost', '-keyout', key, '-out', certificate];
    execFileSync('openssl', ['req', '-x509', ...parameters, ...files], { stdio: 'ignore' });
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(certificate, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true });
  }
}

export interface FakeTrueNas {
  port: number;
  fingerprint: string;
  /** By method. A method without an answer is refused, as one that the key may not call. */
  answers: Record<string, unknown>;
  /** By method, before `answers`: gives an answer from what was sent, or throws to refuse it. */
  handlers: Record<string, (parameters: unknown[], username: string) => unknown>;
  /** Those that can log in beside `trueNasKeyText`. */
  keys: { username: string; key: string }[];
  /** What the login says. */
  loginResult: string | null;
  /** The methods that were called, in their order. */
  calls: string[];
  /** Never answers a call while this is true. */
  isSilent: boolean;
  /** Those that get no answer, while the others do. */
  silentMethods: string[];
  /** Everything that came in after TLS, also when it was no call. */
  received: string[];
  /** As an older version, which has another API. */
  isOld: boolean;
  changeCertificate: () => void;
  /** Cuts every connection, as a loss of power does. */
  disconnect: () => void;
  stop: () => Promise<void>;
}

const notFoundStatus = 404;
const callFailed = -32001;

/** Plays the JSON-RPC API of TrueNAS 25.10.10 with the answers in `tests/recorded/trueNas.json`. */
export async function startFakeTrueNas(): Promise<FakeTrueNas> {
  const certificate = makeCertificate();
  const server = createServer(certificate, (_, response) => response.writeHead(notFoundStatus).end());
  const sockets = new WebSocketServer({ noServer: true });
  const fake: FakeTrueNas = {
    port: 0,
    fingerprint: new X509Certificate(certificate.cert).fingerprint256,
    answers: structuredClone(recorded.answers),
    loginResult: null,
    handlers: {},
    keys: [],
    calls: [],
    isSilent: false,
    silentMethods: [],
    received: [],
    isOld: false,
    changeCertificate: () => {
      const next = makeCertificate();
      server.setSecureContext(next);
      fake.fingerprint = new X509Certificate(next.cert).fingerprint256;
    },
    disconnect: () => sockets.clients.forEach((client) => client.terminate()),
    stop: () =>
      new Promise((resolve) => {
        fake.disconnect();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  const usernames = new WeakMap<WebSocket, string>();
  const answer = (socket: WebSocket, text: string) => {
    fake.received.push(text);
    const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: unknown[] };
    fake.calls.push(method);
    if (fake.isSilent || fake.silentMethods.includes(method)) return;
    const send = (message: object) => socket.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
    if (method === 'auth.login_ex') {
      const [login] = params as [{ username: string; api_key: string }];
      const isRight = [{ username: trueNasUser, key: trueNasKeyText }, ...fake.keys].some(
        ({ username, key }) => login.username === username && login.api_key === key,
      );
      usernames.set(socket, login.username);
      send({ id, result: { response_type: fake.loginResult ?? (isRight ? 'SUCCESS' : 'AUTH_ERR') } });
    } else if (method === 'core.subscribe') {
      send({ id, result: 'subscription' });
      const collection = params[0];
      send({ method: 'collection_update', params: { msg: 'added', collection, fields: recorded.live } });
    } else if (method in fake.handlers) {
      try {
        send({ id, result: fake.handlers[method]?.(params, usernames.get(socket) ?? '') });
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'refused';
        send({ id, error: { code: callFailed, message: 'Method call error', data: { reason } } });
      }
    } else if (method in fake.answers) send({ id, result: fake.answers[method] });
    else {
      const data = { errname: 'EACCES', reason: '[EACCES] Not authorized' };
      send({ id, error: { code: callFailed, message: 'Method call error', data } });
    }
  };
  server.on('upgrade', (request, socket, head) => {
    if (fake.isOld || request.url !== '/api/current') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) =>
      client.on('message', (content: Buffer) => answer(client, content.toString())),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  fake.port = (server.address() as AddressInfo).port;
  return fake;
}
