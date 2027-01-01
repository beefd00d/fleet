import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Modal, Segmented, Switch, Table, Tag } from 'antd';
import { useState } from 'react';
import { benchmarksQuery, chooseForBenchmarks, startBenchmark } from '../../functions/benchmarks';
import type { BenchmarkMetric, Benchmarks } from '../../server/benchmarks/readBenchmarks';
import { formatGigabytes, leastDiskSeconds, longestTurnMinutes, type BenchmarkChoice } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { useStartJob } from '../machineUpdates/useStartJob';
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
        <Controls machineId={machineId} data={data} />
      ) : (
        <p className="m-0">
          <LinkedText text={problem} />. Earlier results stay here.
        </p>
      )}
      {runs.length === 0 ? <p className="m-0">This machine was never measured.</p> : <Results metrics={metrics} />}
      {runs.length > 0 && <RunList runs={runs} />}
    </div>
  );
}

function Controls({ machineId, data }: { machineId: string; data: Benchmarks }) {
  const { waiting, network, isProxmoxNode, isScheduleOn, isOnSchedule } = data;
  const change = useChange();
  const choose = (key: keyof BenchmarkChoice, isOn: boolean) =>
    void change(() => chooseForBenchmarks({ data: { machineId, key, isOn } }), 'Saved');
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
                  ? `The next benchmark begins at ${waiting.at}.`
                  : `A benchmark waits for its turn. Fleet measures one machine at a time, which takes about 5 minutes and rarely up to ${longestTurnMinutes}. The job says what it waits for.`}{' '}
              <Link to="/jobs/$jobId" params={{ jobId: waiting.jobId }}>
                Open the job
              </Link>
            </>
          }
        />
      )}
      {!waiting?.isRunning && <StartButton machineId={machineId} network={network} />}
      <div className="flex items-start gap-3">
        <Switch
          aria-label="Network test"
          checked={network.isOn}
          disabled={!network.canChange}
          onChange={(isOn) => choose('network', isOn)}
        />
        <span>
          Network test. <span className="text-text-secondary">{network.text}.</span>{' '}
          <Link to="/settings/benchmarks">Limit and locations</Link>
        </span>
      </div>
      {isProxmoxNode && (
        <div className="flex items-start gap-3">
          <Switch
            aria-label="Measure this node on the schedule"
            checked={isOnSchedule}
            onChange={(isOn) => choose('schedule', isOn)}
          />
          <span>
            Measure this node on the schedule.{' '}
            <span className="text-text-secondary">Its guests are slower for about 5 minutes each time.</span>
          </span>
        </div>
      )}
      <p className="m-0 text-text-secondary">
        {isScheduleOn && isOnSchedule ? (
          <>
            Fleet also measures by itself. The tab{' '}
            <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'schedules' }}>
              Schedules
            </Link>{' '}
            says when.
          </>
        ) : (
          'Fleet does not measure by itself.'
        )}
      </p>
    </section>
  );
}

function StartButton({ machineId, network }: { machineId: string; network: Benchmarks['network'] }) {
  const { isStarting, start } = useStartJob();
  const [isOpen, setIsOpen] = useState(false);
  return (
    <div>
      <Button type="primary" onClick={() => setIsOpen(true)}>
        Benchmark now
      </Button>
      <p className="mt-2 mb-0 text-text-secondary">
        Run it before and after a change of the plan, to see what it brought.
      </p>
      <Modal
        open={isOpen}
        title="Benchmark now?"
        okText="Measure"
        confirmLoading={isStarting}
        onOk={() => void start(() => startBenchmark({ data: { machineId } }))}
        onCancel={() => setIsOpen(false)}
      >
        <ul className="m-0 list-disc ps-5">
          <li>For about 5 minutes it uses the whole CPU and disk, so services on the machine are slower.</li>
          <li>{network.text}.</li>
          <li>It writes a file of 2 GB, which is always deleted.</li>
          <li>Some providers limit heavy use. Some cheap plans slow down for a while after it.</li>
          <li>It is skipped while the machine is busy, and the list of runs then says why.</li>
        </ul>
      </Modal>
    </div>
  );
}

const views = ['Charts', 'Table'] as const;

function Results({ metrics }: { metrics: BenchmarkMetric[] }) {
  const [view, setView] = useState<(typeof views)[number]>('Charts');
  if (metrics.length === 0) return <p className="m-0">No run has given results yet.</p>;
  return (
    <section aria-label="Results">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h3 className="m-0 text-base font-semibold">Results over time</h3>
        <Segmented options={[...views]} value={view} onChange={setView} />
      </div>
      {view === 'Charts' ? (
        <>
          <p className="mt-0 mb-3 text-text-secondary">
            The dashed line is the usual speed, the middle one of the first three runs. An upright line marks a new one,
            after a change of the test or its programs. A disk test that takes less than {leastDiskSeconds} seconds is
            not judged, because on a fast disk chance and the memory of the host decide it. The network is never judged.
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
            const note = point.isSlow ? ' (slow)' : point.isTooShort ? ' (not judged)' : '';
            return `${formatValue(point.value)}${point.seconds === null ? '' : ` over ${formatValue(point.seconds)} s`}${note}`;
          },
        })),
      ]}
    />
  );
}

const formatPercent = (value: number | null) => (value === null ? 'unknown' : `${value.toFixed(1)}%`);

/** One cell for each run, in columns where there is room, so that a phone shows the reason without scrolling sideways. */
function RunList({ runs }: { runs: Run[] }) {
  return (
    <section aria-label="Runs">
      <h3 className="mt-0 mb-2 text-base font-semibold">Runs</h3>
      <Table
        size="small"
        rowKey="id"
        showHeader={false}
        pagination={{ pageSize: 12, hideOnSinglePage: true }}
        dataSource={runs}
        columns={[{ title: 'Run', render: (_, run) => <RunEntry run={run} /> }]}
      />
      <p className="mt-2 mb-0 text-text-secondary">
        Steal is CPU time that the host gave to other customers while this machine wanted it.
      </p>
    </section>
  );
}

function RunEntry({ run }: { run: Run }) {
  const [label, color] = stateTags[run.state];
  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-2 break-words md:grid-cols-4 [&>*]:min-w-0">
      <div>
        {run.at}
        <div className="text-text-secondary">Started by: {run.trigger}</div>
      </div>
      <div>
        <Tag color={color}>{label}</Tag>
        {run.reason && (
          <div>
            <LinkedText text={run.reason} />
          </div>
        )}
        {run.networkNote && <div className="text-text-secondary">Without the network: {run.networkNote}</div>}
      </div>
      <div>
        {run.plan}
        <div className="text-text-secondary">{run.price ?? 'Price unknown'}</div>
      </div>
      {run.hasResults && (
        <div>
          Load before {run.loadBefore ?? 'unknown'}, steal {formatPercent(run.stealPercent)} during the test and{' '}
          {formatPercent(run.dailyStealPercent)} over the day before
          {run.networkBytes !== null && `, ${formatGigabytes(run.networkBytes)} of traffic`}
          <div className="text-text-secondary">{run.tools}</div>
        </div>
      )}
    </div>
  );
}
