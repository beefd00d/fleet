import { lstatSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { describeError, writeLog } from '../server/log';
import { healthPath } from '../shared/webHealth';

const lookMilliseconds = 10_000;
/** The worker waits no longer than this either. */
const limitMilliseconds = 5_000;
const largestHeaderBytes = 4_096;
const notFound = 404;

/** The time of the last change too, because a file system can give the number of a removed file to the next one. Null when it cannot be read. */
function identify(file: string): string | null {
  try {
    const { dev, ino, ctimeNs } = lstatSync(file, { bigint: true });
    return `${dev} ${ino} ${ctimeNs}`;
  } catch {
    return null;
  }
}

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
  const server = createServer(limits, (request, response) => {
    if (request.method === 'GET' && request.url === healthPath) answer(request, response);
    else response.writeHead(notFound).end();
  });
  server.timeout = limitMilliseconds;
  server.maxRequestsPerSocket = 1;
  // The web app ends when its port is closed, and does not wait for this.
  server.unref();
  server.on('connection', (connection) => connection.unref());

  let ownFile: string | null = null;
  let isReported = false;
  const report = (error: unknown) => {
    if (!isReported) {
      writeLog('warning', 'The worker cannot ask whether the web app works, so it sends no heartbeat', {
        error: describeError(error),
      });
    }
    isReported = true;
  };
  const listen = () => {
    try {
      // Left behind by a process that was killed, or put there by another one. Nobody can listen while it is there.
      rmSync(socketFile, { force: true });
      server.listen(socketFile);
    } catch (error) {
      report(error);
    }
  };
  server.on('error', report);
  server.on('listening', () => {
    ownFile = identify(socketFile);
    isReported = false;
  });
  listen();

  const look = setInterval(() => {
    if (server.listening && ownFile !== null && identify(socketFile) === ownFile) return;
    if (server.listening) {
      writeLog(
        'warning',
        'The file through which the worker asks the web app was removed or replaced. Fleet makes it again',
      );
    }
    server.close(listen);
    // Open connections would hold up the line above.
    server.closeAllConnections();
  }, lookMilliseconds).unref();

  return () => {
    clearInterval(look);
    server.close();
    server.closeAllConnections();
  };
}
