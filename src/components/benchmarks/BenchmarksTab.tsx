import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Empty, Modal, Pagination, Segmented, Table, Tag } from 'antd';
import { useState } from 'react';
import { benchmarksQuery, startBenchmark } from '../../functions/benchmarks';
import type { BenchmarkMetric, Benchmarks } from '../../server/benchmarks/readBenchmarks';
import { formatGigabytes, leastDiskSeconds, longestTurnMinutes } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { usePages } from '../domains/usePages';
import { useStartJob } from '../machineUpdates/useStartJob';
import { BenchmarkChoiceSection } from './BenchmarkChoiceSection';
import { formatValue, MetricChart } from './MetricChart';

type Run = Benchmarks['runs'][number];

const stateTags: Readonly<Record<Run['state'], [label: string, color: string]>> = {
  ok: ['Measured', 'success'],
  skipped: ['Skipped', 'default'],
  failed: ['Failed', 'error'],
  running: ['Running', 'processing'],
};

/** The speed of one machine over time. There is no comparison of machines here on purpose. */
export function BenchmarksTab({ machineId }: { machineId: string }) {
  const { data } = useSuspenseQuery(benchmarksQuery(machineId));
  if (!data) return null;
  const { problem, metrics, runs } = data;
  return (
    <div className="flex flex-col gap-6 pt-2">
      {problem === null ? (
        <>
          <Measure machineId={machineId} data={data} />
          <Choices machineId={machineId} data={data} />
        </>
      ) : (
        <p className="m-0">
          <LinkedText text={problem} />. Earlier results are kept here.
        </p>
      )}
      {runs.length === 0 ? (
        <Empty description="This machine has never been benchmarked" />
      ) : (
        <Results metrics={metrics} />
      )}
      {runs.length > 0 && <RunList runs={runs} />}
    </div>
  );
}

function Measure({ machineId, data }: { machineId: string; data: Benchmarks }) {
  const { waiting, network } = data;
  return (
    <section aria-label="Measure" className="flex flex-col gap-3">
      {waiting && (
        <Alert
          type="info"
          showIcon
          title={
            <>
              {waiting.isRunning
                ? 'A benchmark is running.'
                : waiting.at
                  ? `The next benchmark starts at ${waiting.at}.`
                  : `A benchmark is queued. Fleet benchmarks one machine at a time, which takes about 5 minutes and rarely up to ${longestTurnMinutes}. The job says what it is waiting for.`}{' '}
              <Link to="/jobs/$jobId" params={{ jobId: waiting.jobId }}>
                Open the job
              </Link>
            </>
          }
        />
      )}
      {!waiting?.isRunning && <StartButton machineId={machineId} network={network} />}
    </section>
  );
}

function Choices({ machineId, data }: { machineId: string; data: Benchmarks }) {
  const { network, isProxmoxNode, isScheduleOn, isOnSchedule } = data;
  return (
    <>
      <BenchmarkChoiceSection
        machineId={machineId}
        choice="network"
        title="Network test"
        label="Include the network test in benchmarks"
        isOn={network.isOn}
        canChange={network.canChange}
      >
        {network.isOn && 'On. '}
        {network.text}. <Link to="/settings/benchmarks">Limit and locations</Link>
      </BenchmarkChoiceSection>
      <BenchmarkChoiceSection
        machineId={machineId}
        choice="schedule"
        title="Schedule"
        label={`Benchmark this ${isProxmoxNode ? 'node' : 'machine'} on schedule`}
        isOn={isOnSchedule}
        // It can have been turned off while the machine was a node.
        canChange={isProxmoxNode || !isOnSchedule}
      >
        {isProxmoxNode && (isOnSchedule ? 'On. ' : 'Off. ')}
        {isScheduleOn && isOnSchedule ? (
          <>
            Fleet also runs benchmarks on a schedule. The{' '}
            <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'schedules' }}>
              Schedules
            </Link>{' '}
            tab shows when.
          </>
        ) : isScheduleOn ? (
          'Fleet does not run benchmarks on a schedule.'
        ) : (
          'Fleet does not run benchmarks automatically, because the schedule is off.'
        )}
        {isProxmoxNode && ' While this node is being benchmarked, its guests are slower for about 5 minutes.'}
      </BenchmarkChoiceSection>
    </>
  );
}

function StartButton({ machineId, network }: { machineId: string; network: Benchmarks['network'] }) {
  const { isStarting, start } = useStartJob();
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div>
      <Button onClick={() => setIsOpen(true)}>Benchmark now</Button>
      <p className="mt-2 mb-0 text-text-secondary">Run it before and after a plan change to see the difference.</p>
      <Modal
        open={isOpen}
        title="Benchmark now?"
        okText="Start"
        confirmLoading={isStarting}
        onOk={() => void start(() => startBenchmark({ data: { machineId } }))}
        onCancel={() => setIsOpen(false)}
      >
        <ul className="m-0 list-disc ps-5">
          <li>For about 5 minutes it uses the full CPU and disk capacity, so services on the machine are slower.</li>
          <li>{network.text}.</li>
          <li>It writes a 2 GB file, which is always deleted.</li>
          <li>Some providers limit heavy use. Some cheap plans are throttled for a while afterwards.</li>
          <li>It is skipped while the machine is busy, and the list of runs then says why.</li>
        </ul>
      </Modal>
    </div>
  );
}

const views = ['Charts', 'Table'] as const;

function Results({ metrics }: { metrics: BenchmarkMetric[] }) {
  const [view, setView] = useState<(typeof views)[number]>('Charts');
  if (metrics.length === 0) return <Empty description="No results yet" />;
  return (
    <section aria-label="Results">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-base font-semibold">Results over time</h3>
        <Segmented aria-label="View" options={[...views]} value={view} onChange={setView} />
      </div>
      {view === 'Charts' ? (
        <>
          <p className="mt-0 mb-3 text-text-secondary">
            The dashed line is the baseline, the median of the first three runs. A vertical line marks a new baseline,
            set after a change to the test or its programs. A disk test that takes less than {leastDiskSeconds} seconds
            is not rated, because on a fast disk the result depends on chance and the host&apos;s memory. The network is
            never rated.
          </p>
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {metrics.map((metric) => (
              <MetricChart key={metric.key} metric={metric} />
            ))}
          </div>
        </>
      ) : (
        <ResultTable metrics={metrics} />
      )}
    </section>
  );
}

/** One row for each run, the newest first. */
function ResultTable({ metrics }: { metrics: BenchmarkMetric[] }) {
  const times = new Map(
    metrics.flatMap(({ points, gaps }) => [...points, ...gaps].map(({ time, at }) => [time, at] as const)),
  );
  const rows = [...times].toSorted(([first], [second]) => second - first).map(([time, at]) => ({ time, at }));
  return (
    <Table
      size="small"
      rowKey="time"
      pagination={false}
      scroll={{ x: 'max-content' }}
      dataSource={rows}
      columns={[
        { title: 'Run', dataIndex: 'at' },
        ...metrics.map(({ key, title, unit, points, gaps }) => ({
          key,
          title: `${title} (${unit})`,
          render: (_: unknown, { time }: { time: number }) => {
            const point = points.find((entry) => entry.time === time);
            if (!point) return gaps.find((entry) => entry.time === time)?.reason ?? 'Not measured';
            const note = point.isSlow ? ' (slow)' : point.isTooShort ? ' (not rated)' : '';
            return `${formatValue(point.value)}${point.seconds === null ? '' : ` over ${formatValue(point.seconds)} s`}${note}`;
          },
        })),
      ]}
    />
  );
}

const formatPercent = (value: number | null) => (value === null ? 'unknown' : `${value.toFixed(1)}%`);

function RunList({ runs }: { runs: Run[] }) {
  const { pickPage, pagination } = usePages(runs.length, 'runs');
  return (
    <section aria-label="Runs">
      <h3 className="mt-0 mb-2 text-base font-semibold">Runs</h3>
      <ul className="m-0 list-none p-0">
        {pickPage(runs).map((run) => (
          <li key={run.id} className="border-0 border-t border-solid border-border py-2 break-words first:border-t-0">
            <RunEntry run={run} />
          </li>
        ))}
      </ul>
      <Pagination {...pagination} className="mt-2" align="end" />
      <p className="mt-2 mb-0 text-text-secondary">
        Steal is CPU time that the host gave to other customers while this machine needed it.
      </p>
    </section>
  );
}

function RunEntry({ run }: { run: Run }) {
  const [label, color] = stateTags[run.state];
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {run.at}
        <Tag color={color}>{label}</Tag>
        <span className="text-text-secondary">Started by: {run.trigger}</span>
      </div>
      {run.reason && (
        <div>
          <LinkedText text={run.reason} />
        </div>
      )}
      {run.networkNote && <div>Without the network: {run.networkNote}</div>}
      {run.hasResults && (
        <div>
          Load before {run.loadBefore ?? 'unknown'}, steal {formatPercent(run.stealPercent)} during the test and{' '}
          {formatPercent(run.dailyStealPercent)} over the day before
          {run.networkBytes !== null && `, ${formatGigabytes(run.networkBytes)} of traffic`}
        </div>
      )}
      <div className="text-text-secondary">
        {run.plan}. {run.price ?? 'Price unknown'}
      </div>
      {run.hasResults && <div className="text-text-secondary">{run.tools}</div>}
    </>
  );
}
