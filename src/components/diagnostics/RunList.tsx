import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Drawer, Empty, Pagination, Segmented, Spin } from 'antd';
import { useState } from 'react';
import { runsQuery } from '../../functions/diagnostics';
import {
  runsOnPage,
  type DiagnosticsRequest,
  type DiagnosticsRow,
  type DiagnosticsRun,
  type RunsRequest,
} from '../../shared';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { describeFailure } from '../connection/connection';
import { JobStateText } from '../jobs/jobText';
import { PollChart } from './charts/PollChart';
import { RunsChart } from './charts/RunsChart';
import { formatDuration, formatOptional, formatSize, waitReasonLabels } from './diagnosticsText';

const drawerWidth = 640;

interface RunDrawerProps {
  /** Null while it is closed. */
  row: DiagnosticsRow | null;
  request: DiagnosticsRequest;
  onClose: () => void;
}

/** The single runs behind one row of the list, or the hours of a poll. */
export function RunDrawer({ row, request, onClose }: RunDrawerProps) {
  return (
    <Drawer
      open={row !== null}
      onClose={onClose}
      size={drawerWidth}
      title={row && [row.title, row.jobTitle, row.machine?.name].filter(Boolean).join(' - ')}
      destroyOnHidden
    >
      {row?.isPoll && <PollChart key={row.id} request={{ period: request.period, work: row.work }} />}
      {row && !row.isPoll && (
        <div key={row.id} className="flex flex-col gap-4">
          <RunsChart
            request={{
              view: request.view,
              period: request.period,
              machine: row.machine?.id ?? request.machine,
              work: row.work,
              step: row.step,
            }}
          />
          <RunList row={row} request={request} />
        </div>
      )}
    </Drawer>
  );
}

function RunList({ row, request }: Pick<RunDrawerProps, 'request'> & { row: DiagnosticsRow }) {
  const [order, setOrder] = useState<RunsRequest['order']>('newest');
  const [page, setPage] = useState(1);
  const { view, period } = request;
  const machine = row.machine?.id ?? request.machine;
  const { data, error } = useQuery(runsQuery({ view, period, machine, work: row.work, step: row.step, order, page }));
  if (!data) return error ? <Alert type="error" showIcon title={describeFailure(error)} /> : <Spin />;
  return (
    <MachineOfTexts value={row.machine?.id ?? null}>
      <div className="flex flex-col gap-3">
        <Segmented<RunsRequest['order']>
          className="self-start"
          aria-label="Order"
          value={order}
          onChange={(chosen) => {
            setOrder(chosen);
            setPage(1);
          }}
          options={[
            { value: 'newest', label: 'Newest first' },
            { value: 'slowest', label: 'Slowest first' },
          ]}
        />
        {data.runs.length === 0 && <Empty description="No runs in this period" />}
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0" aria-label="Runs">
          {data.runs.map((run) => (
            <li key={run.id} className="py-3">
              <Run run={run} isStep={view === 'steps'} showsMachine={row.machine === null} />
            </li>
          ))}
        </ul>
        <Pagination
          className="self-end"
          current={page}
          pageSize={runsOnPage}
          total={data.total}
          showSizeChanger={false}
          hideOnSinglePage
          onChange={setPage}
        />
      </div>
    </MachineOfTexts>
  );
}

function Run({ run, isStep, showsMachine }: { run: DiagnosticsRun; isStep: boolean; showsMachine: boolean }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>{run.startedText}</span>
        <JobStateText state={run.state} />
        {showsMachine && run.machineName && <span>{run.machineName}</span>}
        {run.jobId && (
          <Link to="/jobs/$jobId" params={{ jobId: run.jobId }}>
            Open the job
          </Link>
        )}
      </div>
      {run.note && (
        <div className="text-text-secondary">
          <LinkedText text={run.note} />
        </div>
      )}
      <div>
        Took {formatOptional(run.duration)}
        {!isStep && run.waiting !== null && `, waited ${formatDuration(run.waiting)}`}
      </div>
      {run.waits.map(({ reason, milliseconds }) => (
        <div key={reason} className="text-text-secondary">
          {waitReasonLabels[reason]}: {formatDuration(milliseconds)}
        </div>
      ))}
      {run.reads.map(({ machineName, login, program, save, answerBytes }, index) => (
        <div key={index} className="text-text-secondary">
          {run.machineName ? '' : `${machineName}: `}
          login {formatDuration(login)}, reading {formatOptional(program)}, saving {formatOptional(save)}, answer{' '}
          {formatSize(answerBytes)}
        </div>
      ))}
    </>
  );
}
