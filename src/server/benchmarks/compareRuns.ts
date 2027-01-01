import {
  leastDiskSeconds,
  leastNetworkSeconds,
  networkProblemLabels,
  slowerPercent,
  type BenchmarkResults,
} from '../../shared';

// Judges the speed of a machine over time. The network is only shown, because its results depend on other people's servers.

/** The normal speed is the median of this many runs. */
const runsOfBaseline = 3;
const week = 7 * 86_400_000;
const hundredPercent = 100;

export interface ComparedRun {
  startedAt: Date;
  testVersion: string;
  toolVersions: Record<string, string>;
  results: BenchmarkResults;
}

type Tool = 'openssl' | 'fio' | 'iperf3';

export interface Metric {
  key: string;
  title: string;
  unit: string;
  isHigherBetter: boolean;
  tool: Tool;
  isJudged: boolean;
  read: (results: BenchmarkResults) => number | null;
  /** How long its test ran, where that can be too short to judge the value. */
  readSeconds?: (results: BenchmarkResults) => number | null;
  /** Why there is no value, when the run knows it. */
  explain?: (results: BenchmarkResults) => string | null;
  /** What was asked for. Another one cannot be compared. */
  readSettings: (results: BenchmarkResults) => string;
}

const ofDisk = (blockSize: '4k' | '64k' | '512k' | '1m', title: string): Metric => ({
  key: `disk_${blockSize}`,
  title: `Disk, ${title}`,
  unit: 'operations/s',
  isHigherBetter: true,
  tool: 'fio',
  isJudged: true,
  read: ({ disk }) => {
    const found = disk.mixed.find((entry) => entry.blockSize === blockSize);
    return found ? found.readOperations + found.writeOperations : null;
  },
  readSeconds: ({ disk }) => disk.mixed.find((entry) => entry.blockSize === blockSize)?.seconds ?? null,
  readSettings: ({ disk }) => disk.settings,
});
const ofCpu = (key: 'oneThread' | 'allThreads', title: string): Metric => ({
  key: `cpu_${key}`,
  title: `CPU, ${title}`,
  unit: 'MB/s',
  isHigherBetter: true,
  tool: 'openssl',
  isJudged: true,
  read: ({ cpu }) => cpu[key],
  // With another number of threads, all of them together say nothing about a slower machine.
  readSettings: ({ cpu }) => (key === 'allThreads' ? `${cpu.settings} on ${cpu.threads}` : cpu.settings),
});
const ofLatency = (key: 'half' | 'most', title: string): Metric => ({
  key: `latency_${key}`,
  title: `Disk response time, ${title}`,
  unit: 'ms',
  isHigherBetter: false,
  tool: 'fio',
  isJudged: true,
  read: ({ latency }) => latency[key],
  readSettings: ({ latency }) => latency.settings,
});

const fixedMetrics: readonly Metric[] = [
  ofCpu('oneThread', 'one thread'),
  ofCpu('allThreads', 'all threads'),
  ofDisk('4k', '4 KB blocks'),
  ofDisk('64k', '64 KB blocks'),
  ofDisk('512k', '512 KB blocks'),
  ofDisk('1m', '1 MB blocks'),
  ofLatency('half', '50% of requests'),
  ofLatency('most', '99% of requests'),
];

const ofNetwork = (host: string, name: string): Metric[] =>
  (
    [
      ['out', `to ${name}`, 'Mbit/s', true],
      ['in', `from ${name}`, 'Mbit/s', true],
      ['response', `response time of ${name}`, 'ms', false],
    ] as const
  ).map(([key, title, unit, isHigherBetter]) => ({
    key: `network_${host}_${key}`,
    title: `Network, ${title}`,
    unit,
    isHigherBetter,
    tool: 'iperf3',
    isJudged: false,
    read: ({ network }) => {
      const place = network?.places.find((entry) => entry.host === host);
      if (!place) return null;
      if (key === 'response') return place.responseMilliseconds;
      const found = place[key];
      return found && found.seconds >= leastNetworkSeconds ? found.speed : null;
    },
    readSeconds: ({ network }) =>
      key === 'response' ? null : (network?.places.find((entry) => entry.host === host)?.[key]?.seconds ?? null),
    explain: ({ network, networkNote }) => {
      if (!network) return networkNote && 'Without the network';
      const place = network.places.find((entry) => entry.host === host);
      if (!place) return null;
      if (key === 'response') {
        return place.problems.in === 'route' ? networkProblemLabels.route : 'No response to ping';
      }
      const found = place[key];
      if (found) return `Too short to rate: ${found.seconds} s`;
      const problem = place.problems[key];
      return problem && networkProblemLabels[problem];
    },
    readSettings: ({ network }) => network?.settings ?? '',
  }));

/** Those of the last run with a network test come last. A location that the owner took away is not among them. */
export function listMetrics(runs: readonly ComparedRun[]): Metric[] {
  const places = runs.findLast(({ results }) => results.network?.places.length)?.results.network?.places ?? [];
  return [...fixedMetrics, ...places.flatMap(({ host, name }) => ofNetwork(host, name))];
}

export interface Point {
  at: Date;
  value: number;
  /** The first one after something about the test changed, so that older values say nothing about it. */
  isNewBaseline: boolean;
  isSlow: boolean;
  /** How long its test ran, where that matters. */
  seconds: number | null;
  /** Shown, and neither judged nor part of the usual speed. */
  isTooShort: boolean;
}

interface Series {
  points: Point[];
  /** Null until there are enough runs. */
  baseline: number | null;
}

const middleOf = (values: number[]) =>
  values.toSorted((first, second) => first - second)[Math.floor(values.length / 2)];

const isSlower = (value: number, baseline: number, isHigherBetter: boolean) =>
  isHigherBetter
    ? value < baseline * (1 - slowerPercent / hundredPercent)
    : value > baseline * (1 + slowerPercent / hundredPercent);

/** All runs of one machine that ended well, the oldest first. */
export function compareMetric(runs: readonly ComparedRun[], metric: Metric): Series {
  const points: Point[] = [];
  let test: string | undefined;
  let first: number[] = [];
  let baseline: number | null = null;
  for (const { startedAt: at, testVersion, toolVersions, results } of runs) {
    const value = metric.read(results);
    if (value === null) continue;
    const sameTest = JSON.stringify([testVersion, toolVersions[metric.tool] ?? null, metric.readSettings(results)]);
    const isNewBaseline = test !== undefined && test !== sameTest;
    if (test !== sameTest) {
      test = sameTest;
      first = [];
      baseline = null;
    }
    const seconds = metric.readSeconds?.(results) ?? null;
    const isTooShort = metric.isJudged && seconds !== null && seconds < leastDiskSeconds;
    const isSlow =
      metric.isJudged && !isTooShort && baseline !== null && isSlower(value, baseline, metric.isHigherBetter);
    points.push({ at, value, isNewBaseline, isSlow, seconds, isTooShort });
    if (baseline === null && !isTooShort) {
      first.push(value);
      if (first.length === runsOfBaseline) baseline = middleOf(first) ?? null;
    }
  }
  return { points, baseline };
}

/** What gave no value although it was asked for, so that the run did not end well. */
export const listMissing = (results: BenchmarkResults): string[] =>
  fixedMetrics.filter((metric) => metric.read(results) === null).map(({ title }) => title);

export interface SlowResult {
  key: string;
  title: string;
  unit: string;
  value: number;
  baseline: number;
  /** When the first of the slow runs was. */
  since: Date;
}

/** The slow runs at the end, with none in between that was as fast as usual. */
function readStreak({ points }: Series): Point[] {
  const lastGood = points.findLastIndex(({ isSlow }) => !isSlow);
  return points.slice(lastGood + 1);
}

/** What was slower than usual in every run for a week or more. One slow run can be chance, and two in a row can share a bad day. */
export const findSlowResults = (runs: readonly ComparedRun[]): SlowResult[] =>
  fixedMetrics.flatMap(({ key, title, unit, ...metric }) => {
    const series = compareMetric(runs, { key, title, unit, ...metric });
    const streak = readStreak(series);
    const [first, last] = [streak[0], streak.at(-1)];
    if (!first || !last || series.baseline === null || last.at.getTime() - first.at.getTime() < week) return [];
    return [{ key, title, unit, value: last.value, baseline: series.baseline, since: first.at }];
  });

/** Whether the last run is the first slow one in some value, so that the next day should show whether it was chance. */
export const needsRepetition = (runs: readonly ComparedRun[]): boolean =>
  fixedMetrics.some((metric) => {
    const last = runs.at(-1);
    const streak = readStreak(compareMetric(runs, metric));
    return streak.length === 1 && streak[0]?.at === last?.startedAt;
  });
