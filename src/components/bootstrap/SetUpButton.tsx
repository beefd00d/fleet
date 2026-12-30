import { useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from 'antd';
import { machineAccessQuery } from '../../functions/jobs';
import type { MachinePage } from '../../server/machines/readMachine';

const lifecyclesToSetUp: readonly MachinePage['lifecycle'][] = ['draft', 'failed'];

/**
 * Opens the screens before a setup. A new machine has the button even when something is missing, and they say what. The
 * page itself says why Fleet never sets something up.
 */
export function SetUpButton({ machine }: { machine: Pick<MachinePage, 'id' | 'lifecycle' | 'setupExclusion'> }) {
  const navigate = useNavigate();
  const { data: access } = useSuspenseQuery(machineAccessQuery(machine.id));
  if (!access || machine.setupExclusion || (access.problem && !lifecyclesToSetUp.includes(machine.lifecycle))) return null;
  return (
    <Button
      type="primary"
      onClick={() => void navigate({ to: '/machines/$machineId/setup', params: { machineId: machine.id } })}
    >
      Set up
    </Button>
  );
}
