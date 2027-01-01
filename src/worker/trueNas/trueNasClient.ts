import { connect as connectPlain } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { WebSocket } from 'ws';
import type { TrueNasProblem } from '../../shared';
import { hiddenText } from '../../server/secrets/hideSecrets';
import { cleanText } from '../../server/trueNas/plainText';
import type { TrueNasAccess } from '../../server/trueNas/trueNasAccess';

/** The JSON-RPC API over a WebSocket, which TrueNAS has since 25.04. The older REST API is gone in version 27. */
const apiPath = '/api/current';
const callMilliseconds = 10_000;
const handshakeMilliseconds = 10_000;
/** Longer than the login on the gateway may take, so that the two failures do not look the same. */
const handshakeBehindGatewayMilliseconds = 20_000;
/** Enough for some hundred disks. An answer without an end must not fill the memory. */
const mostAnswerBytes = 8 * 1024 * 1024;
const longestReason = 200;
const notFoundStatus = 404;

/** The message is a sentence for the owner, without secrets. */
export class TrueNasError extends Error {
  constructor(
    readonly kind: TrueNasProblem['kind'],
    message: string,
    /** Of a certificate that the owner has to confirm. */
    readonly fingerprint: string | null = null,
  ) {
    super(message);
  }
}

/** One answer did not come, and the connection still works, so the others can. */
export class SlowAnswerError extends TrueNasError {
  constructor(what: string) {
    super('unreachable', `${what}: TrueNAS did not respond in time`);
  }
}

/** The key is wrong, was revoked or was deleted, or belongs to another user. TrueNAS does not say which. */
export class RefusedKeyError extends TrueNasError {
  constructor() {
    super('key', 'TrueNAS refuses the API key. It is wrong, was revoked, or belongs to another user');
  }
}

const unreachable = (place: string) =>
  new TrueNasError(
    'unreachable',
    `TrueNAS does not respond at ${place}. Check that it is on, and its address and port`,
  );

/** Ends when TLS is ready. Nothing has been sent to TrueNAS then but the greeting of TLS. */
function openTls(socket: Duplex, place: string, limit: AbortSignal): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    // TrueNAS makes its own certificate, which no authority knows. `checkCertificate` compares its fingerprint instead.
    const secure = connectTls({ socket, rejectUnauthorized: false });
    const fail = () => {
      limit.removeEventListener('abort', fail);
      secure.destroy();
      socket.destroy();
      reject(unreachable(place));
    };
    if (limit.aborted) {
      fail();
      return;
    }
    limit.addEventListener('abort', fail, { once: true });
    socket.on('error', fail);
    secure.on('error', fail);
    secure.once('close', fail);
    secure.once('secureConnect', () => {
      limit.removeEventListener('abort', fail);
      resolve(secure);
    });
  });
}

/** Before the key is sent, so that nobody who stands in for TrueNAS gets it. */
function checkCertificate(socket: TLSSocket, { fingerprint: trusted }: TrueNasAccess) {
  // Empty when the other side showed none, whatever the type says.
  const { fingerprint256 } = socket.getPeerCertificate();
  const shown = fingerprint256 || null;
  if (!shown) throw new TrueNasError('answer', 'TrueNAS shows no certificate, so Fleet did not send the key');
  if (shown === trusted) return;
  const text = trusted
    ? 'TrueNAS shows a different certificate than the one you trusted, so Fleet did not send the key. If you renewed ' +
      'it, compare the fingerprint and trust it. If not, someone may be intercepting the connection between Fleet and TrueNAS'
    : 'Compare the TrueNAS certificate and trust it. Fleet sends the key only after that';
  throw new TrueNasError('certificate', text, shown);
}

interface Answer {
  result?: unknown;
  error?: { data?: { reason?: unknown } | null } | null;
}

export interface TrueNasClient {
  /** Throws a `TrueNasError` of the kind `answer` when TrueNAS refuses it, and a `SlowAnswerError` when no answer comes. */
  call: (method: string, parameters?: unknown[]) => Promise<unknown>;
  /** The next message of an event that TrueNAS sends by itself. */
  readEvent: (name: string) => Promise<unknown>;
}

/** A key of TrueNAS begins with its number, which is no secret. */
export const secretPartOf = (apiKey: string) => apiKey.slice(apiKey.indexOf('-') + 1);

/** Finds a secret with invisible signs in it too. */
function hideKnown(text: string, secrets: readonly string[]): string {
  const visible = text.replace(/\p{C}/gu, '');
  return secrets.some((secret) => visible.includes(secret))
    ? secrets.reduce((result, secret) => result.replaceAll(secret, hiddenText), visible)
    : text;
}

/**
 * Turns the messages of the socket into answers. Every wait ends when the socket does. Known secrets are taken out of
 * every answer here, before anything is cut, saved or logged, because TrueNAS could repeat them anywhere.
 */
function createClient(
  socket: WebSocket,
  { signal, secrets }: { signal: AbortSignal; secrets: () => string[] },
): TrueNasClient {
  const waiting = new Map<number | string, (answer: Answer) => void>();
  let lastId = 0;
  socket.on('message', (content: Buffer) => {
    let message: Answer & { id?: number; params?: { collection?: unknown; fields?: unknown } | null };
    try {
      const known = secrets();
      message = JSON.parse(content.toString(), (_, value: unknown) =>
        typeof value === 'string' ? hideKnown(value, known) : value,
      ) as typeof message;
    } catch {
      return;
    }
    const key = message.id ?? message.params?.collection;
    if (typeof key !== 'number' && typeof key !== 'string') return;
    waiting.get(key)?.(message.id === undefined ? { result: message.params?.fields } : message);
  });
  const wait = (key: number | string, what: string, start: () => void) =>
    new Promise<Answer>((resolve, reject) => {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(callMilliseconds)]);
      const finish = () => {
        waiting.delete(key);
        limit.removeEventListener('abort', fail);
        socket.off('close', fail);
      };
      const fail = () => {
        finish();
        const isConnected = socket.readyState === WebSocket.OPEN && !signal.aborted;
        reject(
          isConnected
            ? new SlowAnswerError(what)
            : new TrueNasError('unreachable', `TrueNAS stopped responding while Fleet requested ${what}`),
        );
      };
      if (limit.aborted || socket.readyState !== WebSocket.OPEN) {
        fail();
        return;
      }
      limit.addEventListener('abort', fail, { once: true });
      socket.once('close', fail);
      waiting.set(key, (answer) => {
        finish();
        resolve(answer);
      });
      start();
    });
  const call: TrueNasClient['call'] = async (method, parameters = []) => {
    lastId += 1;
    const id = lastId;
    const { result, error } = await wait(id, method, () =>
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: parameters })),
    );
    if (!error) return result;
    const reason = error.data?.reason;
    throw new TrueNasError(
      'answer',
      `${method}: ${typeof reason === 'string' ? cleanText(reason, longestReason) : 'TrueNAS refused it without a reason'}`,
    );
  };
  return {
    call,
    readEvent: async (name) => {
      const event = wait(name, name, () => undefined);
      // The call says better why it failed than an event that never comes.
      event.catch(() => undefined);
      await call('core.subscribe', [name]);
      return (await event).result;
    },
  };
}

function openWebSocket(secure: TLSSocket, { address, port }: TrueNasAccess, place: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`wss://${address}:${port}${apiPath}`, {
      createConnection: () => secure,
      handshakeTimeout: handshakeMilliseconds,
      maxPayload: mostAnswerBytes,
      followRedirects: false,
      perMessageDeflate: false,
    });
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (request, { statusCode }) => {
      request.destroy();
      reject(
        new TrueNasError(
          'answer',
          statusCode === notFoundStatus
            ? `The server at ${place} has no API that Fleet supports. Fleet needs TrueNAS 25.04 or newer`
            : `The server at ${place} does not provide the TrueNAS API (HTTP ${statusCode})`,
        ),
      );
    });
    // Also after it has opened: without a listener an error would stop the worker.
    socket.on('error', () => reject(unreachable(place)));
  });
}

const refusals: Readonly<Record<string, string>> = {
  EXPIRED: 'The API key has expired. Create a new one in TrueNAS',
  OTP_REQUIRED: 'TrueNAS requires a second factor, which an API key cannot provide. Use a user without one',
};

async function logIn(client: TrueNasClient, { username, apiKey }: TrueNasAccess) {
  const answer = await client.call('auth.login_ex', [{ mechanism: 'API_KEY_PLAIN', username, api_key: apiKey }]);
  const type = (answer as { response_type?: unknown } | null)?.response_type;
  if (type === 'SUCCESS') return;
  if (type === 'AUTH_ERR') throw new RefusedKeyError();
  const text = typeof type === 'string' ? refusals[type] : undefined;
  throw text
    ? new TrueNasError('key', text)
    : new TrueNasError('answer', 'TrueNAS responded to the login in a way that Fleet does not recognize');
}

interface TrueNasConnectionOptions {
  signal: AbortSignal;
  stream?: Duplex;
  /** To take out of every answer, beside the key itself. */
  secrets?: Iterable<string>;
}

/** Connects, checks the certificate and logs in, and closes everything when `work` ends. `stream` is a way through a home gateway. */
export async function withTrueNas<Result>(
  access: TrueNasAccess,
  { signal, stream, secrets }: TrueNasConnectionOptions,
  work: (client: TrueNasClient) => Promise<Result>,
): Promise<Result> {
  const { address, port } = access;
  const place = `${address}:${port}`;
  const plain = stream ?? connectPlain({ host: address, port });
  let socket: WebSocket | undefined;
  try {
    const longest = stream ? handshakeBehindGatewayMilliseconds : handshakeMilliseconds;
    const secure = await openTls(plain, place, AbortSignal.any([signal, AbortSignal.timeout(longest)]));
    checkCertificate(secure, access);
    socket = await openWebSocket(secure, access, place);
    const ownSecrets = [access.apiKey, secretPartOf(access.apiKey)];
    // Asked for each answer, because a new key is a secret only after it was made.
    const client = createClient(socket, {
      signal,
      secrets: () => [...ownSecrets, ...(secrets ?? [])].filter(Boolean),
    });
    await logIn(client, access);
    return await work(client);
  } finally {
    socket?.terminate();
    plain.destroy();
  }
}
