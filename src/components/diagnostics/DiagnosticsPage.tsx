import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Segmented, Select, Switch, Typography } from 'antd';
import { useState } from 'react';
import { diagnosticsQuery, diagnosticsSetupQuery } from '../../functions/diagnostics';
import {
  fleetItself,
  fleetTaskKeys,
  jobTitles,
  machineTaskKeys,
  taskDefinitions,
  type DiagnosticPeriod,
  type DiagnosticsRow,
  type DiagnosticView,
} from '../../shared';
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
];

// A poll leaves no runs, and neither does a task that is not built.
const taskOptions = [...fleetTaskKeys, ...machineTaskKeys]
  .filter((key) => !taskDefinitions[key].integration)
  .map((key) => ({ value: key as string, label: taskDefinitions[key].title }));
const jobOptions = Object.entries(jobTitles).map(([value, label]) => ({ value, label }));

interface DiagnosticsPageProps {
  search: DiagnosticsSearch;
  onSearch: (changed: DiagnosticsSearch) => void;
}

/** How long the work of Fleet takes and waits. */
export function DiagnosticsPage({ search, onSearch }: DiagnosticsPageProps) {
  const request = toRequest(search);
  const { view, period, perMachine, machine, work } = request;
  const { data: setup } = useSuspenseQuery(diagnosticsSetupQuery());
  const { data: rows } = useSuspenseQuery(diagnosticsQuery(request));
  const [opened, setOpened] = useState<DiagnosticsRow | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <Typography.Paragraph className="mb-0">
        Work waits when Fleet is busy with as many machines or jobs as{' '}
        <Link to="/settings/general">Settings &gt; General</Link> allows.
      </Typography.Paragraph>
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          aria-label="What to show"
          value={view}
          options={viewLabels}
          // The keys of tasks and of jobs are different lists.
          onChange={(chosen) =>
            onSearch({ view: chosen, ...((chosen === 'tasks') !== (view === 'tasks') && { work: undefined }) })
          }
        />
        <Segmented
          aria-label="Period"
          value={period}
          options={periodLabels}
          onChange={(chosen) => onSearch({ period: chosen })}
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
      <Typography.Paragraph type="secondary">
        A run belongs to the period in which it started. Half of the runs took no longer than the median, and 95 out of
        100 no longer than the 95% value. Runs that were skipped, are still running or ended because Fleet was stopped
        count as runs, but are left out of the durations. A job that was run again counts once, with its last attempt.
        Runs of scheduled tasks are kept for 90 days.
      </Typography.Paragraph>
      <RunDrawer row={opened} request={request} onClose={() => setOpened(null)} />
    </div>
  );
}
