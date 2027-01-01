import { existsSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { describeError, writeLog } from '../server/log';

const lookMilliseconds = 60_000;

/**
 * Lets the worker ask whether the web app works. Through a file in the data folder that both have, because neither may join the network of
 * the other: see "The worker asks the web app" in `docs/security.md`. A connection through it has no address, so everything that
 * needs a sign-in is refused. Never stops the web app: without it only the heartbeat is missing.
 */
export function listenForWorker(answer: RequestListener, socketFile: string) {
  const server = createServer(answer);
  // The web app ends when its port is closed, and does not wait for this.
  server.unref();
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
      // Left behind by a process that was killed. Nobody can listen while it is there.
      rmSync(socketFile, { force: true });
      server.listen(socketFile);
    } catch (error) {
      report(error);
    }
  };
  server.on('error', report);
  server.on('listening', () => (isReported = false));
  listen();
  // A disk that was full at the start, or a file that somebody removed, would otherwise stop the heartbeat until the next start.
  setInterval(() => {
    if (!server.listening || !existsSync(socketFile)) server.close(listen);
  }, lookMilliseconds).unref();
}
