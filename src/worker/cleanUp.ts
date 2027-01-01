import type { Database } from '../server/database/connection';
import { endLeftRuns } from '../server/benchmarks/runs';
import { endInterruptedJobs, stoppedNote, type Job } from '../server/jobs/claimJob';
import { describeError, writeLog } from '../server/log';
import { keepSchedulesInUtc } from '../server/schedules/convertSchedules';
import { addMissingSchedules, failInterruptedRuns } from '../server/schedules/schedules';
import { eraseForgottenLogins } from '../server/secrets/queuedLogins';
import type { WorkerSettings } from '../server/settings';
import type { JobType } from '../shared';
import { checkAfterJob } from './checkAfterJob';
import { jobDefinitions } from './jobDefinitions';

type FolderSettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY'>;

const findDefinition = ({ type }: Job) => (type in jobDefinitions ? jobDefinitions[type as JobType] : undefined);

const shortLockWaitMilliseconds = 50;
const isLocked = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY';

let lastEraseProblem: string | undefined;

/**
 * Erases the logins that no job needs any more. Never throws, because a worker that did not start would watch nothing, and
 * the file would still be there. The worker calls it each second.
 */
export function eraseLeftLogins(
  database: Database,
  settings: FolderSettings,
  { isStarting = false }: { isStarting?: boolean } = {},
) {
  const { $client: client } = database;
  const lockWait = Number(client.pragma('busy_timeout', { simple: true }));
  try {
    // The whole worker stands still while it waits for a lock.
    if (!isStarting) client.pragma(`busy_timeout = ${shortLockWaitMilliseconds}`);
    // At the start nothing runs, whatever the database says about the jobs of the last worker.
    eraseForgottenLogins(database, settings, isStarting ? ['queued'] : ['queued', 'running']);
    lastEraseProblem = undefined;
  } catch (error) {
    if (!isStarting && isLocked(error)) return;
    const problem = describeError(error);
    // Once, because it is tried every second.
    if (problem !== lastEraseProblem) {
      writeLog('error', 'A login that no job needs any more could not be erased. Fleet goes on trying', {
        error: problem,
      });
    }
    lastEraseProblem = problem;
  } finally {
    client.pragma(`busy_timeout = ${lockWait}`);
  }
}

/** Ends what the last worker left. Gives the number of jobs among it. */
export function cleanUp(database: Database, settings: FolderSettings): number {
  // First, because everything else needs room on the disk.
  eraseLeftLogins(database, settings, { isStarting: true });
  const interruptedJobs = endInterruptedJobs(database, (transaction, ended) => {
    findDefinition(ended)?.end?.(transaction, ended);
    checkAfterJob(transaction, ended);
  });
  endLeftRuns(database, stoppedNote);
  failInterruptedRuns(database);
  keepSchedulesInUtc(database);
  addMissingSchedules(database);
  return interruptedJobs;
}
