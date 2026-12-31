import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { listBackups, type Backup } from '../server/backups/backups';
import { readPulseBackups, requestPulseBackup } from '../server/backups/pulseBackups';
import { getDatabase } from '../server/database';
import { backUpDatabase } from '../server/database/migrate';
import { formatMoment } from '../server/formatMoment';
import { describeValues } from '../server/schedules/changeSchedules';
import { findLastRun, readSchedule } from '../server/schedules/schedules';
import { backupDirectoryIn, getWebSettings } from '../server/settings';
import { noInputSchema, type ChangeResult } from '../shared';

const pollMilliseconds = 2000;

const showMoment = ({ createdAt, ...backup }: Backup) => ({ ...backup, madeAt: formatMoment(new Date(createdAt)) });

export const fetchBackups = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => {
    const pulse = readPulseBackups(getWebSettings().FLEET_HOST_DIRECTORY);
    return {
      backups: listBackups(getWebSettings().FLEET_DATA_DIRECTORY).map(showMoment),
      schedule: describeValues(readSchedule(getDatabase(), 'fleet_backup')),
      hasLastRunFailed: findLastRun(getDatabase(), 'fleet_backup')?.result === 'failed',
      pulse: pulse && { ...pulse, backups: pulse.backups.map(showMoment) },
    };
  });

export const backupsQuery = () =>
  queryOptions({
    queryKey: ['backups'],
    queryFn: () => fetchBackups(),
    refetchInterval: ({ state }) => (state.data?.pulse?.isRunning ? pollMilliseconds : false),
  });

export const backUpNow = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(async (): Promise<ChangeResult> => {
    const { FLEET_DATA_DIRECTORY, FLEET_HOST_DIRECTORY } = getWebSettings();
    await backUpDatabase(getDatabase().$client, backupDirectoryIn(FLEET_DATA_DIRECTORY), 'manual');
    requestPulseBackup(FLEET_HOST_DIRECTORY, 'manual');
    return { ok: true };
  });
