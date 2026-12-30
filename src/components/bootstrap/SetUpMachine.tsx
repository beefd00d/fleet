import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Steps } from 'antd';
import { useState } from 'react';
import { machineAccessQuery, machineJobsQuery, startHostKeyReading } from '../../functions/jobs';
import type { AddressRow, MachinePage } from '../../server/machines/readMachine';
import { defaultSshPort, type MachineAccess, type SetupPlan } from '../../shared';
import { useChange } from '../common/useChange';
import { AddressForm } from '../machines/AddressList';
import { ConnectionForm, type ConnectionAnswers } from './ConnectionForm';
import { FingerprintStep } from './FingerprintStep';
import { JoinTailnet } from './JoinTailnet';
import { ReviewStep } from './ReviewStep';
import { findWay } from './setupCommands';

const steps = [{ title: 'Connection' }, { title: 'Fingerprint' }, { title: 'Review' }];

/** Fleet is outside the networks of the other scopes. */
const reachableScopes: readonly AddressRow['scope'][] = ['public', 'tailnet'];

interface Reading {
  jobId: string;
  answers: ConnectionAnswers;
  knownFingerprint: string | null;
}

interface SetUpMachineProps {
  machine: MachinePage;
  access: MachineAccess;
  plan: SetupPlan;
}

/** From the first connection to the start of the setup. Changes nothing on the machine before the last button. */
export function SetUpMachine({ machine, access, plan }: SetUpMachineProps) {
  const isHome = machine.hosting === 'home';
  const [step, setStep] = useState(0);
  const [isWithoutSsh, setIsWithoutSsh] = useState(isHome);
  const [reading, setReading] = useState<Reading | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const { data: jobs } = useSuspenseQuery(machineJobsQuery(machine.id));
  const queryClient = useQueryClient();
  const change = useChange();
  const addresses = machine.addresses.filter(
    ({ scope, status }) => status === 'active' && reachableScopes.includes(scope),
  );
  const tailnetAddress = addresses.find(({ scope }) => scope === 'tailnet');
  const otherJob = jobs.find(({ id, state }) => id !== reading?.jobId && (state === 'queued' || state === 'running'));

  const read = async (answers: ConnectionAnswers) => {
    setIsBusy(true);
    let knownFingerprint: string | null = null;
    const result = await change(async () => {
      // Asked now, because an earlier reading on this page may have saved one.
      const before = await queryClient.query({ ...machineAccessQuery(machine.id), staleTime: 0 });
      knownFingerprint = findWay(before, { host: answers.host, port: answers.connection.port })?.fingerprint ?? null;
      return startHostKeyReading({ data: { machineId: machine.id, connection: answers.connection } });
    }, 'Fleet is looking for the machine');
    setIsBusy(false);
    if (!result) return;
    setReading({ jobId: result.jobId, answers, knownFingerprint });
    setFingerprint(null);
    setStep(1);
  };

  const connectWithoutSsh = () => {
    setIsWithoutSsh(true);
    setStep(0);
  };

  if (access.problem) return <Alert type="warning" showIcon title={access.problem} />;
  return (
    <Card>
      <Steps current={step} items={steps} size="small" titlePlacement="vertical" responsive={false} className="mb-6" />
      {otherJob && (
        <Alert
          className="mb-6"
          type="info"
          showIcon
          title={
            <>
              A job of this machine has not finished:{' '}
              <Link to="/jobs/$jobId" params={{ jobId: otherJob.id }}>
                {otherJob.title}
              </Link>
            </>
          }
        />
      )}
      {/* Kept while hidden, so that going back shows what was filled in. */}
      <div hidden={step !== 0 || isWithoutSsh}>
        {addresses.length > 0 ? (
          <ConnectionForm
            addresses={addresses}
            access={access}
            isBusy={isBusy}
            onDone={read}
            onNoSsh={connectWithoutSsh}
          />
        ) : (
          <>
            <p>Fleet knows no address over which it can reach this machine.</p>
            <AddressForm machineId={machine.id} trigger={<Button type="primary">Add an address</Button>} />
          </>
        )}
      </div>
      {step === 0 && isWithoutSsh && (
        <JoinTailnet
          machine={machine}
          address={tailnetAddress}
          isBusy={isBusy}
          onDone={(address) =>
            read({
              host: address.address,
              connection: { addressId: address.id, port: defaultSshPort, username: 'root' },
              login: { method: 'fleet_key', sudoPassword: null },
            })
          }
          onBack={isHome ? null : () => setIsWithoutSsh(false)}
        />
      )}
      {reading && step === 1 && (
        <FingerprintStep
          key={reading.jobId}
          machineId={machine.id}
          jobId={reading.jobId}
          host={reading.answers.host}
          port={reading.answers.connection.port}
          knownFingerprint={reading.knownFingerprint}
          isBusy={isBusy}
          onBack={() => setStep(0)}
          onRetry={() => void read(reading.answers)}
          onNoSsh={connectWithoutSsh}
          onDone={(seen) => {
            setFingerprint(seen);
            setStep(2);
          }}
        />
      )}
      {reading && fingerprint && step === 2 && (
        <ReviewStep
          machine={machine}
          plan={plan}
          answers={reading.answers}
          loginText={loginText(reading.answers, isWithoutSsh)}
          fingerprint={fingerprint}
          onBack={() => setStep(1)}
        />
      )}
    </Card>
  );
}

function loginText({ login }: ConnectionAnswers, isWithoutSsh: boolean): string {
  if (isWithoutSsh) return 'over Tailscale';
  return login.method === 'password' ? 'with the password you entered' : "with Fleet's key";
}
