import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Alert, Button } from 'antd';
import { useState } from 'react';
import { dokployOfMachineQuery, prepareForDokploy } from '../../functions/dokploy';
import { CopyableAddress } from '../common/CopyableAddress';
import { useChange } from '../common/useChange';

/** Whether the machine is a server of Dokploy, and the button that makes it one. Nothing for a machine that never is. */
export function MachineInDokploy({ machineId }: { machineId: string }) {
  const { data } = useQuery(dokployOfMachineQuery(machineId));
  const change = useChange();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  if (!data) return null;
  const { registeredAt, newAddress, problem } = data;
  const start = async () => {
    setIsStarting(true);
    const result = await change(() => prepareForDokploy({ data: { machineId } }), 'The job is in the queue');
    setIsStarting(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return (
    <section aria-label="Dokploy" className="mt-6">
      <h3 className="mt-0 mb-2 text-base font-semibold">Dokploy</h3>
      {registeredAt ? (
        <p className="mt-0 mb-2">
          This machine is a server of Dokploy, at <CopyableAddress address={registeredAt} />.
        </p>
      ) : (
        <p className="mt-0 mb-2">This machine is not prepared for Dokploy, so no app can run on it there.</p>
      )}
      {newAddress && (
        <Alert
          className="mb-3"
          type="warning"
          showIcon
          title="Dokploy still has an earlier address of this machine, and cannot reach it"
          description={
            <>
              Its Tailscale address is <CopyableAddress address={newAddress} /> now. The button below gives it to
              Dokploy.
            </>
          }
        />
      )}
      {problem ? (
        <p className="m-0 text-text-secondary">
          {problem}. {problem.includes('Integrations') && <Link to="/settings/integrations">Open Integrations</Link>}
        </p>
      ) : (
        <>
          <Button
            type={registeredAt && !newAddress ? 'default' : 'primary'}
            loading={isStarting}
            onClick={() => void start()}
          >
            {registeredAt ? 'Prepare it again' : 'Prepare for Dokploy'}
          </Button>
          <p className="mt-2 mb-0 text-text-secondary">
            Dokploy gets an SSH key for your user, who can use sudo, so it can do everything on this machine. It starts
            Docker Swarm, and Traefik on the ports 80 and 443. The firewall stays as it is.
          </p>
        </>
      )}
    </section>
  );
}
