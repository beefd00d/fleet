import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Reader, Transaction } from '../database/connection';
import { snapshot } from '../database/schema';

const stealKey = 'cpu_time';
const hundredPercent = 100;
/** An average over less says nothing about a day, and one that is older nothing about now. */
const shortestMilliseconds = 60 * 60_000;
const oldestMilliseconds = 2 * 24 * 60 * 60_000;

const counter = z.number().int().nonnegative();
/** The counters since the machine started, in ticks. */
const cpuTimeSchema = z.object({ total: counter, steal: counter, startedAt: counter });
export type CpuTime = z.infer<typeof cpuTimeSchema>;

const stealSchema = cpuTimeSchema.extend({
  /** Of all CPU time between the last two readings. Null after the first one and after a restart. */
  percent: z.number().min(0).max(hundredPercent).nullable(),
});

const readRow = (database: Reader, machineId: string) => {
  const row = database
    .select()
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, stealKey)))
    .get();
  const known = stealSchema.safeParse(row?.payload).data;
  return row && known ? { ...known, fetchedAt: row.fetchedAt } : null;
};

/** What the machine could not use over the last day, because its host gave the time to others. Null when that is not known. */
export function readDailySteal(database: Reader, machineId: string, now = new Date()): number | null {
  const row = readRow(database, machineId);
  return row && now.getTime() - row.fetchedAt.getTime() < oldestMilliseconds ? row.percent : null;
}

export function saveCpuTime(transaction: Transaction, machineId: string, time: CpuTime, now = new Date()) {
  const before = readRow(transaction, machineId);
  const isSameRun = before !== null && before.startedAt === time.startedAt && time.total > before.total;
  const isLongEnough = before !== null && now.getTime() - before.fetchedAt.getTime() >= shortestMilliseconds;
  // Asked for twice in a short time. The older counters stay, so that the next reading has a whole day.
  if (isSameRun && !isLongEnough) return;
  const percent = isSameRun
    ? Math.min(
        hundredPercent,
        Math.max(0, ((time.steal - before.steal) * hundredPercent) / (time.total - before.total)),
      )
    : null;
  const values = { payload: { ...time, percent }, fetchedAt: now };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: stealKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}
