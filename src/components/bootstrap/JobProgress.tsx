import { Alert, Button, Space, Spin } from 'antd';
import { cancelJob } from '../../functions/jobs';
import type { FailureReason, JobPage, MachineAccess } from '../../shared';
import type { AddressRow } from '../../server/machines/readMachine';
import { Command } from '../common/Command';
import { useChange } from '../common/useChange';
import { TailscaleRule } from '../integrations/TailscaleRule';
import { banCommands, turnOnTailscaleSshCommand } from './setupCommands';

interface JobWaitProps {
  /** Undefined until the first answer. */
  job: JobPage | undefined;
  hasNoAnswer: boolean;
  text: string;
}

/** What a page shows while a job that it waits for has not ended. */
export function JobWait({ job, hasNoAnswer, text }: JobWaitProps) {
  const change = useChange();
  return (
    <>
      {hasNoAnswer && (
        <Alert className="mb-4" type="warning" showIcon title="Fleet does not answer. This page keeps asking" />
      )}
      <div className="mb-4 flex items-center gap-3" role="status">
        <Spin />
        <span>
          {text}
          {job?.state === 'queued' && ' Waiting for its turn.'}
        </span>
      </div>
      <Button
        disabled={!job?.canCancel}
        onClick={() => job && void change(() => cancelJob({ data: { jobId: job.id } }), 'Stopped')}
      >
        Stop
      </Button>
    </>
  );
}

/** What the sentence of the job does not say. */
const advice: Partial<Record<FailureReason, string[]>> = {
  no_answer: [
    'Has the provider finished installing the machine?',
    'Are the address and the SSH port right?',
    'Does a firewall at the provider allow this port?',
  ],
  connection_refused: ['Has the provider finished installing the machine?', 'Is the SSH port right?'],
  password_refused: ['Some providers use another user than root, such as ubuntu or debian.'],
  password_not_accepted: ['Many systems let root log in only with a key.'],
  key_refused: ['Is it the kind of key that you chose, Ed25519 or RSA?', 'Was it added for this user?'],
};
/** The machine may drop everything from Fleet after refused logins, which looks like these. */
const reasonsThatCanBeABan: readonly (FailureReason | null)[] = ['no_answer', 'connection_refused'];
/** The same input would fail again. */
const reasonsToChangeTheInput: readonly (FailureReason | null)[] = [
  'password_refused',
  'password_not_accepted',
  'password_expired',
  'sudo_missing',
  'sudo_password_needed',
  'sudo_password_refused',
];

/** The console is only for a machine that Fleet cannot log in to, and that has not joined the tailnet from there already. */
const reasonsWithoutConsole: readonly (FailureReason | null)[] = [
  'sudo_missing',
  'sudo_password_needed',
  'sudo_password_refused',
  'machine_not_supported',
  'tailscale_ssh_refused',
  'tailscale_ssh_off',
  'tailscale_ssh_blocked',
];

function sentenceOf(job: JobPage | null): string {
  if (!job) return 'Fleet cannot find this job any more';
  if (job.state === 'cancelled') return 'You stopped this';
  if (job.state === 'interrupted') return 'Fleet stopped while it was working on this';
  return job.steps.find(({ note }) => note)?.note ?? 'This failed. The page of the job has its output';
}

export interface FailureActions {
  isBusy: boolean;
  /** Back to the form of the connection. */
  onBack: () => void;
  onRetry: () => void;
  onNoSsh: () => void;
}

interface JobFailureProps extends FailureActions {
  /** Null when the job is gone. */
  job: JobPage | null;
  address: AddressRow;
  fleetAddresses: MachineAccess['fleetAddresses'];
  onReadFingerprint?: () => void;
}

/** Why a job of these screens did not succeed, and what the owner can do. */
export function JobFailure({ job, address, fleetAddresses, isBusy, ...actions }: JobFailureProps) {
  const { onBack, onRetry, onNoSsh, onReadFingerprint } = actions;
  const reason = job?.failureReason ?? null;
  const questions = reason && advice[reason];
  const mustChangeInput = reasonsToChangeTheInput.includes(reason);
  return (
    <>
      <Alert
        className="mb-4"
        type="error"
        showIcon
        title={<span className="wrap-anywhere">{sentenceOf(job)}</span>}
        description={
          questions && (
            <ul className="m-0 list-disc ps-5">
              {questions.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          )
        }
      />
      {job && reasonsThatCanBeABan.includes(reason) && job.refusedLogins > 0 && (
        <>
          <p className="mb-2">
            The machine refused {job.refusedLogins} {job.refusedLogins === 1 ? 'login' : 'logins'} shortly before. It may have banned Fleet&apos;s address. The
            first command shows that, and the second one ends it:
          </p>
          <Command
            where="On the machine itself, or in the provider's console"
            // Over the tailnet Fleet comes from another address, which it does not know here.
            text={banCommands(address.scope === 'public' ? fleetAddresses[address.family] : null)}
          />
        </>
      )}
      {reason === 'tailscale_ssh_refused' && (
        <div className="mb-6">
          <TailscaleRule />
        </div>
      )}
      {reason === 'tailscale_ssh_off' && (
        <Command where="On the machine itself, or in the provider's console" text={turnOnTailscaleSshCommand} />
      )}
      <Space wrap>
        <Button type={mustChangeInput ? 'primary' : 'default'} onClick={onBack}>
          Change the connection
        </Button>
        {reason === 'host_key_changed' && onReadFingerprint ? (
          <Button type="primary" disabled={isBusy} onClick={onReadFingerprint}>
            Read the fingerprint again
          </Button>
        ) : (
          <Button type={mustChangeInput ? 'default' : 'primary'} disabled={isBusy} onClick={onRetry}>
            Try again
          </Button>
        )}
        {!reasonsWithoutConsole.includes(reason) && <Button onClick={onNoSsh}>Connect without SSH</Button>}
      </Space>
    </>
  );
}
