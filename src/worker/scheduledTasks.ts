import { removeOldBackups } from '../server/backups/backups';
import { requestPulseBackup } from '../server/backups/pulseBackups';
import type { Database } from '../server/database/connection';
import { backUpDatabase } from '../server/database/migrate';
import { refreshReverseNames } from '../server/detection/refreshReverseNames';
import { hasRoomForWork } from '../server/disk';
import { oneAtATime } from '../server/dns/oneAtATime';
import { readDomains } from '../server/dns/readDomains';
import { lookUpReverseNames } from '../server/integrations/reverseDns';
import { refreshAddressFacts } from '../server/locations/addressLookups';
import { describeError, writeLog } from '../server/log';
import { listBusyMachines } from '../server/machines/checkedMachines';
import { findDueTasks, removeOldRuns, runScheduledTask, type DueTask } from '../server/schedules/schedules';
import { backupDirectoryIn, databaseFileIn, type WorkerSettings } from '../server/settings';
import { refreshCentralMachine } from '../server/setup/centralFacts';
import { checkForReleases } from '../server/updates/releases';
import { isUpdating } from '../server/updates/updates';
import { readWorkLimits } from '../server/workLimits';
import {
  isPoll,
  type FleetTaskKey,
  type MachineRead,
  type MachineTaskKey,
  type RunTimings,
  type TaskKey,
} from '../shared';
import { queueBenchmarkTask } from './benchmarks/queueBenchmarkTask';
import { readSteal } from './benchmarks/readSteal';
import { renewCertificates } from './certificates/renewCertificates';
import { checkHardware } from './hardware/checkHardware';
import { checkKernel } from './hardware/checkKernel';
import { testDisksLong, testDisksShort } from './hardware/testDisks';
import { checkHomePorts } from './home/checkHomePorts';
import { readNetwork } from './home/readNetwork';
import { countLogErrors } from './logs/countLogErrors';
import { findSilentMachines } from './logs/findSilentMachines';
import { readLogSpace } from './logServers/readLogSpace';
import { lookAtLockedMachines } from './lockdown/lookFromOutside';
import { measurePoll } from './pollRecord';
import { checkPrivateNames } from './privateNames/checkPrivateNames';
import { readMachine } from './readMachine/readMachine';
import { readProxmoxNodes } from './readProxmoxNodes';
import { sendNotifications } from './sendNotifications';
import { readDokploy } from './services/readDokploy';
import { checkSftpFolders } from './sftp/checkSftpFolders';
import { checkSftpLogin } from './sftp/checkSftpLogin';
import { checkSftpSpace } from './sftp/checkSftpSpace';
import { quickCheck } from './tasks/quickCheck';
import { readPulse } from './tasks/readPulse';
import { readTailscale } from './tasks/readTailscale';
import { refreshGeoLite } from './tasks/refreshGeoLite';
import { refreshLocationDatabase } from './tasks/refreshLocationDatabase';
import { restartInWindow } from './tasks/restartInWindow';
import { sendDailySummary } from './tasks/sendDailySummary';
import { keptByMachine, type FleetTask, type MachineTask } from './tasks/task';
import { readTrueNas } from './trueNas/readTrueNas';
import { checkMonitors } from './uptime/checkMonitors';
import { sendHeartbeat } from './uptime/sendHeartbeat';
import { noteWait, startLook, takeWaits } from './waits';

/** Tests and `pnpm dev` never ask an outside service by themselves. */
export const mayLookUpNames = (mode: WorkerSettings['NODE_ENV']) => mode === 'production';

const fleetTasks: Record<FleetTaskKey, FleetTask> = {
  fleet_backup: async (database, { FLEET_DATA_DIRECTORY, FLEET_HOST_DIRECTORY }) => {
    await backUpDatabase(database.$client, backupDirectoryIn(FLEET_DATA_DIRECTORY), 'scheduled');
    removeOldBackups(FLEET_DATA_DIRECTORY);
    removeOldRuns(database);
    requestPulseBackup(FLEET_HOST_DIRECTORY, 'scheduled');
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
  specs_refresh: async (database, settings, signal) => {
    const { FLEET_AUDIT_DIRECTORY, NODE_ENV } = settings;
    // First, because the other part does not depend on fleet-audit and must also run when that has no answer.
    if (mayLookUpNames(NODE_ENV)) {
      await refreshReverseNames(database, lookUpReverseNames);
      await refreshAddressFacts(database, settings, signal);
      await lookAtLockedMachines(database, signal);
    }
    refreshCentralMachine(database, FLEET_AUDIT_DIRECTORY);
  },
  proxmox_refresh: readProxmoxNodes,
  domains_read: async (database, settings, signal) => {
    const result = await oneAtATime(() => readDomains(database, settings, signal));
    if (result.status === 'failed') throw new Error(result.problem);
  },
  location_database_refresh: refreshLocationDatabase,
  geolite_refresh: refreshGeoLite,
  daily_summary: sendDailySummary,
  notifications_send: sendNotifications,
  pulse_read: readPulse,
  tailscale_read: readTailscale,
  network_read: readNetwork,
  home_ports_check: checkHomePorts,
  truenas_read: readTrueNas,
  monitors_check: checkMonitors,
  heartbeat_send: sendHeartbeat,
  dokploy_read: readDokploy,
  log_counts: countLogErrors,
  log_silence: findSilentMachines,
  log_space: readLogSpace,
  certificates_renew: renewCertificates,
  private_names_check: checkPrivateNames,
};

const machineTasks: Record<MachineTaskKey, MachineTask> = {
  full_check: readMachine,
  quick_check: quickCheck,
  automatic_updates: keptByMachine,
  restart_window: restartInWindow,
  kernel_check: checkKernel,
  hardware_check: checkHardware,
  disk_test_short: testDisksShort,
  disk_test_long: testDisksLong,
  sftp_login_check: checkSftpLogin,
  sftp_folders_check: checkSftpFolders,
  sftp_space_check: checkSftpSpace,
  benchmark: queueBenchmarkTask,
  steal_read: readSteal,
};

/** They need nothing from outside, so the loop, which starts the jobs, waits for them. */
const tasksInLoop: readonly TaskKey[] = ['fleet_backup', 'fleet_release_check', 'specs_refresh'];

/** What runs beside the loop: a task of Fleet by its key, or the one task that a machine can have at a time. */
export type RunningTasks = Map<string, Promise<void>>;
const machineMark = 'machine ';
const placeOf = ({ taskKey, machineId }: DueTask) => (machineId ? `${machineMark}${machineId}` : taskKey);
const countMachines = (besideLoop: RunningTasks) =>
  [...besideLoop.keys()].filter((place) => place.startsWith(machineMark)).length;

/** `besideLoop` holds what still runs from an earlier call. */
export async function runDueTasks(
  database: Database,
  settings: WorkerSettings,
  { signal, besideLoop }: { signal: AbortSignal; besideLoop: RunningTasks },
) {
  // No job starts while this runs, so both hold for all of them.
  const { machinesAtOnce } = readWorkLimits(database);
  const busyMachines = listBusyMachines(database);
  startLook();
  const dueTasks = findDueTasks(database, new Date(), (due) => noteWait(due, 'window'));
  for (const [index, due] of dueTasks.entries()) {
    const place = placeOf(due);
    if (besideLoop.has(place)) {
      noteWait(due, 'other_run');
      continue;
    }
    // It stays due, and starts when there is room or when the job has ended.
    if (due.machineId && busyMachines.has(due.machineId)) {
      noteWait(due, 'job');
      continue;
    }
    if (due.machineId && countMachines(besideLoop) >= machinesAtOnce) {
      noteWait(due, 'limit');
      continue;
    }
    // Asked for each, because the task before can take long and a backup uses space.
    if (
      signal.aborted ||
      isUpdating(database, settings.FLEET_HOST_DIRECTORY) ||
      !hasRoomForWork(databaseFileIn(settings.FLEET_DATA_DIRECTORY))
    ) {
      dueTasks.slice(index).forEach((held) => noteWait(held, 'fleet'));
      return;
    }
    const running = runTask(database, settings, due, signal);
    if (tasksInLoop.includes(due.taskKey)) {
      await running;
      continue;
    }
    besideLoop.set(
      place,
      running.finally(() => besideLoop.delete(place)),
    );
  }
}

/** The last problem of each poll, so that one that fails every 30 seconds does not fill the log. */
const pollProblems = new Map<TaskKey, string>();

/** Never throws. */
async function runTask(database: Database, settings: WorkerSettings, due: DueTask, signal: AbortSignal) {
  const { taskKey, machineId } = due;
  const details = { task: taskKey, ...(machineId && { machineId }) };
  const reads: MachineRead[] = [];
  const timings: RunTimings = takeWaits(due);
  const task = async () => {
    try {
      return machineId
        ? await machineTasks[taskKey as MachineTaskKey]({ database, settings, signal, machineId, reads })
        : await fleetTasks[taskKey as FleetTaskKey](database, settings, signal, reads);
    } finally {
      if (reads.length > 0) timings.reads = reads;
    }
  };
  try {
    const outcome = await runScheduledTask(
      database,
      due,
      isPoll(taskKey) ? () => measurePoll(taskKey, task, signal) : task,
      signal,
      timings,
    );
    pollProblems.delete(taskKey);
    if (!isPoll(taskKey))
      writeLog('info', 'A scheduled task finished', {
        ...details,
        ...(outcome && 'skipped' in outcome && { skipped: outcome.skipped }),
      });
  } catch (error) {
    const problem = describeError(error);
    if (isPoll(taskKey) && pollProblems.get(taskKey) === problem) return;
    if (isPoll(taskKey)) pollProblems.set(taskKey, problem);
    writeLog('error', 'A scheduled task failed', { ...details, error: problem });
  }
}
