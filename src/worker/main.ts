import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { openDatabase, type Database } from '../server/database/connection';
import { countPendingMigrations } from '../server/database/migrate';
import { lookUpNewAddresses } from '../server/detection/refreshReverseNames';
import { hasRoomForWork } from '../server/disk';
import { lookUpReverseNames } from '../server/integrations/reverseDns';
import { claimJob, endInterruptedJobs, listQueuedJobs, type Job } from '../server/jobs/claimJob';
import { describeError, writeLog } from '../server/log';
import { eraseForgottenLogins } from '../server/secrets/queuedLogins';
import { saveWhenPossible } from '../server/saveWhenPossible';
import { addMissingSchedules, failInterruptedRuns } from '../server/schedules/schedules';
import { databaseFileIn, parseWorkerSettings, type WorkerSettings } from '../server/settings';
import { refreshCentralMachine } from '../server/setup/centralFacts';
import { makeMissingFleetKeys } from '../server/ssh/fleetKeys';
import { isUpdating, settleUpdate } from '../server/updates/updates';
import type { JobType } from '../shared';
import { jobDefinitions } from './jobDefinitions';
import { fetchMissingLocationDatabase } from './locationDatabase';
import { checkAfterJob } from './checkAfterJob';
import { runJob } from './runJob';
import { saveUntilItWorks } from './saveUntilItWorks';
import { mayLookUpNames, runDueTasks, type RunningTasks } from './scheduledTasks';

const pollMilliseconds = 1000;
/** Each runs Ansible, which needs about 150 MB. */
const mostJobsAtOnce = 3;
const refreshPauseMilliseconds = 5 * 60 * 1000;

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
    await saveWhenPossible(() => makeMissingFleetKeys(database, settings), stopping.signal);
  } catch (error) {
    writeLog('error', "Fleet's SSH keys could not be made", { error: describeError(error) });
  }
}

/** Ends what the last worker left. Gives the number of jobs among it. */
function cleanUp(database: Database, settings: WorkerSettings): number {
  const interruptedJobs = endInterruptedJobs(database, (transaction, ended) => {
    findDefinition(ended)?.end?.(transaction, ended);
    checkAfterJob(transaction, ended);
  });
  // As one step, because the web process saves a login just before the job that it belongs to.
  database.transaction((transaction) => eraseForgottenLogins(settings, listQueuedJobs(transaction)), {
    behavior: 'immediate',
  });
  failInterruptedRuns(database);
  addMissingSchedules(database);
  return interruptedJobs;
}

/** Undefined when there is none, or when it cannot be taken now, such as with a full disk. */
function takeJob(database: Database): Job | undefined {
  try {
    return claimJob(database, Object.keys(jobDefinitions));
  } catch (error) {
    writeLog('error', 'A job could not be started', { error: describeError(error) });
    return undefined;
  }
}

let lastRefreshProblem: string | undefined;

/** True when it is done. Without an answer of fleet-audit it is tried again. */
function refreshAtStart(database: Database, { FLEET_AUDIT_DIRECTORY }: WorkerSettings) {
  try {
    return refreshCentralMachine(database, FLEET_AUDIT_DIRECTORY);
  } catch (error) {
    const problem = describeError(error);
    // Once, because a fleet-audit that is broken would fill the log.
    if (problem !== lastRefreshProblem) {
      writeLog('warning', 'The details of this machine could not be refreshed yet', { error: problem });
    }
    lastRefreshProblem = problem;
    return false;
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

  const database = await saveWhenPossible(() => openDatabase(databaseFile), stopping.signal);
  if (!database) {
    return;
  }
  const runningJobs = new Set<Promise<void>>();
  const besideLoop = new Map() as RunningTasks;
  let keys: Promise<void> | undefined;
  try {
    while (!isStopping() && countPendingMigrations(database.$client, settings.FLEET_MIGRATIONS_DIRECTORY) > 0) {
      await pause();
    }
    if (isStopping()) {
      return;
    }
    const interruptedJobs = await saveUntilItWorks(() => cleanUp(database, settings), {
      signal: stopping.signal,
      problem: 'The worker cannot start its work yet',
    });
    if (isStopping()) {
      return;
    }
    writeLog('info', 'The worker is ready', { interruptedJobs, jobTypes: Object.keys(jobDefinitions) });

    // Beside the jobs, because it can take minutes. It ends by itself when the worker stops.
    void fetchMissingLocationDatabase(settings, stopping.signal);
    keys = makeFleetKeys(database, settings);

    await workUntilStopped(database, settings, { runningJobs, besideLoop });
  } finally {
    // They notice by themselves that the worker stops, and save how far they came.
    stopping.abort();
    await Promise.all([keys, ...runningJobs, ...besideLoop.values()]);
    database.$client.close();
  }
}

interface RunningWork {
  runningJobs: Set<Promise<void>>;
  /** Scheduled tasks that the loop does not wait for. */
  besideLoop: RunningTasks;
}

async function workUntilStopped(
  database: Database,
  settings: WorkerSettings,
  { runningJobs, besideLoop }: RunningWork,
) {
  const databaseFile = databaseFileIn(settings.FLEET_DATA_DIRECTORY);
  const triedAddresses = new Set<string>();
  let nextRefresh = settings.FLEET_AUDIT_DIRECTORY ? 0 : Infinity;
  let wasDiskFull = false;
  while (!isStopping()) {
    await saveWhenPossible(() => settleUpdate(database, settings.FLEET_HOST_DIRECTORY), stopping.signal);
    const isDiskFull = !hasRoomForWork(databaseFile);
    if (isDiskFull !== wasDiskFull) {
      writeLog(
        'warning',
        isDiskFull ? 'The disk is full, so no work starts' : 'The disk has room, so work starts again',
      );
      wasDiskFull = isDiskFull;
    }
    // What runs already goes on.
    if (isDiskFull) {
      await pause();
      continue;
    }
    if (isUpdating(database, settings.FLEET_HOST_DIRECTORY)) {
      await pause();
      continue;
    }
    await runDueTasks(database, settings, { signal: stopping.signal, besideLoop });
    // Once after each start, and not only daily: Fleet may detect more after an update, and after a restart of the
    // machine the first answer of fleet-audit comes some minutes later.
    if (Date.now() >= nextRefresh) {
      nextRefresh = refreshAtStart(database, settings) ? Infinity : Date.now() + refreshPauseMilliseconds;
    }
    if (mayLookUpNames(settings.NODE_ENV)) {
      await lookUpNewAddresses(database, triedAddresses, lookUpReverseNames).catch((error: unknown) =>
        writeLog('warning', 'The names of new addresses could not be saved', { error: describeError(error) }),
      );
    }
    // Asked again, because a scheduled task can take long and a backup uses space.
    const mayStartJob =
      !isStopping() &&
      runningJobs.size < mostJobsAtOnce &&
      !isUpdating(database, settings.FLEET_HOST_DIRECTORY) &&
      hasRoomForWork(databaseFile);
    const job = mayStartJob && takeJob(database);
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
}

work()
  .then(() => writeLog('info', 'The worker stopped'))
  .catch((error: unknown) => {
    writeLog('error', 'The worker failed', { error: describeError(error) });
    process.exitCode = 1;
  });
