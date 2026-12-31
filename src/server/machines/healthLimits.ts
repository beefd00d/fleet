import { firstHealthLimits, healthLimitsSchema, type ChangeResult, type HealthLimits } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

const limitsKey = 'health_limits';

export const readHealthLimits = (database: Reader): HealthLimits =>
  readSavedSetting(database, limitsKey, healthLimitsSchema) ?? firstHealthLimits;

export function saveHealthLimits(database: Database, limits: HealthLimits): ChangeResult {
  writeSavedSetting(database, limitsKey, limits);
  return { ok: true };
}
