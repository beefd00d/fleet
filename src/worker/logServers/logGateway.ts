import type { LogServer } from '../../shared';

const answerMilliseconds = 10_000;

/** What a server answers to a request with this token. Null without an answer. */
async function askGateway(
  { address, port }: LogServer,
  { path, token, body, signal }: { path: string; token: string | null; body?: URLSearchParams; signal: AbortSignal },
): Promise<number | null> {
  try {
    const response = await fetch(`http://${address}:${port}${path}`, {
      method: 'POST',
      ...(token !== null && { headers: { Authorization: `Bearer ${token}` } }),
      ...(body && { body }),
      // The token must not follow to another address.
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(answerMilliseconds)]),
    });
    await response.body?.cancel();
    return response.status;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/** Without any line, so nothing is saved. */
const sendPath = '/insert/native?version=v1';
const readPath = '/select/logsql/query';
const nothing = () => new URLSearchParams({ query: '*', limit: '0', start: '1m' });

/** Of the gateway and the store themselves. Some say how they were started, and `/debug/pprof/` shows what is in their memory. */
const ownPaths = [
  '/',
  '/metrics',
  '/flags',
  '/health',
  '/-/healthy',
  '/-/reload',
  '/debug/pprof/',
  '/debug/pprof/cmdline',
  '/debug/pprof/heap',
  '/debug/pprof/goroutine?debug=1',
];

/** Whether it takes logs with this token. */
export const takesLogs = async (server: LogServer, token: string, signal: AbortSignal) =>
  (await askGateway(server, { path: sendPath, token, signal })) === 200;

/** What is wrong with the tokens of a log server: each must do its own work, and not that of the other. */
export async function findGatewayProblem(
  server: LogServer,
  { readToken, writeToken }: { readToken: string; writeToken: string },
  signal: AbortSignal,
): Promise<string | null> {
  const ask = (path: string, token: string | null) =>
    askGateway(server, { path, token, signal, ...(path === readPath && { body: nothing() }) });
  const sent = await ask(sendPath, writeToken);
  if (sent === null) return `Nothing responds at ${server.address} on port ${server.port}`;
  if (sent !== 200) return `The log server does not accept logs (HTTP ${sent})`;
  const read = await ask(readPath, readToken);
  if (read !== 200) return `The log server does not respond to queries (HTTP ${read ?? 'nothing'})`;
  const wrong: [string, string | null, string][] = [
    [sendPath, readToken, 'accepts logs with the token that may only read'],
    [readPath, writeToken, 'responds to queries with the token that may only send'],
    [sendPath, null, 'accepts logs without a token'],
    [readPath, null, 'responds to queries without a token'],
    ...ownPaths.map((path): [string, null, string] => [path, null, `responds at ${path} without a token`]),
  ];
  for (const [path, token, problem] of wrong) {
    const status = await ask(path, token);
    if (status === null) return `The log server stopped responding while Fleet tested it`;
    if (status < 400) return `The log server ${problem}`;
  }
  return null;
}
