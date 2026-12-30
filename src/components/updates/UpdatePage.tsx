import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Descriptions, Popconfirm, Steps, Tag, Typography } from 'antd';
import { lookForReleases, requestVersion, updateStateQuery } from '../../functions/updates';
import type { Release, UpdatePhase, UpdateReport, UpdateState } from '../../shared';
import { formatMoment } from '../formatMoment';
import { useUpdateProgress } from './useUpdateProgress';

const setupCommand = 'git pull && ./bootstrap/install.sh root@<ip>';

const steps: readonly { phase: UpdatePhase; title: string }[] = [
  { phase: 'downloading', title: 'Download and check the signatures' },
  { phase: 'backing_up', title: 'Stop Fleet and make a backup' },
  { phase: 'starting', title: 'Start the other version' },
  { phase: 'checking', title: 'Watch it for 2 minutes' },
];

export function UpdatePage({ state: initialState }: { state: UpdateState }) {
  const { state, isConnected } = useUpdateProgress(initialState);
  return (
    <div className="flex max-w-3xl flex-col gap-4">
      {state.request?.isRunning ? (
        <Progress state={state} version={state.request.version} isConnected={isConnected} />
      ) : (
        <Choice state={state} />
      )}
    </div>
  );
}

function Progress({ state, version, isConnected }: { state: UpdateState; version: string; isConnected: boolean }) {
  const { report, request } = state;
  // The report of an earlier update is there until the updater has read the new request.
  const isAboutThis = report && request && report.startedAt >= request.requestedAt;
  const phase = isAboutThis ? report.phase : 'downloading';
  const current = steps.findIndex((step) => step.phase === phase);
  return (
    <Card title={`Changing to Fleet ${version}`}>
      {phase === 'undoing' ? (
        <Alert
          type="warning"
          showIcon
          title={`Fleet ${version} does not work. The version from before is being put back.`}
        />
      ) : (
        <Steps
          orientation="vertical"
          size="small"
          current={current}
          items={steps.map(({ phase: key, title }) => ({ key, title }))}
        />
      )}
      <Typography.Paragraph type="secondary" className="mt-4 mb-0" role="status">
        {isConnected
          ? 'This page follows by itself. No job starts until this has finished.'
          : 'Fleet is restarting. This page connects again by itself.'}
      </Typography.Paragraph>
    </Card>
  );
}

function Choice({ state }: { state: UpdateState }) {
  const queryClient = useQueryClient();
  const check = useMutation({
    mutationFn: () => lookForReleases(),
    onSuccess: (newState) => queryClient.setQueryData(updateStateQuery().queryKey, newState),
  });
  const change = useMutation({
    mutationFn: (version: string) => requestVersion({ data: { version } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: updateStateQuery().queryKey }),
  });
  const refusal = change.data && !change.data.started ? change.data.reason : null;
  const [newest] = state.newerReleases;
  const isBlocked = !state.canUpdate || state.isJobRunning;

  return (
    <>
      {state.report?.result && <LastResult report={state.report} />}
      {state.request?.problem && <Alert type="error" showIcon title={state.request.problem} />}
      {refusal && <Alert type="error" showIcon title={refusal} />}
      {(change.isError || check.isError) && (
        <Alert type="error" showIcon title="Fleet could not do this. The reason is in its log." />
      )}
      <Card
        title="Fleet's version"
        extra={
          <Button onClick={() => check.mutate()} loading={check.isPending}>
            Check now
          </Button>
        }
      >
        <Descriptions
          size="small"
          column={1}
          items={[
            {
              key: 'installed',
              label: 'Installed',
              children: `${state.currentVersion}${state.isBuilt ? ', built on this machine' : ''}`,
            },
            { key: 'newest', label: 'Newest', children: newest?.version ?? 'No newer version is known' },
            { key: 'checked', label: 'Last check', children: formatMoment(state.checkedAt) },
          ]}
        />
        {state.checkProblem && <Alert type="warning" showIcon title={state.checkProblem} />}
        {!state.canUpdate && (
          <Alert type="info" showIcon title="This Fleet was not set up by the installer, so it cannot update itself." />
        )}
        {state.previous && (
          <Popconfirm
            title={`Go back to Fleet ${state.previous.version}?`}
            description="The database goes back too. Changes made in Fleet since the update will be lost."
            okText="Go back"
            onConfirm={() => state.previous && change.mutate(state.previous.version)}
          >
            <Button danger disabled={isBlocked} loading={change.isPending}>
              Go back to {state.previous.version}
            </Button>
          </Popconfirm>
        )}
        {state.previous && (
          <Typography.Text type="secondary" className="ml-2">
            Possible until {formatMoment(state.previous.until)}
          </Typography.Text>
        )}
      </Card>
      {newest && (
        <Card
          title={`What changes with Fleet ${newest.version}`}
          extra={
            <Button
              type="primary"
              disabled={isBlocked}
              loading={change.isPending}
              onClick={() => change.mutate(newest.version)}
            >
              Update Fleet
            </Button>
          }
        >
          {state.isJobRunning && (
            <Alert className="mb-4" type="info" showIcon title="A job is running. Update when it has finished." />
          )}
          <div className="flex flex-col gap-4">
            {state.newerReleases.map((release) => (
              <ReleaseNotes key={release.version} release={release} />
            ))}
          </div>
        </Card>
      )}
    </>
  );
}

function ReleaseNotes({ release }: { release: Release }) {
  return (
    <section aria-label={`Fleet ${release.version}`}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <a href={release.address} target="_blank" rel="noreferrer">
          Fleet {release.version}
        </a>
        <Typography.Text type="secondary">{formatMoment(release.publishedAt)}</Typography.Text>
        {release.changesMachineSetup && <Tag color="orange">Also changes this machine&apos;s setup</Tag>}
      </div>
      <Typography.Paragraph className="mb-0 whitespace-pre-wrap">{release.notes}</Typography.Paragraph>
      {release.changesMachineSetup && (
        <Typography.Paragraph className="mt-2 mb-0">
          After the update, run this on your workstation, in your clone of Fleet: <code>{setupCommand}</code>
        </Typography.Paragraph>
      )}
    </section>
  );
}

function LastResult({ report }: { report: UpdateReport }) {
  if (report.result === 'succeeded') {
    return (
      <Alert
        type="success"
        showIcon
        title={report.message}
        description={
          report.changesMachineSetup && (
            <>
              This version also changes the machine&apos;s own setup. Run this on your workstation, in your clone of
              Fleet: <code>{setupCommand}</code>
            </>
          )
        }
      />
    );
  }
  const titles = {
    undone: `Fleet ${report.version} did not work and was undone`,
    refused: `Fleet ${report.version} was not installed`,
    failed: `The change to Fleet ${report.version} failed`,
  };
  return (
    <Alert
      type={report.result === 'failed' ? 'error' : 'warning'}
      showIcon
      title={report.result ? titles[report.result] : null}
      description={report.message}
    />
  );
}
