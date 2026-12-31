import { firstHealthLimits, healthLimitsSchema, type ChangeResult, type HealthLimits } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { recordEvent } from '../events/events';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

const limitsKey = 'health_limits';

export const readHealthLimits = (database: Reader): HealthLimits =>
  readSavedSetting(database, limitsKey, healthLimitsSchema) ?? firstHealthLimits;

const describe = ({ diskPercent, memoryPercent, trafficPercent, keyExpiryDays }: HealthLimits) =>
  `disk ${diskPercent}%, RAM ${memoryPercent}%, traffic ${trafficPercent}%, key ${keyExpiryDays} days`;

export const saveHealthLimits = (database: Database, limits: HealthLimits, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const before = describe(readHealthLimits(transaction));
      const after = describe(limits);
      writeSavedSetting(transaction, limitsKey, limits);
      if (before !== after) {
        recordEvent(transaction, {
          machineId: null,
          type: 'limits_changed',
          message: `Health limits: from ${before} to ${after}`,
          actor,
        });
      }
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
