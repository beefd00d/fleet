import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Space, Spin, Typography } from 'antd';
import { fetchMachineAccess, jobQuery, machineAccessQuery } from '../../functions/jobs';
import type { MachineAccess } from '../../shared';
import { Command } from '../common/Command';
import type { ConnectionAnswers } from './ConnectionForm';
import { JobFailure, JobWait, type FailureActions } from './JobProgress';
import { readFingerprintCommand } from './setupCommands';

interface FingerprintStepProps extends FailureActions {
  machineId: string;
  jobId: string;
  answers: ConnectionAnswers;
  fleetAddresses: MachineAccess['fleetAddresses'];
  onDone: (fingerprint: string) => void;
}

/** Follows the job that reads the fingerprint, and lets the owner compare it. No login is sent before that. */
export function FingerprintStep({ machineId, jobId, answers, onDone, ...failure }: FingerprintStepProps) {
  const { address, connection, login } = answers;
  const queryClient = useQueryClient();
  const { data: job, isError: hasNoAnswer } = useQuery(jobQuery(jobId));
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

  if (job === undefined || job?.isActive) {
    return (
      <JobWait
        job={job}
        hasNoAnswer={hasNoAnswer}
        text={`Looking for ${address.address} on port ${connection.port}. A new machine may still be starting, so this can take up to ${login.method === 'tailscale_ssh' ? 2 : 10} minutes.`}
      />
    );
  }
  if (!hasSucceeded) return <JobFailure {...failure} job={job} address={address} />;
  if (access === undefined && !isError) return <Spin />;
  const way = access?.ways.find(
    ({ host, port, username }) =>
      host === address.address && port === connection.port && username === connection.username,
  );
  if (!way?.fingerprint) {
    return (
      <>
        <Alert className="mb-4" type="error" showIcon title="Fleet could not show the fingerprint" />
        <Button type="primary" disabled={failure.isBusy} onClick={failure.onRetry}>
          Try again
        </Button>
      </>
    );
  }
  return (
    <Comparison
      host={address.address}
      fingerprint={way.fingerprint}
      previousFingerprint={way.previousFingerprint}
      isBusy={failure.isBusy}
      onBack={failure.onBack}
      onDone={onDone}
    />
  );
}

interface ComparisonProps extends Pick<FingerprintStepProps, 'isBusy' | 'onBack' | 'onDone'> {
  host: string;
  fingerprint: string;
  /** Set until the owner has accepted the new one. */
  previousFingerprint: string | null;
}

function Comparison({ host, fingerprint, previousFingerprint, isBusy, onBack, onDone }: ComparisonProps) {
  const hasChanged = previousFingerprint !== null;
  return (
    <>
      {hasChanged && (
        <Alert
          className="mb-4"
          type="error"
          showIcon
          title="The fingerprint is not the one from before"
          description={
            <>
              That is normal after the machine was reinstalled. If it was not, another machine may be answering. Do not
              continue before you know why. It was <span className="font-mono break-all">{previousFingerprint}</span>
            </>
          }
        />
      )}
      <p className="mb-2">{host} answers with this fingerprint:</p>
      <Typography.Paragraph copyable className="font-mono break-all" data-testid="fingerprint">
        {fingerprint}
      </Typography.Paragraph>
      <p className="mb-2">
        It shows that Fleet talks to your machine and not to another one. Comparing it matters most with a password,
        because a password sent to the wrong machine is no longer secret. One line of this command must show the same:
      </p>
      <Command where="On the machine itself, or in the provider's console" text={readFingerprintCommand} />
      <p className="mb-4 text-text-secondary">
        Next, Fleet logs in once to test the login and look at the machine. That changes nothing on it.
      </p>
      <Space wrap>
        <Button disabled={isBusy} onClick={onBack}>
          Back
        </Button>
        <Button type="primary" danger={hasChanged} disabled={isBusy} onClick={() => onDone(fingerprint)}>
          {hasChanged ? 'I know why it changed' : 'Continue'}
        </Button>
      </Space>
    </>
  );
}
