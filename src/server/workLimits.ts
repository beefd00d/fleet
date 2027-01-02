import { workLimitBounds, workLimitsSchema, type WorkLimits } from '../shared';
import type { Database, Reader } from './database/connection';
import { recordEvent } from './events/events';
import { readSavedSetting, writeSavedSetting } from './savedSettings';

const settingKey = 'work_limits';
/** How the event of a change begins. Its type is also that of the limits of health. */
export const limitsChangedMessage = 'Work at the same time: ';
const { machinesAtOnce, jobsAtOnce } = workLimitBounds;
const firstLimits: WorkLimits = { machinesAtOnce: machinesAtOnce.first, jobsAtOnce: jobsAtOnce.first };

/** The worker reads them before it starts something, so a change needs no restart. */
export const readWorkLimits = (database: Reader): WorkLimits =>
  readSavedSetting(database, settingKey, workLimitsSchema) ?? firstLimits;

export function saveWorkLimits(database: Database, limits: WorkLimits, actor: string) {
  database.transaction(
    (transaction) => {
      const before = readWorkLimits(transaction);
      writeSavedSetting(transaction, settingKey, limits);
      if (before.machinesAtOnce === limits.machinesAtOnce && before.jobsAtOnce === limits.jobsAtOnce) return;
      const describe = (saved: WorkLimits) => `${saved.machinesAtOnce} machines and ${saved.jobsAtOnce} jobs`;
      recordEvent(transaction, {
        machineId: null,
        type: 'limits_changed',
        message: `${limitsChangedMessage}from ${describe(before)} to ${describe(limits)}`,
        actor,
      });
    },
    { behavior: 'immediate' },
  );
}
