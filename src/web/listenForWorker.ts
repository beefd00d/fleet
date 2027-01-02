import { randomBytes } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { createServer, request as requestHttp, type RequestListener } from 'node:http';
import { describeError, writeLog } from '../server/log';
import { healthPath } from '../shared/webHealth';

const lookMilliseconds = 10_000;
/** The worker waits no longer than this either. */
const limitMilliseconds = 5_000;
const largestHeaderBytes = 4_096;
const notFound = 404;

/**
 * Lets the worker ask whether the web app works. Through a file that only the two containers have, because neither may join the network of
 * the other: see "The worker asks the web app" in `docs/security.md`. It passes on nothing but the health request.
 * Never stops the web app: without it only the heartbeat is missing. Returns what ends it.
 */
export function listenForWorker(answer: RequestListener, socketFile: string) {
  const limits = {
    headersTimeout: limitMilliseconds,
    requestTimeout: limitMilliseconds,
    connectionsCheckingInterval: limitMilliseconds,
    maxHeaderSize: largestHeaderBytes,
  };
  /** The path that this process asks for right now, and whether it came here. */
  let ownQuestion = { path: '', hasArrived: false };
  const server = createServer(limits, (request, response) => {
    if (request.url === ownQuestion.path) ownQuestion.hasArrived = true;
    if (request.method === 'GET' && request.url === healthPath) answer(request, response);
    else response.writeHead(notFound).end();
  });
  server.timeout = limitMilliseconds;
  server.maxRequestsPerSocket = 1;
  // The web app ends when its port is closed, and does not wait for this.
  server.unref();
  server.on('connection', (connection) => connection.unref());

  let isReported = false;
  const report = (error: unknown) => {
    if (!isReported) {
      writeLog('warning', 'The worker cannot ask whether the web app works, so it sends no heartbeat', {
        error: describeError(error),
      });
    }
    isReported = true;
  };

  /**
   * Whether a request through the file arrives in this process. What the file looks like proves nothing, because another process can replace
   * it right after it was made. Neither would a secret in the answer, which anybody who can open the file could read and repeat.
   */
  const askOnce = () =>
    new Promise<'arrived' | 'lost' | 'silent'>((resolve) => {
      const question = { path: `/${randomBytes(16).toString('hex')}`, hasArrived: false };
      ownQuestion = question;
      const limit = AbortSignal.timeout(limitMilliseconds);
      const request = requestHttp({ socketPath: socketFile, path: question.path, agent: false, signal: limit });
      const end = () => {
        resolve(question.hasArrived ? 'arrived' : limit.aborted ? 'silent' : 'lost');
        request.destroy();
      };
      request.on('socket', (socket) => socket.unref());
      request.once('response', end);
      request.on('error', end);
      // An answer that switches the protocol (101) ends with this event alone.
      request.once('close', end);
      request.end();
    });
  /** Silence can also mean that this process was busy for that long, so it asks a second time. */
  const isOwnFile = async () => {
    const outcome = await askOnce();
    return (outcome === 'silent' ? await askOnce() : outcome) === 'arrived';
  };

  let isChecking = false;
  let isEnded = false;
  /** Makes the file again when it is not the own one. */
  const check = async (isNew: boolean) => {
    if (isChecking) return;
    isChecking = true;
    const isOwn = server.listening && (await isOwnFile());
    isChecking = false;
    if (isOwn || isEnded) return;
    if (server.listening) {
      writeLog(
        'warning',
        'The file through which the worker asks the web app was removed or replaced. Fleet makes it again',
      );
    }
    // Not at once after it was made, because whoever replaces it each time would keep this process busy.
    if (isNew) return;
    server.close(listen);
    // Open connections would hold up the line above.
    server.closeAllConnections();
  };

  // Made under another name, so that the path never leads to a file that is not ready.
  const newFile = `${socketFile}.new`;
  const listen = () => {
    try {
      // Left behind by a process that was killed. Nobody can listen while it is there.
      rmSync(newFile, { force: true });
      server.listen(newFile);
    } catch (error) {
      report(error);
    }
  };
  server.on('error', report);
  server.on('listening', () => {
    try {
      renameSync(newFile, socketFile);
      isReported = false;
      void check(true);
    } catch (error) {
      report(error);
      server.close();
    }
  });
  listen();

  const look = setInterval(() => void check(false), lookMilliseconds).unref();

  return () => {
    isEnded = true;
    clearInterval(look);
    server.close();
    server.closeAllConnections();
  };
}
