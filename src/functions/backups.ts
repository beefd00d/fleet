import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { listBackups } from '../server/backups/backups';
import { getDatabase } from '../server/database';
import { backUpDatabase } from '../server/database/migrate';
import { findLastRun } from '../server/schedules/schedules';
import { backupDirectoryIn, getWebSettings } from '../server/settings';
import { noInputSchema } from '../shared';

export const fetchBackups = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({
    backups: listBackups(getWebSettings().FLEET_DATA_DIRECTORY),
    hasLastRunFailed: findLastRun(getDatabase(), 'fleet_backup')?.result === 'failed',
  }));

export const backupsQuery = () => queryOptions({ queryKey: ['backups'], queryFn: () => fetchBackups() });

export const backUpNow = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(async () => {
    await backUpDatabase(getDatabase().$client, backupDirectoryIn(getWebSettings().FLEET_DATA_DIRECTORY), 'manual');
  });
