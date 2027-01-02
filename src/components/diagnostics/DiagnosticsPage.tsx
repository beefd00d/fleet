import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Segmented, Select, Spin, Switch, Typography } from 'antd';
import { useRef, useState } from 'react';
import {
  diagnosticsQuery,
  diagnosticsSetupQuery,
  runningAtOnceQuery,
  workTimesQuery,
} from '../../functions/diagnostics';
import {
  fleetItself,
  fleetTaskKeys,
  jobTitles,
  jobTypes,
  jobTypesToCome,
  machineTaskKeys,
  taskDefinitions,
  type DiagnosticPeriod,
  type DiagnosticsRow,
  type DiagnosticView,
} from '../../shared';
import { NoteWithMore } from '../common/MoreInformation';
import { RunningAtOnceCharts } from './charts/RunningAtOnceCharts';
import { WorkTimesCharts } from './charts/WorkTimesCharts';
import { DiagnosticsList } from './DiagnosticsList';
import { toRequest, type DiagnosticsSearch } from './diagnosticsSearch';
import { RunDrawer } from './RunList';

const viewLabels: { value: DiagnosticView; label: string }[] = [
  { value: 'tasks', label: 'Scheduled tasks' },
  { value: 'jobs', label: 'Jobs' },
  { value: 'steps', label: 'Job steps' },
];
const periodLabels: { value: DiagnosticPeriod; label: string }[] = [
  { value: 'day', label: '24 hours' },
  { value: 'week', label: '7 days' },
  { value: 'month', label: '30 days' },
  { value: 'quarter', label: '90 days' },
];

const taskOptions = [...fleetTaskKeys, ...machineTaskKeys].map((key) => ({
  value: key as string,
  label: taskDefinitions[key].title,
}));
const jobOptions = jobTypes
  .filter((type) => !jobTypesToCome.includes(type))
  .map((type) => ({ value: type as string, label: jobTitles[type] }));

/** Most answers come before it, and a spinner for a moment only flickers. */
const spinnerDelayMilliseconds = 150;

interface DiagnosticsPageProps {
  search: DiagnosticsSearch;
  /** What the owner chose while its numbers are still read. Those of `search` are shown until then. */
  next: DiagnosticsSearch | null;
  onSearch: (changed: DiagnosticsSearch) => void;
}

/** How long the work of Fleet takes and waits. */
export function DiagnosticsPage({ search, next, onSearch }: DiagnosticsPageProps) {
  const request = toRequest(search);
  const { view, perMachine, machine, work } = request;
  const { data: setup } = useSuspenseQuery(diagnosticsSetupQuery());
  const { data: rows } = useSuspenseQuery(diagnosticsQuery(request));
  const { data: times } = useSuspenseQuery(workTimesQuery(request));
  const { data: running } = useSuspenseQuery(runningAtOnceQuery(request));
  const table = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<DiagnosticsRow | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <Typography.Paragraph className="mb-0">
        Work waits when Fleet is busy with as many machines or jobs as{' '}
        <Link to="/settings/general">Settings &gt; General</Link> allows.
      </Typography.Paragraph>
      <Segmented
        className="self-start"
        aria-label="Period"
        value={toRequest(next ?? search).period}
        options={periodLabels}
        onChange={(chosen) => onSearch({ period: chosen })}
      />
      <Spin spinning={next !== null} delay={spinnerDelayMilliseconds}>
        <div className="flex flex-col gap-4">
          <WorkTimesCharts
            times={times}
            chosen={request}
            onChoose={(chosen) => {
              if (machine === null && chosen.view === view && chosen.work === work) {
                onSearch({ work: undefined });
                return;
              }
              // The bars are for all machines, and the table has to show the same runs.
              onSearch({ view: chosen.view, work: chosen.work, machine: undefined });
              table.current?.scrollIntoView();
            }}
          />
          <RunningAtOnceCharts running={running} />
          <div ref={table} className="flex scroll-mt-20 flex-wrap items-center gap-3">
            <Segmented
              aria-label="What to show"
              value={view}
              options={viewLabels}
              // The keys of tasks and of jobs are different lists.
              onChange={(chosen) =>
                onSearch({ view: chosen, ...((chosen === 'tasks') !== (view === 'tasks') && { work: undefined }) })
              }
            />
            <Select
              className="w-full md:w-64"
              aria-label="Machine"
              placeholder="All machines"
              allowClear
              showSearch={{ optionFilterProp: 'label' }}
              value={machine}
              onChange={(chosen?: string) => onSearch({ machine: chosen })}
              options={[
                { value: fleetItself, label: 'Fleet itself' },
                ...setup.machines.map(({ id, name }) => ({ value: id, label: name })),
              ]}
            />
            <Select
              className="w-full md:w-72"
              aria-label={view === 'tasks' ? 'Task' : 'Job'}
              placeholder={view === 'tasks' ? 'All tasks' : 'All jobs'}
              allowClear
              showSearch={{ optionFilterProp: 'label' }}
              value={work}
              onChange={(chosen?: string) => onSearch({ work: chosen })}
              options={view === 'tasks' ? taskOptions : jobOptions}
            />
            <label className="flex items-center gap-2">
              <Switch checked={perMachine} onChange={(chosen) => onSearch({ perMachine: chosen || undefined })} />
              One row per machine
            </label>
          </div>
          <DiagnosticsList rows={rows} perMachine={perMachine} hasWaiting={view !== 'steps'} onOpen={setOpened} />
          <NoteWithMore
            title="How runs are counted"
            more={[
              'A run belongs to the period in which it started.',
              'A job that was run again counts once, with its last attempt.',
              "A deleted machine's runs are deleted with it.",
              'Fleet does not record how long jobs paused, so their total time is not known.',
              `For frequent polls, such as ${taskDefinitions.pulse_read.title}, Fleet keeps only hourly totals. Their wait before start is not recorded.`,
              'Runs of scheduled tasks are kept for 90 days.',
            ]}
          >
            Half of the runs took no longer than the median, and 95 out of 100 no longer than the 95% value. Runs that
            were skipped, cancelled or interrupted, or are still running, count as runs, but not toward the durations.
            The total time leaves out jobs that pause. Values marked ≈ are within 6%.
          </NoteWithMore>
        </div>
      </Spin>
      <RunDrawer row={opened} request={request} onClose={() => setOpened(null)} />
    </div>
  );
}
