import type { Reader } from '../database/connection';
import { readLogServers } from '../logServers/logServers';
import { readOldestAcceptable } from '../schedules/schedules';
import { readAllLogCounts } from './logSnapshots';

/** `not_collected` while there are no log servers, and null when nobody could count. */
export type ShownErrorCount = { count: number; isOld: boolean } | 'not_collected' | null;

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
    return found ? { count: found.errors, isOld: isOld(found.countedAt) } : null;
  };
}
