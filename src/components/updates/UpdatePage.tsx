import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Descriptions, Popconfirm, Steps, Tag, Typography } from 'antd';
import { useState } from 'react';
import { lookForReleases, requestVersion, updateStateQuery } from '../../functions/updates';
import type { Release, UpdatePhase, UpdateReport, UpdateState } from '../../shared';
import { Markdown } from '../common/Markdown';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';
import { useUpdateProgress } from './useUpdateProgress';

const setupCommand = 'git pull && ./bootstrap/install.sh root@<ip>';
const setupCommandElsewhere = 'git pull && ./bootstrap/install.sh --admin-user <user> root@<Tailscale address>';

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
          current={steps.findIndex((step) => step.phase === phase)}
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
  const runChange = useChange();
  const [isBusy, setIsBusy] = useState(false);
  const [newest] = state.newerReleases;
  const isBlocked = !state.canUpdate || state.isJobRunning;

  const change = async (version: string) => {
    setIsBusy(true);
    await runChange(() => requestVersion({ data: { version } }), 'Fleet asked for the other version');
    setIsBusy(false);
  };
  const check = async () => {
    setIsBusy(true);
    await runChange(async () => {
      queryClient.setQueryData(updateStateQuery().queryKey, await lookForReleases());
      return { ok: true };
    }, 'Checked');
    setIsBusy(false);
  };

  return (
    <>
      {state.report?.result && <LastResult report={state.report} />}
      {state.request?.problem && <Alert type="error" showIcon title={state.request.problem} />}
      <Card
        title="Fleet's version"
        extra={
          <Button onClick={() => void check()} loading={isBusy}>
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
            { key: 'checked', label: 'Last check', children: state.checkedAt ?? 'Never' },
          ]}
        />
        {state.checkProblem && <Alert className="mt-2" type="warning" showIcon title={state.checkProblem} />}
        {!state.canUpdate && (
          <Alert
            className="mt-2"
            type="info"
            showIcon
            title="This Fleet was not set up by the installer, so it cannot update itself."
          />
        )}
        {state.previous && <GoBack previous={state.previous} isBlocked={isBlocked || isBusy} onChoose={change} />}
      </Card>
      {newest && (
        <Card
          title={`What changes with Fleet ${newest.version}`}
          extra={
            <Button type="primary" disabled={isBlocked} loading={isBusy} onClick={() => void change(newest.version)}>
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

interface GoBackProperties {
  previous: { version: string; until: string };
  isBlocked: boolean;
  onChoose: (version: string) => Promise<void>;
}

function GoBack({ previous: { version, until }, isBlocked, onChoose }: GoBackProperties) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Popconfirm
        title={`Go back to Fleet ${version}?`}
        description="The database goes back too. Changes made in Fleet since the update will be lost."
        okText="Go back"
        onConfirm={() => void onChoose(version)}
      >
        <Button danger disabled={isBlocked}>
          Go back to {version}
        </Button>
      </Popconfirm>
      <Typography.Text type="secondary">Possible until {until}</Typography.Text>
      <GuideLink to={guideLinks.goingBack}>Read this before you go back</GuideLink>
    </div>
  );
}

function ReleaseNotes({ release }: { release: Release }) {
  return (
    <section aria-label={`Fleet ${release.version}`}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <a href={release.address} target="_blank" rel="noreferrer">
          Fleet {release.version}
        </a>
        <Typography.Text type="secondary">{release.publishedAt}</Typography.Text>
        {release.changesMachineSetup && <Tag color="orange">Also changes this machine&apos;s setup</Tag>}
      </div>
      <Markdown text={release.notes} />
      {release.changesMachineSetup && <SetupStep />}
    </section>
  );
}

function SetupStep() {
  return (
    <Typography.Paragraph className="mt-2 mb-0">
      The update leaves the machine&apos;s own setup alone. For that, run this afterwards in your clone of Fleet, on the
      workstation that set the machine up: <code>{setupCommand}</code>. On another workstation of your tailnet, with
      your user on the machine: <code>{setupCommandElsewhere}</code>{' '}
      <GuideLink to={guideLinks.machineSetup}>How this works</GuideLink>
    </Typography.Paragraph>
  );
}

const failureTitles = {
  undone: 'did not work and was undone',
  refused: 'was not installed',
  failed: 'failed, and so did putting back the version from before',
} as const;
const restoreFailureTitles = {
  undone: 'The restored backup did not work and was undone',
  refused: 'The backup was not restored',
  failed: 'Restoring the backup failed, and so did putting back the data from before',
} as const;

function LastResult({ report: { action, result, version, message, changesMachineSetup } }: { report: UpdateReport }) {
  if (result === 'succeeded') {
    return <Alert type="success" showIcon title={message} description={changesMachineSetup && <SetupStep />} />;
  }
  return (
    result && (
      <Alert
        type={result === 'failed' ? 'error' : 'warning'}
        showIcon
        title={action === 'restore' ? restoreFailureTitles[result] : `Fleet ${version} ${failureTitles[result]}`}
        description={message}
      />
    )
  );
}
