import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Space, Steps } from 'antd';
import { useEffect, useRef, useState } from 'react';
import {
  isUnfinished,
  jobQuery,
  machineJobsQuery,
  startHostKeyReading,
  startLoginTest,
} from '../../functions/jobs';
import type { MachinePage } from '../../server/machines/readMachine';
import type { MachineAccess, SetupPlan } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import { setupScreens, type SetupScreen } from '../guides/guideLinks';
import { AddressForm } from '../machines/AddressList';
import { canConnectTo, ConnectionForm, type ConnectionAnswers } from './ConnectionForm';
import { FingerprintStep } from './FingerprintStep';
import { JobFailure, JobWait } from './JobProgress';
import { JoinTailnet } from './JoinTailnet';
import { ReviewStep } from './ReviewStep';
import { useLoginStart } from './useLoginStart';

const titles: Readonly<Record<SetupScreen, string>> = {
  connection: 'Connection',
  fingerprint: 'Fingerprint',
  login: 'Login',
  review: 'Review',
};
const steps = setupScreens.map((screen) => ({ title: titles[screen] }));

/** How far the owner has come. Each one has what the ones before it found out. */
type Progress =
  | { at: 'connection' }
  | { at: 'fingerprint'; answers: ConnectionAnswers; jobId: string }
  | { at: 'login'; answers: ConnectionAnswers; jobId: string; fingerprint: string };

interface SetUpMachineProps {
  machine: MachinePage;
  access: MachineAccess;
  plan: SetupPlan;
  /** Says which screen is shown now. */
  onScreen: (screen: SetupScreen) => void;
}

/** From the first connection to the start of the setup. Changes nothing on the machine before the last button. */
export function SetUpMachine({ machine, access, plan, onScreen }: SetUpMachineProps) {
  const isHome = machine.hosting === 'home';
  const [progress, setProgress] = useState<Progress>({ at: 'connection' });
  const { homeGateway } = access;
  // The first machine at home can only join by itself. The others are reached through it once it is the home gateway.
  const mustJoin = isHome && homeGateway === null;
  const [isWithoutSsh, setIsWithoutSsh] = useState(mustJoin);
  const [joined, setJoined] = useState<{ addressId: string; count: number } | null>(null);
  /** For the form that is open already. It keeps what was typed. */
  const [nextAddressId, setNextAddressId] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const { data: jobs } = useSuspenseQuery(machineJobsQuery(machine.id));
  const ownJobId = progress.at === 'connection' ? null : progress.jobId;
  const { data: ownJob, isError: hasNoAnswer } = useQuery({ ...jobQuery(ownJobId ?? ''), enabled: ownJobId !== null });
  const isWaiting = ownJob === undefined || (ownJob?.isActive ?? false);
  const isTested = progress.at === 'login' && !isWaiting && ownJob?.state === 'succeeded';
  const setupScreen = isTested ? 'review' : progress.at;
  const step = setupScreens.indexOf(setupScreen);
  const content = useRef<HTMLDivElement>(null);
  const screen = `${step} ${isWithoutSsh} ${ownJobId !== null && isWaiting}`;
  const shownScreen = useRef(screen);
  const change = useChange();
  useHeldPage(progress.at !== 'connection');
  const startLogin = useLoginStart();
  const addresses = machine.addresses.filter(
    (address) => address.status === 'active' && canConnectTo(address, homeGateway),
  );
  const tailnetAddresses = addresses.filter(({ scope }) => scope === 'tailnet');
  const newAddressId = addresses.find(({ id }) => id === access.newAddressId)?.id ?? null;
  const otherJob = jobs.find((job) => job.id !== ownJobId && isUnfinished(job));

  // The button that was pressed is gone, and a keyboard or a screen reader would start again at the top of the page.
  useEffect(() => {
    if (screen === shownScreen.current) return;
    shownScreen.current = screen;
    content.current?.focus();
  }, [screen]);

  useEffect(() => onScreen(setupScreen), [setupScreen, onScreen]);

  const readFingerprint = async (answers: ConnectionAnswers) => {
    setIsBusy(true);
    const data = { machineId: machine.id, connection: answers.connection };
    const result = await change(() => startHostKeyReading({ data }), 'Fleet is connecting to the machine');
    setIsBusy(false);
    if (result) setProgress({ at: 'fingerprint', answers, jobId: result.jobId });
  };

  const testLogin = async (answers: ConnectionAnswers, fingerprint: string) => {
    setIsBusy(true);
    const { connection, login } = answers;
    const data = { machineId: machine.id, connection, fingerprint, login };
    const result = await startLogin(startLoginTest, data, 'Fleet is testing the login');
    setIsBusy(false);
    if (result) setProgress({ at: 'login', answers, jobId: result.jobId, fingerprint });
  };

  const { publicKeys, fleetAddresses } = access;
  if (access.problem || !publicKeys) {
    return <Alert type="warning" showIcon title={<LinkedText text={access.problem ?? "Fleet's SSH keys are not ready yet"} />} />;
  }
  const goOnWith = (addressId: string) => {
    // Counted, so that the form also starts again with an address that was chosen before.
    setJoined({ addressId, count: (joined?.count ?? 0) + 1 });
    setIsWithoutSsh(false);
    setProgress({ at: 'connection' });
  };
  const failure = {
    machineId: machine.id,
    tailnetAddresses,
    fleetAddresses,
    onUseAddress: (addressId: string) => {
      setNextAddressId(addressId);
      setProgress({ at: 'connection' });
    },
    isBusy,
    onBack: () => setProgress({ at: 'connection' }),
    onNoSsh: () => {
      setIsWithoutSsh(true);
      setProgress({ at: 'connection' });
    },
  };
  return (
    <Card>
      <Steps current={step} items={steps} size="small" titlePlacement="vertical" responsive={false} className="mb-6" />
      {otherJob && !isBusy && (
        <Alert
          className="mb-6"
          type="info"
          showIcon
          title={
            <>
              Another job for this machine has not finished:{' '}
              <Link to="/jobs/$jobId" params={{ jobId: otherJob.id }}>
                {otherJob.title}
              </Link>
            </>
          }
        />
      )}
      <div ref={content} tabIndex={-1} role="group" aria-label={steps[step]?.title} className="outline-none">
        {/* Kept while hidden, so that going back shows what was filled in. */}
        <div hidden={progress.at !== 'connection' || isWithoutSsh}>
          {addresses.length > 0 ? (
            <ConnectionForm
              // The form reads where it starts only once.
              key={joined?.count}
              machineId={machine.id}
              canUseTailscale={access.canUseTailscaleSsh}
              addresses={addresses}
              chosenAddressId={joined?.addressId ?? newAddressId}
              nextAddressId={nextAddressId}
              onNextAddress={setNextAddressId}
              ways={access.ways}
              homeGateway={homeGateway}
              publicKeys={publicKeys}
              isBusy={isBusy}
              onDone={readFingerprint}
              onNoSsh={failure.onNoSsh}
            />
          ) : (
            <>
              <p className="mb-4">
                Fleet does not know an address at which it can reach this machine.
                {homeGateway &&
                  ` Enter its address on your home network, such as 192.168.1.20. Fleet connects to it through your home gateway ${homeGateway.name}.`}
              </p>
              <Space wrap>
                <AddressForm machineId={machine.id} trigger={<Button type="primary">Add an address</Button>} />
                <Button onClick={failure.onNoSsh}>Connect without SSH</Button>
              </Space>
            </>
          )}
        </div>
        {progress.at === 'connection' && isWithoutSsh && (
          <JoinTailnet
            machine={machine}
            canUseTailscale={access.canUseTailscaleSsh}
            addresses={tailnetAddresses}
            onDone={goOnWith}
            onBack={mustJoin ? null : () => setIsWithoutSsh(false)}
          />
        )}
        {progress.at === 'fingerprint' && (
          <FingerprintStep
            key={progress.jobId}
            {...failure}
            jobId={progress.jobId}
            answers={progress.answers}
            onRetry={() => void readFingerprint(progress.answers)}
            onDone={(fingerprint) => void testLogin(progress.answers, fingerprint)}
          />
        )}
        {progress.at === 'login' && isWaiting && (
          <JobWait
            job={ownJob ?? undefined}
            hasNoAnswer={hasNoAnswer}
            onBack={failure.onBack}
            text={`Logging in to ${progress.answers.address.address} as ${progress.answers.connection.username} and checking the machine.`}
          />
        )}
        {progress.at === 'login' && !isTested && !isWaiting && (
          <JobFailure
            {...failure}
            job={ownJob ?? null}
            address={progress.answers.address}
            onRetry={() => void testLogin(progress.answers, progress.fingerprint)}
            onReadFingerprint={() => void readFingerprint(progress.answers)}
          />
        )}
        {progress.at === 'login' && isTested && (
          <ReviewStep
            machine={machine}
            plan={plan}
            answers={progress.answers}
            fingerprint={progress.fingerprint}
            onBack={failure.onBack}
          />
        )}
      </div>
    </Card>
  );
}
