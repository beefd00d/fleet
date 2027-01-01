import { eq } from 'drizzle-orm';
import {
  benchmarkResultsSchema,
  benchmarkTriggerLabels,
  formatPrice,
  isProxmoxNode,
  type BenchmarkMachine,
  type BenchmarkStatus,
} from '../../shared';
import type { Reader } from '../database/connection';
import { machine, type benchmarkRun } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { jobParametersSchema } from '../jobs/jobParameters';
import { readMainRoleCode } from '../machines/mainRole';
import { readSchedule } from '../schedules/schedules';
import type { AccessSettings } from '../ssh/access';
import { compareMetric, listMetrics, type ComparedRun, type Metric } from './compareRuns';
import { describeLimit, findBenchmarkProblem, isOnSchedule, planNetwork } from './findBenchmarkProblem';
import { findBenchmarkJob } from './queueBenchmark';
import { listComparedRuns, listRuns } from './runs';

const runsShown = 60;

/** A run whose row was never ended, such as after a restore of a backup, still has words. */
const describeStatus = (status: BenchmarkStatus | null): BenchmarkStatus | 'running' => status ?? 'running';

const describePlan = ({ provider, productName, location, threads, cpuModel, ramMb, diskTotalGb }: BenchmarkMachine) =>
  [
    provider,
    productName,
    location,
    threads && `${threads} ${threads === 1 ? 'thread' : 'threads'}`,
    cpuModel,
    ramMb && `${Math.round(ramMb / 1024)} GB RAM`,
    diskTotalGb && `${diskTotalGb} GB disk`,
  ]
    .filter(Boolean)
    .join(', ');

const describePrice = ({ priceCents, termMonths }: BenchmarkMachine) => {
  if (priceCents === null) return null;
  const term = termMonths === null ? 'term unknown' : termMonths === 1 ? 'for 1 month' : `for ${termMonths} months`;
  return `${formatPrice(priceCents)} ${term}`;
};

function describeRun(row: typeof benchmarkRun.$inferSelect) {
  const results = benchmarkResultsSchema.safeParse(row.results).data;
  return {
    id: row.id,
    at: formatMoment(row.startedAt),
    trigger: benchmarkTriggerLabels[row.trigger],
    state: describeStatus(row.status),
    reason: row.skipReason,
    plan: describePlan(row.machineThen),
    price: describePrice(row.machineThen),
    hasResults: results !== undefined,
    loadBefore: row.loadBefore,
    stealPercent: row.stealPercent,
    dailyStealPercent: results?.dailyStealPercent ?? null,
    networkNote: results ? (results.networkNote ?? results.network?.problem ?? null) : null,
    networkBytes: results?.network?.usedBytes ?? null,
    tools: Object.entries({ test: results ? row.testVersion : null, ...row.toolVersions })
      .filter(([, version]) => version)
      .map(([name, version]) => `${name} ${version}`)
      .join(', '),
  };
}

/** One chart. Moments also as numbers, because they place the points. */
function describeMetric(runs: readonly ComparedRun[], metric: Metric) {
  const { key, title, unit, isJudged } = metric;
  const { points, baseline } = compareMetric(runs, metric);
  const withValue = new Set(points.map(({ at }) => at.getTime()));
  return {
    key,
    title,
    unit,
    isJudged,
    baseline,
    isHigherBetter: metric.isHigherBetter,
    // Runs without a value that can say why.
    gaps: runs.flatMap(({ startedAt, results }) => {
      const reason = withValue.has(startedAt.getTime()) ? null : metric.explain?.(results);
      return reason ? [{ time: startedAt.getTime(), at: formatMoment(startedAt), reason }] : [];
    }),
    points: points.map(({ at, ...point }) => ({ ...point, time: at.getTime(), at: formatMoment(at) })),
  };
}

function describeWaiting(database: Reader, machineId: string) {
  const waiting = findBenchmarkJob(database, machineId);
  if (!waiting) return null;
  const { notBefore } = jobParametersSchema.safeParse(waiting.parameters).data ?? {};
  const isLater = waiting.status === 'queued' && notBefore !== undefined && notBefore > Date.now();
  return {
    jobId: waiting.id,
    isRunning: waiting.status === 'running',
    at: isLater ? formatMoment(new Date(notBefore)) : null,
  };
}

/** Everything for the tab. A machine that is retired keeps its runs, and only the button goes. */
export function readBenchmarks(database: Reader, machineId: string, settings: AccessSettings) {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return null;
  const compared = listComparedRuns(database, machineId);
  const plan = planNetwork(database, target);
  return {
    problem: findBenchmarkProblem(database, machineId, settings),
    waiting: describeWaiting(database, machineId),
    network: {
      isOn: plan.isOn,
      text: plan.isOn ? describeLimit(plan) : plan.reason,
      canChange: plan.isOn || plan.isOwnersChoice,
    },
    isProxmoxNode: isProxmoxNode(readMainRoleCode(database, machineId)),
    isScheduleOn: readSchedule(database, 'benchmark', machineId).enabled,
    isOnSchedule: isOnSchedule(database, machineId),
    runs: listRuns(database, machineId, runsShown).map(describeRun),
    metrics: listMetrics(compared)
      .map((metric) => describeMetric(compared, metric))
      .filter(({ points, gaps }) => points.length + gaps.length > 0),
  };
}
export type Benchmarks = NonNullable<ReturnType<typeof readBenchmarks>>;
export type BenchmarkMetric = Benchmarks['metrics'][number];
