import { and, avg, gte, lt, max, min, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Transaction } from '../database/connection';
import { monitorResult, monitorResultHour } from '../database/schema';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

const hour = 3_600_000;
const day = 24 * hour;
const resultRetentionMilliseconds = 7 * day;
const hourRetentionMilliseconds = 365 * day;
const rolledKey = 'uptime_rolled_until';

/** Until when the single results are added up, in milliseconds since 1970. Before this the hours count, and after it the single results. */
export const readRolledUntil = (database: Parameters<typeof readSavedSetting>[0]): number =>
  readSavedSetting(database, rolledKey, z.number()) ?? 0;

const countOf = (condition: ReturnType<typeof sql>) => sql<number>`sum(case when ${condition} then 1 else 0 end)`;
/** What an hour and a stretch of single results have in common. */
export const resultCounts = {
  okCount: countOf(sql`${monitorResult.ok} = 1`),
  failedCount: countOf(sql`${monitorResult.ok} = 0`),
  unknownCount: countOf(sql`${monitorResult.ok} is null`),
};

/** Adds up every hour that is over, once, and removes what is too old. Does nothing for the rest of the hour. */
export function rollUp(transaction: Transaction, now = new Date()) {
  const until = Math.floor(now.getTime() / hour) * hour;
  // Later than now when the clock was ahead once. What came since would otherwise count nowhere.
  const rolledUntil = Math.min(readRolledUntil(transaction), until);
  if (until === readRolledUntil(transaction)) return;
  const first = transaction
    .select({ at: min(monitorResult.checkedAt) })
    .from(monitorResult)
    .where(gte(monitorResult.checkedAt, new Date(rolledUntil)))
    .get()?.at;
  for (let start = first ? Math.floor(first.getTime() / hour) * hour : until; start < until; start += hour) {
    const rows = transaction
      .select({
        monitorId: monitorResult.monitorId,
        fromMachineId: monitorResult.fromMachineId,
        addressFamily: monitorResult.addressFamily,
        ...resultCounts,
        // Of the answers only: the time until a failure says nothing about how fast it is.
        averageResponseMs: avg(sql`case when ${monitorResult.ok} = 1 then ${monitorResult.responseMs} end`).mapWith(
          Number,
        ),
        slowestResponseMs: max(
          sql<number>`case when ${monitorResult.ok} = 1 then ${monitorResult.responseMs} end`,
        ).mapWith(Number),
      })
      .from(monitorResult)
      .where(and(gte(monitorResult.checkedAt, new Date(start)), lt(monitorResult.checkedAt, new Date(start + hour))))
      .groupBy(monitorResult.monitorId, monitorResult.fromMachineId, monitorResult.addressFamily)
      .all();
    if (rows.length === 0) continue;
    transaction
      .insert(monitorResultHour)
      .values(rows.map((row) => ({ ...row, hourStart: new Date(start) })))
      .onConflictDoNothing()
      .run();
  }
  writeSavedSetting(transaction, rolledKey, until);
  transaction
    .delete(monitorResult)
    .where(lt(monitorResult.checkedAt, new Date(now.getTime() - resultRetentionMilliseconds)))
    .run();
  transaction
    .delete(monitorResultHour)
    .where(lt(monitorResultHour.hourStart, new Date(now.getTime() - hourRetentionMilliseconds)))
    .run();
}
