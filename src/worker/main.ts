import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { openDatabase } from '../server/database/connection';
import { countPendingMigrations } from '../server/database/migrate';
import { lookUpNewAddresses } from '../server/detection/refreshReverseNames';
import { lookUpReverseNames } from '../server/integrations/reverseDns';
import { claimJob, failInterruptedJobs } from '../server/jobs/claimJob';
import { describeError, writeLog } from '../server/log';
import { addMissingSchedules, failInterruptedRuns } from '../server/schedules/schedules';
import { databaseFileIn, parseWorkerSettings } from '../server/settings';
import { refreshCentralMachine } from '../server/setup/centralFacts';
import { isUpdating, settleUpdate } from '../server/updates/updates';
import { jobHandlers } from './jobHandlers';
import { fetchMissingLocationDatabase } from './locationDatabase';
import { runJob } from './runJob';
import { mayLookUpNames, runDueTasks } from './scheduledTasks';

const pollMilliseconds = 1000;

const stopping = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => stopping.abort());
}

const isStopping = () => stopping.signal.aborted;

/** Returns early when the worker is asked to stop. */
const pause = () => wait(pollMilliseconds, undefined, { signal: stopping.signal }).catch(() => undefined);

async function work() {
  const settings = parseWorkerSettings(process.env);
  const databaseFile = databaseFileIn(settings.FLEET_DATA_DIRECTORY);
  // Only the web process creates and changes the tables.
  while (!existsSync(databaseFile) && !isStopping()) {
    await pause();
  }
  if (isStopping()) {
    return;
  }

  const database = openDatabase(databaseFile);
  try {
    while (!isStopping() && countPendingMigrations(database.$client, settings.FLEET_MIGRATIONS_DIRECTORY) > 0) {
      await pause();
    }
    if (isStopping()) {
      return;
    }
    const interrupted = failInterruptedJobs(database);
    failInterruptedRuns(database);
    addMissingSchedules(database);
    writeLog('info', 'The worker is ready', { interruptedJobs: interrupted, jobTypes: Object.keys(jobHandlers) });

    // Not only once a day, so that the machine is complete right after an update of Fleet that detects more.
    try {
      refreshCentralMachine(database, settings.FLEET_AUDIT_DIRECTORY);
    } catch (error) {
      writeLog('warning', 'The details of this machine could not be refreshed', { error: describeError(error) });
    }

    // Beside the jobs, because it can take minutes. It ends by itself when the worker stops.
    void fetchMissingLocationDatabase(settings, stopping.signal);

    const triedAddresses = new Set<string>();
    while (!isStopping()) {
      settleUpdate(database, settings.FLEET_HOST_DIRECTORY);
      if (isUpdating(database, settings.FLEET_HOST_DIRECTORY)) {
        await pause();
        continue;
      }
      await runDueTasks(database, settings);
      if (mayLookUpNames(settings.NODE_ENV)) {
        await lookUpNewAddresses(database, triedAddresses, lookUpReverseNames).catch((error: unknown) =>
          writeLog('warning', 'The names of new addresses could not be saved', { error: describeError(error) }),
        );
      }
      // Asked again, because a scheduled task can take long.
      const job = isUpdating(database, settings.FLEET_HOST_DIRECTORY)
        ? undefined
        : claimJob(database, Object.keys(jobHandlers));
      if (job) {
        await runJob(database, job, jobHandlers, stopping.signal);
      } else {
        await pause();
      }
    }
  } finally {
    database.$client.close();
  }
}

work()
  .then(() => writeLog('info', 'The worker stopped'))
  .catch((error: unknown) => {
    writeLog('error', 'The worker failed', { error: describeError(error) });
    process.exitCode = 1;
  });
