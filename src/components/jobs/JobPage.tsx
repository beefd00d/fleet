import { PageContainer } from '@ant-design/pro-components';
import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Alert, App, Button, Card, Collapse, Form, Modal, Popconfirm } from 'antd';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { cancelJob, jobLogQuery, jobQuery, machineAccessQuery, runJobAgain } from '../../functions/jobs';
import {
  isSetupJob,
  isTrueNasJob,
  refusedLoginsBeforeWarning,
  type JobLogLine,
  type JobPage as Job,
  type JobStepView,
} from '../../shared';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { MovingNote } from '../domains/MovingNote';
import { PointBackButton } from '../domains/PointBackButton';
import { GuideLink } from '../guides/GuideLink';
import { failedJobLinks } from '../guides/guideLinks';
import { UpdateRunMachines } from '../machineUpdates/UpdateRunMachines';
import { firstLoginValues, LoginFields, readLogin, refusalQuestion, type LoginValues } from './LoginFields';
import { useNoticedJob } from './JobFollower';
import { JobStateText } from './jobText';

const statesToShow: readonly string[] = ['running', 'failed', 'interrupted'];

/** One job: its steps, and what they print while they run. */
export function JobPage({ jobId }: { jobId: string }) {
  const { data: job } = useSuspenseQuery(jobQuery(jobId));
  const lines = useJobLog(jobId, job?.isActive ?? false);
  useNoticedJob(job?.isActive ?? false);
  if (!job) return null;
  // The setup went on without it, and only the checks can put it right.
  const leftBehind = job.steps.find(
    ({ key, state, note }) => key === 'finalize' && state === 'succeeded' && note,
  )?.note;
  const problemGuide = job.state === 'failed' ? failedJobLinks[job.type] : null;
  return (
    <MachineOfTexts value={job.machineId}>
      <PageContainer
        title={job.title}
        content={
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <JobStateText state={job.state} />
            {job.machineId && (
              <Link to="/machines/$machineId" params={{ machineId: job.machineId }}>
                {job.machineName ?? 'The machine'}
              </Link>
            )}
            {job.domainNames.map((name) => (
              <Link key={name} to="/domains" search={{ domains: name }}>
                {name}
              </Link>
            ))}
            <span className="text-text-secondary">Started {job.createdAt}</span>
            {problemGuide && <GuideLink to={problemGuide}>What to do if this fails</GuideLink>}
            {job.finishedAt && <span className="text-text-secondary">Ended {job.finishedAt}</span>}
          </div>
        }
        extra={<JobActions job={job} />}
      >
        {job.move && (
          <div className="mb-4">
            <MovingNote from={job.move.machineName} isDone>
              {job.move.problem === null ? (
                <PointBackButton move={job.move} />
              ) : (
                <span>
                  Fleet cannot point {job.move.name} back: <LinkedText text={job.move.problem} />.
                </span>
              )}
            </MovingNote>
          </div>
        )}
        {job.updateRun && (
          <Card size="small" className="mb-4">
            <UpdateRunMachines run={job.updateRun} />
          </Card>
        )}
        {job.withoutSteps.map(({ key, title, problem }) => (
          <Alert
            key={key}
            className="mb-4"
            type="warning"
            showIcon
            title={`Done, but without this step: ${title}`}
            description={
              <>
                <span className="wrap-anywhere">
                  <LinkedText text={problem} />.{' '}
                </span>
                {job.machineId && (
                  <Link to="/machines/$machineId" params={{ machineId: job.machineId }}>
                    The machine&apos;s page{' '}
                  </Link>
                )}
                {job.machineId && ' shows whether it has been done since.'}
              </>
            }
          />
        ))}
        {leftBehind && job.machineId && (
          <Alert
            className="mb-4"
            type="warning"
            showIcon
            title="The setup is done, but one thing is left to do"
            description={
              <>
                <span className="wrap-anywhere">
                  <LinkedText text={leftBehind} />.{' '}
                </span>
                <Link to="/machines/$machineId" params={{ machineId: job.machineId }} search={{ tab: 'checks' }}>
                  The checks of this machine
                </Link>{' '}
                will show it soon, with <strong>Fix it</strong>.
              </>
            }
          />
        )}
        {job.temporaryKey && (
          <Alert
            className="mb-4"
            type={job.temporaryKey.isGone ? 'success' : 'warning'}
            showIcon
            title={job.temporaryKey.isGone ? 'The temporary key is deleted' : 'Check the temporary key'}
            description={<LinkedText text={`${job.temporaryKey.text}.`} />}
          />
        )}
        <Card size="small">
          <StepList steps={job.steps} lines={lines} />
        </Card>
      </PageContainer>
    </MachineOfTexts>
  );
}

/** Asks for the new lines every second while the job runs, and once more when it has ended. */
function useJobLog(jobId: string, isActive: boolean): JobLogLine[] {
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(jobLogQuery(jobId, queryClient, isActive));
  const wasActive = useRef(isActive);
  useEffect(() => {
    if (wasActive.current && !isActive) void queryClient.invalidateQueries({ queryKey: ['jobs', jobId, 'log'] });
    wasActive.current = isActive;
  }, [isActive, jobId, queryClient]);
  return data.lines;
}

function StepList({ steps, lines }: { steps: JobStepView[]; lines: JobLogLine[] }) {
  // Null until the owner opens or closes a step. Until then the page shows the one that matters now.
  const [openSteps, setOpenSteps] = useState<string[] | null>(null);
  const shownSteps = steps.filter(({ state }) => statesToShow.includes(state)).map(({ key }) => key);
  return (
    <Collapse
      ghost
      activeKey={openSteps ?? shownSteps}
      onChange={(keys) => setOpenSteps([keys].flat())}
      items={steps.map((step) => {
        const ofStep = lines.filter(({ stepKey }) => stepKey === step.key);
        return {
          key: step.key,
          label: <StepLabel step={step} />,
          children: <StepOutput lines={ofStep} />,
        };
      })}
    />
  );
}

/** The whole label opens and closes the step, and a link in it must not do that too. */
const stopAtLink = (event: SyntheticEvent) => {
  if (event.target instanceof Element && event.target.closest('a')) event.stopPropagation();
};

function StepLabel({ step: { title, state, note, finishedAt } }: { step: JobStepView }) {
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4">
        <span>{title}</span>
        <JobStateText state={state} />
        {finishedAt && <span className="text-text-secondary">{finishedAt}</span>}
      </div>
      {note && (
        <div className="break-words text-text-secondary">
          <span onClick={stopAtLink} onKeyDown={stopAtLink}>
            <LinkedText text={note} />
          </span>
        </div>
      )}
    </div>
  );
}

function StepOutput({ lines }: { lines: JobLogLine[] }) {
  const box = useRef<HTMLPreElement>(null);
  const isAtEnd = useRef(true);
  useEffect(() => {
    if (lines.length > 0 && box.current && isAtEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  if (lines.length === 0) return <span className="text-text-secondary">No output yet</span>;
  return (
    <pre
      ref={box}
      // Follows new lines until the owner scrolls up to read.
      onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => {
        isAtEnd.current = scrollHeight - scrollTop - clientHeight < 40;
      }}
      className="m-0 max-h-96 overflow-auto text-xs break-words whitespace-pre-wrap"
    >
      <LinkedText text={lines.map(({ text }) => text).join('\n')} />
    </pre>
  );
}

function describeCancel({ type, updateRun }: Job): string {
  if (updateRun) return 'No other machine is started. An installation that is already running continues to the end.';
  return isTrueNasJob(type)
    ? 'The current step is stopped. The temporary key then stays on TrueNAS, and this page explains how to delete it.'
    : 'The current step is stopped. You can run the job again later.';
}

function JobActions({ job }: { job: Job }) {
  const change = useChange();
  const navigate = useNavigate();
  const [isAsking, setIsAsking] = useState(false);
  const { modal } = App.useApp();
  const runAgain = async (values: LoginValues | null) => {
    const isRisky = !values && isSetupJob(job.type) && job.refusedLogins >= refusedLoginsBeforeWarning;
    if (isRisky && !(await modal.confirm(refusalQuestion(job.refusedLogins)))) return;
    const tryAnyway = values?.tryAnyway ?? isRisky;
    const data = { jobId: job.id, login: values && readLogin(values), tryAnyway };
    const result = await change(() => runJobAgain({ data }), 'The job is in the queue');
    if (!result) return;
    setIsAsking(false);
    await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  if (job.canCancel) {
    return (
      <Popconfirm
        title="Cancel this job?"
        description={describeCancel(job)}
        okText="Cancel the job"
        cancelText="Keep it running"
        onConfirm={() => void change(() => cancelJob({ data: { jobId: job.id } }), 'Cancelled')}
      >
        <Button danger>Cancel the job</Button>
      </Popconfirm>
    );
  }
  if (job.isActive) return <Button disabled>Stopping</Button>;
  if (!job.canRunAgain) {
    if (!job.machineId || job.state === 'succeeded') return null;
    return (
      <Link to="/machines/$machineId" params={{ machineId: job.machineId }} search={{ tab: 'truenas' }}>
        Start again
      </Link>
    );
  }
  return (
    <>
      <Button type="primary" onClick={() => (job.needsLogin ? setIsAsking(true) : void runAgain(null))}>
        {job.updateRun ? 'Continue with the rest' : 'Run again'}
      </Button>
      {isAsking && job.machineId && (
        <LoginQuestion job={job} machineId={job.machineId} onAnswer={runAgain} onClose={() => setIsAsking(false)} />
      )}
    </>
  );
}

interface LoginQuestionProperties {
  job: Job;
  machineId: string;
  onAnswer: (values: LoginValues) => Promise<void>;
  onClose: () => void;
}

function LoginQuestion({ job, machineId, onAnswer, onClose }: LoginQuestionProperties) {
  const [form] = Form.useForm<LoginValues>();
  const { data: access } = useQuery(machineAccessQuery(machineId));
  return (
    <Modal title="Log in again" open okText="Run again" onOk={form.submit} onCancel={onClose}>
      <Form
        form={form}
        name="login-again"
        layout="vertical"
        initialValues={firstLoginValues}
        onFinish={(values) => void onAnswer(values)}
      >
        <LoginFields publicKeys={access?.publicKeys ?? null} refusedLogins={job.refusedLogins} />
      </Form>
    </Modal>
  );
}
