import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { listBackups } from '../server/backups/backups';
import { getDatabase } from '../server/database';
import { backUpDatabase } from '../server/database/migrate';
import { formatMoment } from '../server/formatMoment';
import { describeValues } from '../server/schedules/changeSchedules';
import { findLastRun, readSchedule } from '../server/schedules/schedules';
import { backupDirectoryIn, getWebSettings } from '../server/settings';
import { noInputSchema, type ChangeResult } from '../shared';

export const fetchBackups = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({
    backups: listBackups(getWebSettings().FLEET_DATA_DIRECTORY).map(({ createdAt, ...backup }) => ({
      ...backup,
      madeAt: formatMoment(new Date(createdAt)),
    })),
    schedule: describeValues(readSchedule(getDatabase(), 'fleet_backup')),
    hasLastRunFailed: findLastRun(getDatabase(), 'fleet_backup')?.result === 'failed',
  }));

export const backupsQuery = () => queryOptions({ queryKey: ['backups'], queryFn: () => fetchBackups() });

export const backUpNow = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(async (): Promise<ChangeResult> => {
    await backUpDatabase(getDatabase().$client, backupDirectoryIn(getWebSettings().FLEET_DATA_DIRECTORY), 'manual');
    return { ok: true };
  });
