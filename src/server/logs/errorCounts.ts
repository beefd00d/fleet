import type { Reader } from '../database/connection';
import { readLogServers } from '../logServers/logServers';
import { errorCountHours, silentMinutes } from '../../shared';
import { readOldestAcceptable } from '../schedules/schedules';
import { readAllLogCounts } from './logSnapshots';

/** `isPartial` when the server has no lines of the whole day. `not_collected` while there are no log servers, and null when nobody could count. */
export type ShownErrorCount = { count: number; isOld: boolean; isPartial: boolean } | 'not_collected' | null;

/** Whether lines had stopped arriving when the server was asked. The newest errors are missing then. */
export const isBehind = (askedAt: string, lastLineAt: string) =>
  Date.parse(askedAt) - Date.parse(lastLineAt) > silentMinutes * 60_000;
/** A machine writes at least one line every 5 minutes, so a later first line means that earlier ones are missing. */
export const isShort = (askedAt: string, firstLineAt: string) =>
  Date.parse(askedAt) - Date.parse(firstLineAt) < (errorCountHours * 60 - silentMinutes) * 60_000;

/** Whether counts from this moment are older than the schedule explains. */
export function isCountOld(database: Reader, now: Date): (countedAt: string) => boolean {
  const longest = readOldestAcceptable(database, 'log_counts');
  return (countedAt) => longest === null || now.getTime() - new Date(countedAt).getTime() > longest;
}

/** The errors of the last day, for the dashboard. Reads the tables once for all machines. */
export function readErrorCounts(
  database: Reader,
  { machineId, now }: { machineId: string | undefined; now: Date },
): (machineId: string) => ShownErrorCount {
  if (readLogServers(database)?.length === 0) return () => 'not_collected';
  const counts = readAllLogCounts(database, machineId);
  const isOld = isCountOld(database, now);
  return (id) => {
    const found = counts.get(id)?.counts;
    if (!found) return null;
    return {
      count: found.errors,
      isOld: isOld(found.countedAt) || isBehind(found.countedAt, found.lastLineAt),
      isPartial: isShort(found.countedAt, found.firstLineAt),
    };
  };
}
