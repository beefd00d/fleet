import { Link } from '@tanstack/react-router';
import { Badge, type BadgeProps } from 'antd';
import type { UpdateRun, UpdateRunState } from '../../shared';
import { LinkedText, MachineOfTexts } from '../common/LinkedText';

const states: Record<UpdateRunState, { label: string; badge: BadgeProps['status'] }> = {
  waiting: { label: 'Waiting', badge: 'default' },
  installing: { label: 'Installing', badge: 'processing' },
  checking: { label: 'Installed, checking', badge: 'processing' },
  done: { label: 'Done', badge: 'success' },
  failed: { label: 'Failed', badge: 'error' },
  not_started: { label: 'Not started', badge: 'default' },
  cut_off: { label: 'Not finished, check the machine', badge: 'warning' },
};

/** How far each machine is, in the order in which they come. */
export function UpdateRunMachines({ run }: { run: UpdateRun }) {
  return (
    <ol className="m-0 flex flex-col gap-1 pl-5" aria-label="Machines in this job">
      {run.machines.map(({ id, name, state, note, jobId }) => (
        <li key={id}>
          <div className="flex flex-wrap gap-x-3">
            <Link to="/machines/$machineId" params={{ machineId: id }} search={{ tab: 'updates' }}>
              {name}
            </Link>
            <Badge status={states[state].badge} text={states[state].label} />
            {jobId && (
              <Link to="/jobs/$jobId" params={{ jobId }}>
                Installation job
              </Link>
            )}
          </div>
          {note && (
            <div className="break-words text-text-secondary">
              <MachineOfTexts value={id}>
                <LinkedText text={note} />
              </MachineOfTexts>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}
