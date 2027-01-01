import { and, eq, gt, lte, notInArray, sql } from 'drizzle-orm';
import type { Transaction } from '../database/connection';
import { machine, trafficCounter, trafficPeriod } from '../database/schema';
import type { PulseSnapshot } from '../integrations/pulse';
import { findCountedInterfaces } from './countedInterfaces';
import { findPeriod, type Period } from './findPeriod';

/** Traffic that nobody saw in a shorter time than this is too little to matter in a month. */
const ignoredGapMilliseconds = 5 * 60_000;

type PeriodRow = typeof trafficPeriod.$inferSelect;

/**
 * The row of a period, made when it is missing. When the owner changes the day of the reset or the timezone, the row that runs now gets
 * the new dates and keeps what was counted, and is incomplete from then on.
 */
function openPeriod(
  transaction: Transaction,
  machineId: string,
  { start, end }: Period,
  moment: Date,
  complete: boolean,
) {
  const running = transaction
    .select()
    .from(trafficPeriod)
    .where(
      and(
        eq(trafficPeriod.machineId, machineId),
        lte(trafficPeriod.periodStart, moment),
        gt(trafficPeriod.periodEnd, moment),
      ),
    )
    .all();
  const matching = running.find(({ periodStart, periodEnd }) => +periodStart === +start && +periodEnd === +end);
  if (matching && running.length === 1) return matching;
  const others = running.filter((row) => row !== matching);
  for (const { id } of running) transaction.delete(trafficPeriod).where(eq(trafficPeriod.id, id)).run();
  const largest = (column: 'bytesIn' | 'bytesOut') => Math.max(0, ...running.map((row) => row[column]));
  const values = {
    periodEnd: end,
    bytesIn: largest('bytesIn'),
    bytesOut: largest('bytesOut'),
    complete: others.length === 0 && complete,
  };
  return (
    transaction
      .insert(trafficPeriod)
      .values({ machineId, periodStart: start, ...values })
      // One with the same start that has ended already goes on, together with what was counted since.
      .onConflictDoUpdate({
        target: [trafficPeriod.machineId, trafficPeriod.periodStart],
        set: {
          periodEnd: end,
          bytesIn: sql`${trafficPeriod.bytesIn} + ${values.bytesIn}`,
          bytesOut: sql`${trafficPeriod.bytesOut} + ${values.bytesOut}`,
          complete: false,
        },
      })
      .returning()
      .get()
  );
}

const update = (transaction: Transaction, { id }: PeriodRow, values: Partial<PeriodRow>) =>
  transaction.update(trafficPeriod).set(values).where(eq(trafficPeriod.id, id)).run();

/**
 * Adds what a machine has sent and received since its last report to the running period. `isSameSource` is false when the counters of before
 * can be of another machine.
 */
export function addTraffic(
  transaction: Transaction,
  { machineId, snapshot, isSameSource }: { machineId: string; snapshot: PulseSnapshot; isSameSource: boolean },
) {
  if (!isSameSource) transaction.delete(trafficCounter).where(eq(trafficCounter.machineId, machineId)).run();
  const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || !snapshot.reportedAt) return;
  const reportedAt = new Date(snapshot.reportedAt);
  const startedAt = snapshot.startedAt ? new Date(snapshot.startedAt) : null;
  const interfaces = findCountedInterfaces(snapshot, target.hosting);
  const counters = transaction.select().from(trafficCounter).where(eq(trafficCounter.machineId, machineId)).all();
  // A counter that is not in every report would hide a restart or the end of a period, so one that comes back starts again.
  const names = interfaces.map(({ name }) => name);
  transaction
    .delete(trafficCounter)
    .where(and(eq(trafficCounter.machineId, machineId), notInArray(trafficCounter.interface, names)))
    .run();
  if (interfaces.length === 0) return;

  const readTimes = counters.map(({ readAt }) => readAt.getTime());
  const lastRead = readTimes.length > 0 ? new Date(Math.max(...readTimes)) : null;
  // Pulse repeats the last report of a machine that is silent.
  if (lastRead && +lastRead === +reportedAt) return;

  const hasRestarted = Boolean(lastRead && startedAt && startedAt > lastRead);
  let bytesIn = 0;
  let bytesOut = 0;
  let isMissingSome = lastRead === null;
  for (const { name, receivedBytes, sentBytes } of interfaces) {
    const before = counters.find((counter) => counter.interface === name);
    const isReset =
      hasRestarted || Boolean(before && (receivedBytes < before.lastRxBytes || sentBytes < before.lastTxBytes));
    if (isReset) {
      bytesIn += receivedBytes;
      bytesOut += sentBytes;
      // What came between the last report and the restart is lost.
      const silentUntil = hasRestarted && startedAt ? startedAt : reportedAt;
      if (lastRead && +silentUntil - +lastRead > ignoredGapMilliseconds) isMissingSome = true;
    } else if (before) {
      bytesIn += receivedBytes - before.lastRxBytes;
      bytesOut += sentBytes - before.lastTxBytes;
    } else isMissingSome = true;
    const values = { lastRxBytes: receivedBytes, lastTxBytes: sentBytes, readAt: reportedAt };
    transaction
      .insert(trafficCounter)
      .values({ machineId, interface: name, ...values })
      .onConflictDoUpdate({ target: [trafficCounter.machineId, trafficCounter.interface], set: values })
      .run();
  }

  const period = findPeriod(reportedAt, target.trafficResetDay);
  // Nobody can say how much of it belongs to which period.
  const isSplit = Boolean(lastRead && lastRead < period.start && +reportedAt - +lastRead > ignoredGapMilliseconds);
  const isComplete = !isMissingSome && !isSplit;
  if (isSplit && lastRead) {
    transaction
      .update(trafficPeriod)
      .set({ complete: false })
      .where(
        and(
          eq(trafficPeriod.machineId, machineId),
          lte(trafficPeriod.periodStart, lastRead),
          gt(trafficPeriod.periodEnd, lastRead),
        ),
      )
      .run();
  }
  const row = openPeriod(transaction, machineId, period, reportedAt, isComplete);
  update(transaction, row, {
    bytesIn: row.bytesIn + bytesIn,
    bytesOut: row.bytesOut + bytesOut,
    complete: row.complete && isComplete,
  });
}
