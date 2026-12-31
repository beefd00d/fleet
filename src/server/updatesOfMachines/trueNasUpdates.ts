import type { TrueNasUpdates, UpdateUrgency } from '../../shared';
import type { Reader } from '../database/connection';
import { readTrueNasReading } from '../trueNas/describeTrueNas';

/** What TrueNAS itself says about a newer version. Null when Fleet has not read it. */
export function readTrueNasUpdates(database: Reader, machineId: string, now: Date): TrueNasUpdates | null {
  const reading = readTrueNasReading(database, machineId, now);
  if (!reading) return null;
  const { data, readAt, isCurrent } = reading;
  const { newVersion, problem } = data.update ?? {
    newVersion: null,
    problem: 'TrueNAS did not say whether there is a newer version',
  };
  return { version: data.version, newVersion, problem, readAt, isCurrent };
}

export function judgeTrueNasUpdates({ newVersion, problem, isCurrent }: TrueNasUpdates): UpdateUrgency {
  if (problem || !isCurrent) return 'unknown';
  return newVersion ? 'waiting' : 'none';
}
