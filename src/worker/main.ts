import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { openDatabase, type Database } from '../server/database/connection';
import { countPendingMigrations } from '../server/database/migrate';
import { readDiskState } from '../server/disk';
import { claimJob, failInterruptedJobs } from '../server/jobs/claimJob';
import { describeError, writeLog } from '../server/log';
import { saveWhenPossible } from '../server/saveWhenPossible';
import { addMissingSchedules, failInterruptedRuns } from '../server/schedules/schedules';
import { databaseFileIn, parseWorkerSettings, type WorkerSettings } from '../server/settings';
import { isUpdating, settleUpdate } from '../server/updates/updates';
import { jobHandlers } from './jobHandlers';
import { fetchMissingLocationDatabase } from './locationDatabase';
import { runJob } from './runJob';
import { runDueTasks } from './scheduledTasks';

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

  const database = await saveWhenPossible(() => openDatabase(databaseFile), stopping.signal);
  if (!database) {
    return;
  }
  try {
    while (!isStopping() && countPendingMigrations(database.$client, settings.FLEET_MIGRATIONS_DIRECTORY) > 0) {
      await pause();
    }
    if (isStopping()) {
      return;
    }
    const interrupted = await saveWhenPossible(() => {
      const count = failInterruptedJobs(database);
      failInterruptedRuns(database);
      addMissingSchedules(database);
      return count;
    }, stopping.signal);
    if (isStopping()) {
      return;
    }
    writeLog('info', 'The worker is ready', { interruptedJobs: interrupted, jobTypes: Object.keys(jobHandlers) });

    // Beside the jobs, because it can take minutes. It ends by itself when the worker stops.
    void fetchMissingLocationDatabase(settings, stopping.signal);

    await workUntilStopped(database, settings);
  } finally {
    database.$client.close();
  }
}

async function workUntilStopped(database: Database, settings: WorkerSettings) {
  let wasDiskFull = false;
  while (!isStopping()) {
    await saveWhenPossible(() => settleUpdate(database, settings.FLEET_HOST_DIRECTORY), stopping.signal);
    const isDiskFull = readDiskState(settings.FLEET_DATA_DIRECTORY) === 'full';
    if (isDiskFull !== wasDiskFull) {
      writeLog(
        'warning',
        isDiskFull ? 'The disk is full, so no work starts' : 'The disk has room, so work starts again',
      );
      wasDiskFull = isDiskFull;
    }
    // A task that starts now would fail and be repeated only at its next time, for the nightly backup a day later.
    if (isDiskFull) {
      await pause();
      continue;
    }
    if (isUpdating(database, settings.FLEET_HOST_DIRECTORY)) {
      await pause();
      continue;
    }
    await runDueTasks(database, settings, stopping.signal);
    // Asked again, because a scheduled task can take long.
    const job = isUpdating(database, settings.FLEET_HOST_DIRECTORY)
      ? undefined
      : await saveWhenPossible(() => claimJob(database, Object.keys(jobHandlers)), stopping.signal);
    if (job) {
      await runJob(database, job, jobHandlers, stopping.signal);
    } else {
      await pause();
    }
  }
}

work()
  .then(() => writeLog('info', 'The worker stopped'))
  .catch((error: unknown) => {
    writeLog('error', 'The worker failed', { error: describeError(error) });
    process.exitCode = 1;
  });
