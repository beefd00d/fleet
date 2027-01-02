import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Alert, Button } from 'antd';
import { useState } from 'react';
import { dokployOfMachineQuery, prepareForDokploy } from '../../functions/dokploy';
import { CopyableAddress } from '../common/CopyableAddress';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';

function PrepareButton({ machineId, isAgain, isMain }: { machineId: string; isAgain: boolean; isMain: boolean }) {
  const change = useChange();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const start = async () => {
    setIsStarting(true);
    const result = await change(() => prepareForDokploy({ data: { machineId } }), 'The job is in the queue');
    setIsStarting(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <Button type={isMain ? 'primary' : 'default'} loading={isStarting} onClick={() => void start()}>
      {isAgain ? 'Prepare it again' : 'Prepare for Dokploy'}
    </Button>
  );
}

/** Why the button is not there. */
const Problem = ({ problem }: { problem: string }) => (
  <p className="m-0 text-text-secondary">
    <LinkedText text={problem} />.
  </p>
);

/** Above the tabs, for a machine whose setup ended without Dokploy. */
export function DokployWarning({ machineId }: { machineId: string }) {
  const { data } = useQuery(dokployOfMachineQuery(machineId));
  if (!data?.setupProblem) return null;
  return (
    <Alert
      className="mb-4"
      type="warning"
      showIcon
      title="The setup could not prepare this machine for Dokploy"
      description={
        <>
          <p className="mt-0 mb-2 break-words">
            <LinkedText text={data.setupProblem} />.
          </p>
          {data.problem ? (
            <Problem problem={data.problem} />
          ) : (
            <PrepareButton machineId={machineId} isAgain={data.registeredAt !== null} isMain={false} />
          )}
        </>
      }
    />
  );
}

/** Whether the machine is a server of Dokploy, and the button that makes it one. Nothing for a machine that never is. */
export function MachineInDokploy({ machineId }: { machineId: string }) {
  const { data } = useQuery(dokployOfMachineQuery(machineId));
  if (!data) return null;
  const { registeredAt, newAddress, problem } = data;
  return (
    <section aria-label="Dokploy" className="mt-6">
      <h3 className="mt-0 mb-2 text-base font-semibold">Dokploy</h3>
      {registeredAt ? (
        <p className="mt-0 mb-2">
          This machine is a Dokploy server, at <CopyableAddress address={registeredAt} />.
        </p>
      ) : (
        <p className="mt-0 mb-2">This machine is not prepared for Dokploy, so Dokploy cannot run apps on it.</p>
      )}
      {newAddress && (
        <Alert
          className="mb-3"
          type="warning"
          showIcon
          title="Dokploy still has an earlier address for this machine and cannot reach it"
          description={
            <>
              Its Tailscale address is <CopyableAddress address={newAddress} /> now. The button below sends it to
              Dokploy.
            </>
          }
        />
      )}
      {problem ? (
        <Problem problem={problem} />
      ) : (
        <>
          <PrepareButton
            machineId={machineId}
            isAgain={registeredAt !== null}
            isMain={registeredAt === null || newAddress !== null}
          />
          <p className="mt-2 mb-0 text-text-secondary">
            Dokploy gets SSH access as your user, which can use sudo, so Dokploy can do anything on this machine. It
            starts Docker Swarm, and Traefik on ports 80 and 443. The firewall does not change.
          </p>
        </>
      )}
    </section>
  );
}
