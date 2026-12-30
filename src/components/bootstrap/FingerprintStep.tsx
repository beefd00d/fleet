import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Space, Spin, Typography } from 'antd';
import { cancelJob, fetchMachineAccess, isUnfinished, jobQuery, machineAccessQuery } from '../../functions/jobs';
import type { JobPage } from '../../shared';
import { Command } from '../common/Command';
import { useChange } from '../common/useChange';
import { banCommands, findWay, readFingerprintCommand } from './setupCommands';

interface FingerprintStepProps {
  machineId: string;
  jobId: string;
  host: string;
  port: number;
  username: string;
  /** The last one that the owner accepted, or the first one that this page saw. */
  knownFingerprint: string | null;
  isBusy: boolean;
  onBack: () => void;
  onRetry: () => void;
  onNoSsh: () => void;
  onDone: (fingerprint: string) => void;
}

/** Follows the job that reads the fingerprint, and lets the owner compare it. No login is sent before that. */
export function FingerprintStep(props: FingerprintStepProps) {
  const { machineId, jobId, host, port, username } = props;
  const change = useChange();
  const queryClient = useQueryClient();
  const { data: job } = useQuery(jobQuery(jobId));
  const hasSucceeded = job?.state === 'succeeded';
  const accessKey = machineAccessQuery(machineId).queryKey;
  const { data: access, isError } = useQuery({
    // Of its own, so that an answer from before the job is never shown as the result.
    queryKey: [...accessKey, jobId],
    queryFn: async () => {
      const answer = await fetchMachineAccess({ data: { machineId } });
      // The form starts from this one when the owner comes back.
      queryClient.setQueryData(accessKey, answer);
      return answer;
    },
    enabled: hasSucceeded,
  });

  if (job === null) {
    return <Failure {...props} reason="Fleet cannot find this job any more" />;
  }
  if (!job || isUnfinished(job)) {
    return (
      <>
        <div className="mb-4 flex items-center gap-3" role="status">
          <Spin />
          <span>
            Looking for {host} on port {port}. A new machine may still be starting, so this can take up to 10 minutes.
          </span>
        </div>
        <Button
          disabled={!job?.canCancel}
          onClick={() => void change(() => cancelJob({ data: { jobId } }), 'Stopped')}
        >
          Stop
        </Button>
      </>
    );
  }
  if (!hasSucceeded) return <Failure {...props} reason={reasonOf(job)} job={job} />;
  if (access === undefined && !isError) return <Spin />;
  const way = findWay(access ?? null, { host, port, username });
  if (!way?.fingerprint) return <Failure {...props} reason="Fleet got no fingerprint from this machine" />;
  const hasChanged =
    way.status === 'host_key_changed' ||
    (props.knownFingerprint !== null && props.knownFingerprint !== way.fingerprint);
  return <Comparison {...props} fingerprint={way.fingerprint} hasChanged={hasChanged} />;
}

function reasonOf(job: JobPage): string {
  if (job.state === 'cancelled') return 'You stopped this';
  if (job.state === 'interrupted') return 'Fleet stopped while it was looking for the machine';
  return job.steps.find(({ note }) => note)?.note ?? 'Fleet could not reach the machine';
}

interface FailureProps extends FingerprintStepProps {
  reason: string;
  job?: JobPage;
}

function Failure({ reason, job, isBusy, onBack, onRetry, onNoSsh }: FailureProps) {
  const hasNoAnswer = job?.state === 'failed';
  return (
    <>
      <Alert
        className="mb-4"
        type="error"
        showIcon
        title={reason}
        description={
          hasNoAnswer && <ul className="m-0 list-disc ps-5">
            <li>Has the provider finished installing the machine?</li>
            <li>Are the address and the SSH port right?</li>
            <li>Does a firewall at the provider allow this port?</li>
          </ul>
        }
      />
      {hasNoAnswer && job.refusedLogins > 0 && (
        <>
          <p className="mb-2">
            The machine refused {job.refusedLogins} logins shortly before. It may have banned Fleet&apos;s address. The
            first command shows that, and the second one ends it:
          </p>
          <Command where="On the machine itself, or in the provider's console" text={banCommands} />
        </>
      )}
      <Space wrap>
        <Button onClick={onBack}>Change the connection</Button>
        <Button type="primary" loading={isBusy || job?.isActive} onClick={onRetry}>
          Try again
        </Button>
        <Button onClick={onNoSsh}>Connect without SSH</Button>
      </Space>
    </>
  );
}

interface ComparisonProps extends FingerprintStepProps {
  fingerprint: string;
  hasChanged: boolean;
}

function Comparison({ host, fingerprint, hasChanged, onBack, onDone }: ComparisonProps) {
  return (
    <>
      {hasChanged && (
        <Alert
          className="mb-4"
          type="error"
          showIcon
          title="The fingerprint is not the one from before"
          description="That is normal after the machine was reinstalled. If it was not, another machine may be answering. Do not continue before you know why."
        />
      )}
      <p className="mb-2">{host} answers with this fingerprint:</p>
      <Typography.Paragraph copyable className="font-mono break-all" data-testid="fingerprint">
        {fingerprint}
      </Typography.Paragraph>
      <p className="mb-2">
        It shows that Fleet talks to your machine and not to another one. Comparing it matters most with a password,
        because a password sent to the wrong machine is no longer secret. This command must show the same:
      </p>
      <Command where="On the machine itself, or in the provider's console" text={readFingerprintCommand} />
      <Space wrap>
        <Button onClick={onBack}>Back</Button>
        <Button type="primary" danger={hasChanged} onClick={() => onDone(fingerprint)}>
          {hasChanged ? 'I know why it changed' : 'Continue'}
        </Button>
      </Space>
    </>
  );
}
