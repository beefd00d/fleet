import { and, asc, desc, eq, gt, isNotNull, isNull, or } from 'drizzle-orm';
import {
  benchmarkResultsSchema,
  type BenchmarkMachine,
  type BenchmarkTrigger,
  type BenchmarkAnswer,
  type BenchmarkResults,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { benchmarkRun, location, machine, provider } from '../database/schema';
import { listMissing, type ComparedRun } from './compareRuns';

/**
 * A machine on which nobody asks any more ends its test within this time. Until then none begins anywhere, because the worker can have
 * stopped in the middle of one.
 */
const quietMilliseconds = 2 * 60_000;
const notEndedYet = 'unknown';

type Machine = typeof machine.$inferSelect;

/** The name of the machine on which a benchmark runs, for those that wait. */
export const findMeasuredMachine = (database: Reader) =>
  database
    .select({ name: machine.name })
    .from(benchmarkRun)
    .innerJoin(machine, eq(machine.id, benchmarkRun.machineId))
    .where(isNull(benchmarkRun.status))
    .get()?.name;

/** Whether a benchmark runs on any machine, or can still run after its job ended badly. */
export const isBenchmarkUnderWay = (database: Reader, now = new Date()) =>
  Boolean(
    database
      .select({ id: benchmarkRun.id })
      .from(benchmarkRun)
      .where(
        or(
          isNull(benchmarkRun.status),
          and(
            eq(benchmarkRun.status, 'failed'),
            gt(benchmarkRun.finishedAt, new Date(now.getTime() - quietMilliseconds)),
          ),
        ),
      )
      .limit(1)
      .get(),
  );

/** The machine as it is now, because the results outlive it. */
function describeMachine(database: Reader, target: Machine): BenchmarkMachine {
  const providerName = target.providerId
    ? database.select({ name: provider.name }).from(provider).where(eq(provider.id, target.providerId)).get()?.name
    : undefined;
  const place = target.locationId
    ? database.select().from(location).where(eq(location.id, target.locationId)).get()
    : undefined;
  const { name, productName, threads, cpuModel, ramMb, diskTotalGb, priceCents, termMonths } = target;
  return {
    name,
    provider: providerName ?? null,
    productName,
    location: place ? `${place.city} (${place.code})` : null,
    threads,
    cpuModel,
    ramMb,
    diskTotalGb,
    priceCents,
    termMonths,
  };
}

/** Its row without a status keeps every other benchmark of Fleet waiting. */
export const beginRun = (transaction: Transaction, target: Machine, trigger: BenchmarkTrigger): string =>
  transaction
    .insert(benchmarkRun)
    .values({
      machineId: target.id,
      startedAt: new Date(),
      trigger,
      testVersion: notEndedYet,
      machineThen: describeMachine(transaction, target),
    })
    .returning({ id: benchmarkRun.id })
    .get().id;

/**
 * For the start of the worker, which is the only one that measures. Most runs have ended with their job. One can be left when the worker was
 * killed between the two steps of a cancel, and would keep every other benchmark waiting for ever.
 */
export const endLeftRuns = (database: Database, reason: string) =>
  database
    .update(benchmarkRun)
    .set({ status: 'failed', skipReason: reason, finishedAt: new Date() })
    .where(isNull(benchmarkRun.status))
    .run();

/** A run that was given up before it began. */
export const recordSkip = (
  transaction: Transaction,
  target: Machine,
  { trigger, reason }: { trigger: BenchmarkTrigger; reason: string },
) => endRun(transaction, beginRun(transaction, target, trigger), { status: 'skipped', skipReason: reason });

/** Does nothing for one that has ended already. */
export function endRun(
  transaction: Transaction,
  runId: string,
  values: Partial<Pick<typeof benchmarkRun.$inferInsert, 'skipReason'>> & { status: 'skipped' | 'failed' },
) {
  transaction
    .update(benchmarkRun)
    .set({ ...values, finishedAt: new Date() })
    .where(and(eq(benchmarkRun.id, runId), isNull(benchmarkRun.status)))
    .run();
}

export function saveAnswer(
  transaction: Transaction,
  runId: string,
  { testVersion, toolVersions, loadBefore, stealPercent, ...measured }: BenchmarkAnswer,
  added: Pick<BenchmarkResults, 'networkNote' | 'dailyStealPercent'>,
): string | null {
  const results: BenchmarkResults = { ...measured, ...added };
  const titles = listMissing(results);
  const missing =
    titles.length > 0 ? `No result for: ${titles.join('; ')}. Its test ended early or took too long` : null;
  transaction
    .update(benchmarkRun)
    .set({
      status: missing ? 'failed' : 'ok',
      skipReason: missing,
      finishedAt: new Date(),
      testVersion,
      toolVersions: Object.fromEntries(
        Object.entries(toolVersions).flatMap(([tool, version]) => (version ? [[tool, version]] : [])),
      ),
      loadBefore,
      stealPercent,
      // Every field is JSON already.
      results,
    })
    .where(and(eq(benchmarkRun.id, runId), isNull(benchmarkRun.status)))
    .run();
  return missing;
}

/** Every run of a machine with results, the oldest first. One of which a part failed has the others. */
export const listComparedRuns = (database: Reader, machineId: string): ComparedRun[] =>
  database
    .select()
    .from(benchmarkRun)
    .where(and(eq(benchmarkRun.machineId, machineId), isNotNull(benchmarkRun.results)))
    .orderBy(asc(benchmarkRun.startedAt))
    .all()
    .flatMap(({ startedAt, testVersion, toolVersions, results }) => {
      const known = benchmarkResultsSchema.safeParse(results).data;
      return known ? [{ startedAt, testVersion, toolVersions: toolVersions ?? {}, results: known }] : [];
    });

export const listRuns = (database: Reader, machineId: string, count: number) =>
  database
    .select()
    .from(benchmarkRun)
    .where(eq(benchmarkRun.machineId, machineId))
    .orderBy(desc(benchmarkRun.startedAt))
    .limit(count)
    .all();
