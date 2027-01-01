import type { TrueNasUpdates, UpdateUrgency } from '../../shared';
import { formatMoment } from '../formatMoment';
import type { TrueNasReading } from '../trueNas/trueNasReading';

/** The version, and what TrueNAS says about a newer one. Pulse does not pass that on. Null when nobody has read the system. */
export function describeTrueNasUpdates(reading: TrueNasReading | null): TrueNasUpdates | null {
  if (!reading) return null;
  const { source, data, readAt, isCurrent } = reading;
  const { newVersion, problem } = data.update ?? {
    newVersion: null,
    problem:
      source === 'pulse'
        ? 'Pulse does not report whether a newer version is available'
        : 'TrueNAS did not report whether a newer version is available',
  };
  return { source, version: data.version, newVersion, problem, readAt: formatMoment(readAt), isCurrent };
}

export function judgeTrueNasUpdates({ source, newVersion, problem, isCurrent }: TrueNasUpdates): UpdateUrgency {
  if (source === 'pulse') return 'not_checked';
  if (problem || !isCurrent) return 'unknown';
  return newVersion ? 'waiting' : 'none';
}
