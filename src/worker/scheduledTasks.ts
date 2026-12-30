import { removeOldBackups } from '../server/backups/backups';
import type { Database } from '../server/database/connection';
import { backUpDatabase } from '../server/database/migrate';
import { describeError, writeLog } from '../server/log';
import { findDueTasks, removeOldRuns, runScheduledTask, type TaskKey } from '../server/schedules/schedules';
import { backupDirectoryIn, type WorkerSettings } from '../server/settings';
import { checkForReleases } from '../server/updates/releases';
import { isUpdating } from '../server/updates/updates';

type Task = (database: Database, settings: WorkerSettings) => Promise<void>;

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
};

export async function runDueTasks(database: Database, settings: WorkerSettings, signal: AbortSignal) {
  for (const due of findDueTasks(database)) {
    // Asked for each, because the task before can take long.
    if (isUpdating(database, settings.FLEET_HOST_DIRECTORY)) {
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
