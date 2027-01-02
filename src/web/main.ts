import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serve, type ServerMiddleware } from 'srvx';
import { staticMiddleware } from 'srvx/static';
import { openDatabaseOrCopy } from '../server/database/connection';
import { migrateDatabase } from '../server/database/migrate';
import { startPanel } from '../server/notifications/startPanel';
import { isDiskFull } from '../server/disk';
import { describeError, writeLog } from '../server/log';
import { diskFullProblem, serverProblem } from '../shared';
import { keepSchedulesInUtcWhenPossible } from '../server/schedules/convertSchedules';
import { seedDatabase } from '../server/seed/seedDatabase';
import {
  backupDirectoryIn,
  databaseFileIn,
  getWebSettings,
  readDefaultTimezone,
  webSocketFileIn,
} from '../server/settings';
import { getTrustedProxies } from '../server/signIn/trustedProxies';
import { followSavedTimezone } from '../server/timezone';
import { listenForWorker } from './listenForWorker';

const browserFilesDirectory = 'dist/client';
const pageServerFile = 'dist/server/server.js';
const largestRequestBytes = 1_048_576;
const internalServerError = 500;
const notFound = 404;
const oneYearInSeconds = 31_536_000;

/** Answers without a sign-in. These files are the same for everyone, and their names change with their content. */
const browserFiles = staticMiddleware({ dir: browserFilesDirectory, maxAge: oneYearInSeconds, immutable: true });

/** TanStack Start fails on a server function without a name before it checks the sign-in. */
const nameOfServerFunctionMissing = /^\/+_serverFn\/*$/;

/**
 * `browserFiles` has answered for each file that exists. After an update a page that is still open asks for many that are gone, and a
 * whole page that says so for each of them held up the request from which it learns that it has to be loaded again.
 */
const browserFileMissing = /^\/assets\//;

/** Keeps another site from showing Fleet in a frame and tricking the owner into pressing its buttons. */
const protectPages: ServerMiddleware = async (request, next) => {
  const response = await next();
  // A copy, because the headers of a redirect cannot be changed.
  const headers = new Headers(response.headers);
  // Start writes its own address in full, with `http`, because it does not see that Tailscale Serve uses HTTPS.
  const location = headers.get('location');
  const { origin } = new URL(request.url);
  if (location?.startsWith(`${origin}/`)) {
    headers.set('location', location.slice(origin.length));
  }
  headers.set('content-security-policy', "frame-ancestors 'none'");
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'same-origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

async function start() {
  const settings = getWebSettings();
  // Before the first request, so that a wrong setting stops the start instead of refusing every sign-in or page.
  getTrustedProxies();
  readDefaultTimezone();

  const { database, isCopy } = openDatabaseOrCopy(databaseFileIn(settings.FLEET_DATA_DIRECTORY));
  try {
    const { losses, ...migration } = await migrateDatabase(database, {
      migrationsDirectory: settings.FLEET_MIGRATIONS_DIRECTORY,
      backupDirectory: backupDirectoryIn(settings.FLEET_DATA_DIRECTORY),
    });
    followSavedTimezone(database);
    // Here and in the worker, so that no page shows or saves a schedule before. `getDatabase` does it when this is only a copy.
    if (!isCopy) keepSchedulesInUtcWhenPossible(database);
    if (!isCopy) startPanel(database);
    const isSeeded = seedDatabase(database, settings.FLEET_SEED_DIRECTORY);
    for (const loss of losses) writeLog('warning', loss);
    writeLog('info', 'The database is up to date', { ...migration, isSeeded });
  } catch (error) {
    // Only a database that needs no change can be shown from the copy.
    throw isCopy || isDiskFull(error) ? new Error(diskFullProblem, { cause: error }) : error;
  } finally {
    database.$client.close();
  }

  const { default: pages } = (await import(pathToFileURL(resolve(pageServerFile)).href)) as {
    default: { fetch: (request: Request) => Promise<Response> };
  };
  const server = serve({
    hostname: settings.FLEET_HOST,
    port: settings.FLEET_PORT,
    // Never turn on `trustProxy`: see `peerAddress.ts`.
    trustProxy: false,
    maxRequestBodySize: largestRequestBytes,
    silent: true,
    middleware: [protectPages, browserFiles],
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      return nameOfServerFunctionMissing.test(pathname) || browserFileMissing.test(pathname)
        ? new Response(null, { status: notFound })
        : pages.fetch(request);
    },
    error: (error) => {
      writeLog('error', 'A request failed', { error: describeError(error) });
      return new Response(serverProblem, { status: internalServerError });
    },
  });
  await server.ready();
  if (settings.FLEET_SOCKET_DIRECTORY) {
    listenForWorker(
      (request, response) => void server.node?.handler(request, response),
      webSocketFileIn(settings.FLEET_SOCKET_DIRECTORY),
    );
  }
  writeLog('info', 'Fleet is ready', { host: settings.FLEET_HOST, port: settings.FLEET_PORT });
}

start().catch((error: unknown) => {
  writeLog('error', 'Fleet could not start', { error: describeError(error) });
  process.exit(1);
});
