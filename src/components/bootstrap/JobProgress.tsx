import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Space, Spin } from 'antd';
import { useState, type ReactNode } from 'react';
import { cancelJob, findOnTailnet, tailnetSuggestionQuery } from '../../functions/jobs';
import type { FailureReason, JobPage, MachineAccess } from '../../shared';
import type { AddressRow } from '../../server/machines/readMachine';
import { Command } from '../common/Command';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { TailscaleRule } from '../integrations/TailscaleRule';
import { endBanCommand, turnOnTailscaleSshCommand } from './setupCommands';

interface JobWaitProps {
  /** Undefined until the first answer. */
  job: JobPage | undefined;
  hasNoAnswer: boolean;
  text: string;
  /** Back to the form of the connection. The job is stopped first. */
  onBack: () => void;
}

/** What a page shows while a job that it waits for has not ended. */
export function JobWait({ job, hasNoAnswer, text, onBack }: JobWaitProps) {
  const change = useChange();
  const [isStopping, setIsStopping] = useState(false);
  const isStopped = job?.state === 'cancelled';
  const stop = async () => {
    if (!job) return null;
    setIsStopping(true);
    const stopped = await change(() => cancelJob({ data: { jobId: job.id } }), 'Stopped');
    setIsStopping(false);
    return stopped;
  };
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
      <Space wrap>
        <Button disabled={isStopping || !job?.canCancel} onClick={() => void stop()}>
          Stop
        </Button>
        <Button
          // A stopped job is still shown while the worker ends its step.
          disabled={isStopping || !(isStopped || job?.canCancel)}
          onClick={() => {
            if (isStopped) onBack();
            else void stop().then((stopped) => {
              if (stopped) onBack();
            });
          }}
        >
          Change the connection
        </Button>
      </Space>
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
/** For an address in the home network, where no provider is involved. */
const homeAdvice: Partial<Record<FailureReason, string[]>> = {
  no_answer: ['Is the machine on?', 'Are the address and the SSH port right? The router can have given it another address.'],
  connection_refused: ['Is an SSH server installed on the machine?', 'Is the SSH port right?'],
};
/** Also when the machine drops everything from Fleet after refused logins. */
const reasonsOfSilence: readonly (FailureReason | null)[] = ['no_answer', 'connection_refused'];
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
  'gateway_unavailable',
];

function describeEnd(job: JobPage | null): ReactNode {
  if (!job) return 'Fleet cannot find this job any more';
  if (job.state === 'cancelled') return 'You stopped this';
  if (job.state === 'interrupted') return 'Fleet stopped while it was working on this';
  const note = job.steps.find((step) => step.note)?.note;
  if (note) return <LinkedText text={note} />;
  return (
    <>
      This failed. <Link to="/jobs/$jobId" params={{ jobId: job.id }}>The page of the job</Link> has its output
    </>
  );
}

export interface FailureActions {
  isBusy: boolean;
  /** Back to the form of the connection. */
  onBack: () => void;
  onRetry: () => void;
  onNoSsh: () => void;
}

/** What a failure needs to know of the machine, for what it offers. */
export interface FailureContext extends FailureActions {
  machineId: string;
  fleetAddresses: MachineAccess['fleetAddresses'];
  /** The ones that Fleet knows and can reach. */
  tailnetAddresses: AddressRow[];
  /** Back to the form, with this address chosen. */
  onUseAddress: (addressId: string) => void;
}

interface JobFailureProps extends FailureContext {
  /** Null when the job is gone. */
  job: JobPage | null;
  address: AddressRow;
  onReadFingerprint?: () => void;
}

interface TailnetOfferProps {
  machineId: string;
  known: AddressRow[];
  onUse: (addressId: string) => void;
}

/** Another way to a machine whose public address does not answer, when Fleet knows one or the tailnet has it. */
function TailnetOffer({ machineId, known, onUse }: TailnetOfferProps) {
  const change = useChange();
  const [isSaving, setIsSaving] = useState(false);
  const { data: suggested, isPending } = useQuery(tailnetSuggestionQuery(machineId));
  // What the tailnet says now comes first: a known address can be from before a new installation, or a typing mistake.
  const address = suggested ?? known[0]?.address;
  if (isPending || !address) return null;
  const use = async () => {
    const row = known.find((candidate) => candidate.address === address);
    if (row) return onUse(row.id);
    setIsSaving(true);
    const found = await change(() => findOnTailnet({ data: { machineId } }), 'The machine is on your tailnet');
    setIsSaving(false);
    if (found) onUse(found.addressId);
  };
  return (
    <Alert
      className="mb-4"
      type="info"
      showIcon
      title={`This is the public address. The machine also has the Tailscale address ${address}, which may work.`}
      action={
        <Button type="primary" disabled={isSaving} onClick={() => void use()}>
          Use {address}
        </Button>
      }
    />
  );
}

/** Why a job of these screens did not succeed, and what the owner can do. */
export function JobFailure({ job, address, isBusy, ...context }: JobFailureProps) {
  const { machineId, fleetAddresses, tailnetAddresses, onUseAddress } = context;
  const { onBack, onRetry, onNoSsh, onReadFingerprint } = context;
  const reason = job?.failureReason ?? null;
  const questions = reason && ((address.scope === 'lan' ? homeAdvice[reason] : undefined) ?? advice[reason]);
  const mustChangeInput = reasonsToChangeTheInput.includes(reason);
  // An owner who saw that nothing answers does not wait until Fleet gives up.
  const hasNotAnswered = reasonsOfSilence.includes(reason) || job?.state === 'cancelled';
  return (
    <>
      <Alert
        className="mb-4"
        type="error"
        showIcon
        title={<span className="wrap-anywhere">{describeEnd(job)}</span>}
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
      {address.scope === 'public' && hasNotAnswered && (
        <TailnetOffer machineId={machineId} known={tailnetAddresses} onUse={onUseAddress} />
      )}
      {job && reasonsOfSilence.includes(reason) && job.refusedLogins > 0 && (
        <>
          <p className="mb-2">
            The machine refused {job.refusedLogins} {job.refusedLogins === 1 ? 'login' : 'logins'} shortly before. It may have banned Fleet&apos;s address. This
            shows the ban and ends it:
          </p>
          <Command
            where="On the machine itself, or in the provider's console"
            // Over the tailnet Fleet comes from another address, which it does not know here.
            text={endBanCommand(address.scope === 'public' ? fleetAddresses[address.family] : null)}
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
