import type { TrueNasUpdates, UpdateUrgency } from '../../shared';
import type { Reader } from '../database/connection';
import { formatMoment } from '../formatMoment';
import { readTrueNasReading } from '../trueNas/trueNasReading';

/** The version, and what TrueNAS says about a newer one. Pulse does not pass that on. Null when nobody has read the system. */
export function readTrueNasUpdates(database: Reader, machineId: string, now: Date): TrueNasUpdates | null {
  const reading = readTrueNasReading(database, machineId, now);
  if (!reading) return null;
  const { source, data, readAt, isCurrent } = reading;
  const { newVersion, problem } = data.update ?? {
    newVersion: null,
    problem:
      source === 'pulse'
        ? 'Pulse does not pass on whether there is a newer version'
        : 'TrueNAS did not say whether there is a newer version',
  };
  return { source, version: data.version, newVersion, problem, readAt: formatMoment(readAt), isCurrent };
}

export function judgeTrueNasUpdates({ source, newVersion, problem, isCurrent }: TrueNasUpdates): UpdateUrgency {
  if (source === 'pulse') return 'not_checked';
  if (problem || !isCurrent) return 'unknown';
  return newVersion ? 'waiting' : 'none';
}
