import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Space, Spin, Typography } from 'antd';
import type { PreviousFingerprint } from '../../shared';
import { fetchMachineAccess, jobQuery, machineAccessQuery } from '../../functions/jobs';
import { Command } from '../common/Command';
import type { ConnectionAnswers } from './ConnectionForm';
import { JobFailure, JobWait, type FailureContext } from './JobProgress';
import { readFingerprintCommand } from './setupCommands';

interface FingerprintStepProps extends FailureContext {
  jobId: string;
  answers: ConnectionAnswers;
  onDone: (fingerprint: string) => void;
}

/** Follows the job that reads the fingerprint, and lets the owner compare it. No login is sent before that. */
export function FingerprintStep({ jobId, answers, onDone, ...failure }: FingerprintStepProps) {
  const { machineId } = failure;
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
        onBack={failure.onBack}
        text={`Connecting to ${address.address} on port ${connection.port}. A new machine may still be starting, so this can take up to ${login.method === 'tailscale_ssh' || address.scope === 'lan' ? 2 : 10} minutes.`}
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
      previous={way.previous}
      hasWorked={way.hasWorked}
      isBusy={failure.isBusy}
      onBack={failure.onBack}
      onDone={onDone}
    />
  );
}

interface ComparisonProps extends Pick<FingerprintStepProps, 'isBusy' | 'onBack' | 'onDone'> {
  host: string;
  fingerprint: string;
  /** Set until a login with the new one has worked. */
  previous: PreviousFingerprint | null;
  hasWorked: boolean;
}

function Comparison({ host, fingerprint, previous, hasWorked, isBusy, onBack, onDone }: ComparisonProps) {
  return (
    <>
      {previous && (
        <Alert
          className="mb-4"
          type="error"
          showIcon
          title={
            previous.elsewhere
              ? 'The fingerprint at this address is not the known one of this machine'
              : 'The fingerprint has changed'
          }
          description={
            <>
              {previous.elsewhere
                ? `Fleet knows this machine from ${previous.elsewhere === 'forgotten' ? 'an earlier login' : `${previous.elsewhere.host}, port ${previous.elsewhere.port}`}, and all its addresses should show the same fingerprint. A different one is normal if the machine was reinstalled. If it was not, this address may belong to another machine.`
                : 'This is normal if the machine was reinstalled. If it was not, another machine may be answering.'}{' '}
              Do not continue until you know why. {previous.elsewhere ? 'The known fingerprint is' : 'The previous fingerprint was'}{' '}
              <span className="font-mono break-all">{previous.fingerprint}</span>
            </>
          }
        />
      )}
      <p className="mb-2">{host} shows this fingerprint:</p>
      <Typography.Paragraph copyable className="font-mono break-all" data-testid="fingerprint">
        {fingerprint}
      </Typography.Paragraph>
      {!previous && (
        <p className="mb-2">
          {hasWorked
            ? 'Fleet has logged in to this machine with this fingerprint before.'
            : 'This is the first contact: no login has succeeded with this fingerprint yet, so Fleet cannot tell whether this is your machine.'}
        </p>
      )}
      <p className="mb-2">
        The fingerprint shows that Fleet is talking to your machine and not to another one. Comparing it matters most with a password, because a password sent to the wrong machine is no longer secret. One line of this command&apos;s output must show the same fingerprint:
      </p>
      <Command where="On the machine itself, or in the provider's console" text={readFingerprintCommand} />
      <p className="mb-4 text-text-secondary">
        Next, Fleet logs in once to test the login and inspect the machine. This changes nothing on it.
      </p>
      <Space wrap>
        <Button disabled={isBusy} onClick={onBack}>
          Back
        </Button>
        <Button type="primary" danger={previous !== null} disabled={isBusy} onClick={() => onDone(fingerprint)}>
          {previous ? 'I know why it changed' : 'Continue'}
        </Button>
      </Space>
    </>
  );
}
