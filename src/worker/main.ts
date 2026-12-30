import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { openDatabase, type Database } from '../server/database/connection';
import { countPendingMigrations } from '../server/database/migrate';
import { claimJob, endInterruptedJobs, listQueuedJobs, type Job } from '../server/jobs/claimJob';
import { describeError, writeLog } from '../server/log';
import { eraseForgottenLogins } from '../server/secrets/queuedLogins';
import { addMissingSchedules, failInterruptedRuns } from '../server/schedules/schedules';
import { databaseFileIn, parseWorkerSettings, type WorkerSettings } from '../server/settings';
import { makeMissingFleetKeys } from '../server/ssh/fleetKeys';
import { isUpdating, settleUpdate } from '../server/updates/updates';
import type { JobType } from '../shared';
import { jobDefinitions } from './jobDefinitions';
import { fetchMissingLocationDatabase } from './locationDatabase';
import { runJob } from './runJob';
import { runDueTasks } from './scheduledTasks';

const pollMilliseconds = 1000;
/** Each runs Ansible, which needs about 150 MB. */
const mostJobsAtOnce = 3;

const stopping = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => stopping.abort());
}

const isStopping = () => stopping.signal.aborted;

/** Returns early when the worker is asked to stop. */
const pause = () => wait(pollMilliseconds, undefined, { signal: stopping.signal }).catch(() => undefined);

const findDefinition = ({ type }: Job) => (type in jobDefinitions ? jobDefinitions[type as JobType] : undefined);

async function makeFleetKeys(database: Database, settings: WorkerSettings) {
  try {
    await makeMissingFleetKeys(database, settings);
  } catch (error) {
    writeLog('error', "Fleet's SSH keys could not be made", { error: describeError(error) });
  }
}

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
  const runningJobs = new Set<Promise<void>>();
  let keys: Promise<void> | undefined;
  try {
    while (!isStopping() && countPendingMigrations(database.$client, settings.FLEET_MIGRATIONS_DIRECTORY) > 0) {
      await pause();
    }
    if (isStopping()) {
      return;
    }
    const interruptedJobs = endInterruptedJobs(database, (transaction, ended) =>
      findDefinition(ended)?.end?.(transaction, ended),
    );
    eraseForgottenLogins(settings, listQueuedJobs(database));
    failInterruptedRuns(database);
    addMissingSchedules(database);
    writeLog('info', 'The worker is ready', { interruptedJobs, jobTypes: Object.keys(jobDefinitions) });

    // Beside the jobs, because it can take minutes. It ends by itself when the worker stops.
    void fetchMissingLocationDatabase(settings, stopping.signal);
    keys = makeFleetKeys(database, settings);

    while (!isStopping()) {
      settleUpdate(database, settings.FLEET_HOST_DIRECTORY);
      if (isUpdating(database, settings.FLEET_HOST_DIRECTORY)) {
        await pause();
        continue;
      }
      await runDueTasks(database, settings);
      // Asked again, because a scheduled task can take long.
      const job = isUpdating(database, settings.FLEET_HOST_DIRECTORY)
        ? undefined
        : runningJobs.size < mostJobsAtOnce && claimJob(database, Object.keys(jobDefinitions));
      if (job) {
        // Beside this loop, because it takes minutes. Another job may start, but never one for the same machine.
        const running = runJob(job, {
          database,
          settings,
          definitions: jobDefinitions,
          stopping: stopping.signal,
        }).finally(() => runningJobs.delete(running));
        runningJobs.add(running);
      } else {
        await pause();
      }
    }
  } finally {
    // They notice by themselves that the worker stops, and save how far they came.
    stopping.abort();
    await Promise.all([keys, ...runningJobs]);
    database.$client.close();
  }
}

work()
  .then(() => writeLog('info', 'The worker stopped'))
  .catch((error: unknown) => {
    writeLog('error', 'The worker failed', { error: describeError(error) });
    process.exitCode = 1;
  });
