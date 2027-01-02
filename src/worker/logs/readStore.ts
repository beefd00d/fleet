import { anyLineQuery, lineCountQuery, lineCountsQuery } from '../../server/logs/errorQuery';
import type { LogStoreState } from '../../server/logs/logSnapshots';
import { VictoriaLogsError } from '../../server/integrations/victoriaLogs';
import { silentMinutes, type LogServer } from '../../shared';
import { askMetrics, readMetric } from '../logServers/storeMetrics';
import { askOne, readCount } from './askLogServers';

const minute = 60_000;
const millisecondsPerDay = 24 * 60 * minute;
/** Clocks that are right still differ a little. */
const clockAllowance = 10 * minute;
/** No version of the store that Fleet installed takes lines from later than this. */
const mostDaysAhead = 3;
/** Lines do not wait on the machines for longer, and the log servers keep more, so old days that they delete do not change the number. */
const mostDaysBefore = 7;

/** VictoriaLogs keeps one part for each day in UTC. */
const startOfDay = (moment: number) => Math.floor(moment / millisecondsPerDay) * millisecondsPerDay;

export interface StoreReading {
  receivedLines: number;
  /** Null just after midnight, when nobody can tell. */
  hasLinesOfToday: boolean | null;
  /** Null when there are lines of today, or nobody can tell. */
  olderLines: number | null;
  isReadOnly: boolean;
  hasLaterDays: boolean;
  linesAhead: number;
  /** By journal ID, of the machines that Fleet knows. */
  linesAheadOf: ReadonlyMap<string, number>;
  discardedLines: number;
}

/** What the store does with the lines that it gets. Null when it does not say all of it. */
export async function readStore(
  server: LogServer,
  readToken: string,
  { journalIds, now, signal }: { journalIds: readonly string[]; now: Date; signal: AbortSignal },
): Promise<StoreReading | null> {
  const metrics = await askMetrics(server, readToken, signal);
  if (metrics === null) return null;
  // Without any line yet it has no number for these.
  const receivedLines = readMetric(metrics, 'vl_rows_ingested_total') ?? 0;
  const newestSeconds = readMetric(metrics, 'vl_storage_log_max_timestamp_seconds') ?? 0;
  const readOnly = readMetric(metrics, 'vl_storage_is_read_only');
  const discardedLines = readMetric(metrics, 'vl_rows_dropped_total', 'reason="too_big_timestamp"');
  if (readOnly === null || discardedLines === null) return null;

  const today = startOfDay(now.getTime());
  const ahead = {
    from: new Date(now.getTime() + clockAllowance),
    until: new Date(today + mostDaysAhead * millisecondsPerDay),
    signal,
  };
  try {
    const isJustAfterMidnight = now.getTime() - today <= silentMinutes * minute;
    const ofToday = isJustAfterMidnight
      ? null
      : await askOne(server, readToken, {
          query: anyLineQuery,
          from: new Date(today),
          until: now,
          mostRows: 2,
          signal,
        });
    const hasLinesOfToday = ofToday && ofToday.length > 0;
    const [older] =
      hasLinesOfToday === false
        ? await askOne(server, readToken, {
            query: lineCountQuery,
            from: new Date(today - mostDaysBefore * millisecondsPerDay),
            until: new Date(today - 1),
            mostRows: 2,
            signal,
          })
        : [];
    const [total] = await askOne(server, readToken, { ...ahead, query: lineCountQuery, mostRows: 2 });
    const linesAhead = total ? readCount(total.lines) : 0;
    const rows =
      linesAhead > 0 && journalIds.length > 0
        ? await askOne(server, readToken, {
            ...ahead,
            query: lineCountsQuery(journalIds),
            mostRows: journalIds.length + 1,
          })
        : [];
    return {
      receivedLines,
      hasLinesOfToday,
      olderLines: older ? readCount(older.lines) : null,
      isReadOnly: readOnly > 0,
      hasLaterDays: newestSeconds * 1000 >= startOfDay(now.getTime() + clockAllowance) + 2 * millisecondsPerDay,
      linesAhead,
      linesAheadOf: new Map(rows.map(({ journal_id: id = '', lines }) => [id, readCount(lines)])),
      discardedLines,
    };
  } catch (error) {
    if (error instanceof VictoriaLogsError) return null;
    throw error;
  }
}

/**
 * The store says nowhere that it refuses lines. But then it goes on receiving some, has none of today, and the older ones do not become more.
 * After an outage over midnight those become more, because the machines send first what waited. So that takes two looks. Until then it may
 * refuse them, and is no witness. `answersSince` is that of the log server.
 */
export function judgeStore(
  reading: StoreReading,
  before: LogStoreState | null,
  { now, answersSince }: { now: Date; answersSince: string },
): LogStoreState {
  const { receivedLines, hasLinesOfToday, olderLines, isReadOnly, hasLaterDays, linesAhead, discardedLines } = reading;
  // After a restart it counts from 0.
  const countedBefore = before && receivedLines >= before.receivedLines ? before.receivedLines : 0;
  const mayRefuse = before !== null && hasLinesOfToday === false && receivedLines > countedBefore;
  const isSteady = now.getTime() - Date.parse(answersSince) >= silentMinutes * minute;
  const hasOnlyOld = before !== null && before.olderLines !== null && olderLines !== null;
  const isRefusing = mayRefuse && isSteady && !isReadOnly && hasOnlyOld && olderLines <= (before.olderLines ?? 0);
  const at = now.toISOString();
  const refusingSince = hasLinesOfToday ? null : (before?.refusingSince ?? (isRefusing ? at : null));
  const isStoring = !refusingSince && !isReadOnly && !mayRefuse;
  return {
    receivedLines,
    olderLines,
    refusingSince,
    isReadOnly,
    storesSince: isStoring ? (before ? (before.storesSince ?? at) : answersSince) : null,
    refusedAt: refusingSince ? at : (before?.refusedAt ?? null),
    fullAt: isReadOnly ? at : (before?.fullAt ?? null),
    hasLaterDays,
    linesAhead,
    discardedLines,
  };
}
