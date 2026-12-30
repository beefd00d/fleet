import { removeOldBackups } from '../server/backups/backups';
import type { Database } from '../server/database/connection';
import { backUpDatabase } from '../server/database/migrate';
import { refreshReverseNames } from '../server/detection/refreshReverseNames';
import { hasRoomForWork } from '../server/disk';
import { lookUpReverseNames } from '../server/integrations/reverseDns';
import { describeError, writeLog } from '../server/log';
import { findDueTasks, removeOldRuns, runScheduledTask, type TaskKey } from '../server/schedules/schedules';
import { backupDirectoryIn, databaseFileIn, type WorkerSettings } from '../server/settings';
import { refreshCentralMachine } from '../server/setup/centralFacts';
import { checkForReleases } from '../server/updates/releases';
import { isUpdating } from '../server/updates/updates';

type Task = (database: Database, settings: WorkerSettings) => Promise<void>;

/** Tests and `pnpm dev` never ask an outside service by themselves. */
export const mayLookUpNames = (mode: WorkerSettings['NODE_ENV']) => mode === 'production';

const tasks: Record<TaskKey, Task> = {
  fleet_backup: async (database, { FLEET_DATA_DIRECTORY }) => {
    await backUpDatabase(database.$client, backupDirectoryIn(FLEET_DATA_DIRECTORY), 'scheduled');
    removeOldBackups(FLEET_DATA_DIRECTORY);
    removeOldRuns(database);
  },
  fleet_release_check: async (database, { FLEET_RELEASES_ADDRESS }) => {
    if (!FLEET_RELEASES_ADDRESS) {
      return;
    }
    const { problem } = await checkForReleases(database, FLEET_RELEASES_ADDRESS);
    if (problem) {
      throw new Error(problem);
    }
  },
  specs_refresh: async (database, { FLEET_AUDIT_DIRECTORY, NODE_ENV }) => {
    // First, because the other part does not depend on fleet-audit and must also run when that has no answer.
    if (mayLookUpNames(NODE_ENV)) await refreshReverseNames(database, lookUpReverseNames);
    refreshCentralMachine(database, FLEET_AUDIT_DIRECTORY);
  },
};

export async function runDueTasks(database: Database, settings: WorkerSettings, signal: AbortSignal) {
  for (const due of findDueTasks(database)) {
    // Asked for each, because the task before can take long and a backup uses space.
    if (
      signal.aborted ||
      isUpdating(database, settings.FLEET_HOST_DIRECTORY) ||
      !hasRoomForWork(databaseFileIn(settings.FLEET_DATA_DIRECTORY))
    ) {
      return;
    }
    try {
      await runScheduledTask(database, due, () => tasks[due.taskKey](database, settings), signal);
      writeLog('info', 'A scheduled task finished', { task: due.taskKey });
    } catch (error) {
      writeLog('error', 'A scheduled task failed', { task: due.taskKey, error: describeError(error) });
    }
  }
}
