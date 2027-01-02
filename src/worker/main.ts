import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { openDatabase, type Database } from '../server/database/connection';
import { forgetOldLogErrors } from '../server/logs/logSnapshots';
import { countPendingMigrations } from '../server/database/migrate';
import { lookUpNewAddresses } from '../server/detection/refreshReverseNames';
import { hasRoomForWork } from '../server/disk';
import { lookUpReverseNames } from '../server/integrations/reverseDns';
import { claimJob, type Job } from '../server/jobs/claimJob';
import { findNewLocalNetworks, lookUpNewAddressFacts } from '../server/locations/addressLookups';
import { isGeoLiteInUse, readFallbackDatabase } from '../server/locations/fallbackDatabase';
import { describeError, writeLog } from '../server/log';
import { startPanel } from '../server/notifications/startPanel';
import { saveWhenPossible } from '../server/saveWhenPossible';
import { databaseFileIn, parseWorkerSettings, readDefaultTimezone, type WorkerSettings } from '../server/settings';
import { refreshCentralMachine } from '../server/setup/centralFacts';
import { requestTask } from '../server/schedules/schedules';
import { makeMissingFleetKeys } from '../server/ssh/fleetKeys';
import { followSavedTimezone } from '../server/timezone';
import { isUpdating, settleUpdate } from '../server/updates/updates';
import { readWorkLimits } from '../server/workLimits';
import { cleanUp, eraseLeftLogins } from './cleanUp';
import { jobDefinitions } from './jobDefinitions';
import { keepLocationDatabases } from './locationDatabase';
import { savePollRecord } from './pollRecord';
import { runJob } from './runJob';
import { saveUntilItWorks } from './saveUntilItWorks';
import { mayLookUpNames, runDueTasks, type RunningTasks } from './scheduledTasks';

const pollMilliseconds = 1000;
const pollRecordMilliseconds = 60_000;
const refreshPauseMilliseconds = 5 * 60 * 1000;

const stopping = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => stopping.abort());
}

const isStopping = () => stopping.signal.aborted;

/** Returns early when the worker is asked to stop. */
const pause = () => wait(pollMilliseconds, undefined, { signal: stopping.signal }).catch(() => undefined);

async function makeFleetKeys(database: Database, settings: WorkerSettings) {
  try {
    await saveWhenPossible(() => makeMissingFleetKeys(database, settings), stopping.signal);
  } catch (error) {
    writeLog('error', "Fleet's SSH keys could not be made", { error: describeError(error) });
  }
}

/** Its files are in no backup, so they are missing after a restore. */
function requestMissingGeoLite(database: Database, settings: WorkerSettings) {
  if (readFallbackDatabase(database) !== 'geolite2' || isGeoLiteInUse(database, settings)) return;
  try {
    requestTask(database, { taskKey: 'geolite_refresh', machineId: null, actor: 'fleet' });
  } catch (error) {
    writeLog('warning', 'GeoLite2 could not be requested', { error: describeError(error) });
  }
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
  // Now, so that a wrong one stops the start.
  readDefaultTimezone();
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
  let eraser: NodeJS.Timeout | undefined;
  let recorder: NodeJS.Timeout | undefined;
  try {
    while (!isStopping() && countPendingMigrations(database.$client, settings.FLEET_MIGRATIONS_DIRECTORY) > 0) {
      await pause();
    }
    if (isStopping()) {
      return;
    }
    followSavedTimezone(database);
    // Here and in the web app, so that no message of this worker is taken for one from before the panel.
    const interruptedJobs = await saveUntilItWorks(
      () => {
        startPanel(database);
        return cleanUp(database, settings);
      },
      {
        signal: stopping.signal,
        problem: 'The worker cannot start its work yet',
      },
    );
    if (isStopping()) {
      return;
    }
    // Not in the loop, which can wait for a full disk or a task.
    eraser = setInterval(() => eraseLeftLogins(database, settings), pollMilliseconds);
    recorder = setInterval(() => savePollRecord(database), pollRecordMilliseconds);
    writeLog('info', 'The worker is ready', { interruptedJobs, jobTypes: Object.keys(jobDefinitions) });

    // Beside the jobs, because it can take minutes. It ends by itself when the worker stops.
    requestMissingGeoLite(database, settings);
    void keepLocationDatabases(database, settings, stopping.signal);
    keys = makeFleetKeys(database, settings);

    await workUntilStopped(database, settings, { runningJobs, besideLoop });
  } finally {
    // They notice by themselves that the worker stops, and save how far they came.
    stopping.abort();
    await Promise.allSettled([keys, ...runningJobs, ...besideLoop.values()]);
    clearInterval(eraser);
    clearInterval(recorder);
    savePollRecord(database);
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
  const triedFacts = new Set<string>();
  const triedLocally = new Set<string>();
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
    // Here and not in a task, because the owner can turn off every task, and the lines can hold passwords.
    await saveWhenPossible(() => forgetOldLogErrors(database), stopping.signal);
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
      await lookUpNewAddressFacts(database, settings, triedFacts, stopping.signal)
        .then(() => findNewLocalNetworks(database, settings, triedLocally))
        .catch((error: unknown) =>
          writeLog('warning', 'New addresses could not be looked up', { error: describeError(error) }),
        );
    }
    // Asked again, because a scheduled task can take long and a backup uses space.
    const mayStartJob =
      !isStopping() &&
      runningJobs.size < readWorkLimits(database).jobsAtOnce &&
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
