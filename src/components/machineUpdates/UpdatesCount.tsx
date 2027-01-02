import { Link } from '@tanstack/react-router';
import type { MachineSummary } from '../../server/machines/listMachines';
import { countSecurityUpdates, isServer } from '../../shared';

/** On how many machines security updates wait, for the dashboard. The same machines as on the page Updates. */
export function UpdatesCount({ machines }: { machines: MachineSummary[] }) {
  const counts = machines
    .filter(({ kind, lifecycle }) => isServer(kind) && lifecycle === 'active')
    .map(({ updatesWaiting }) => countSecurityUpdates(updatesWaiting));
  if (counts.length === 0) return null;
  const waiting = counts.filter((security) => security !== null && security > 0).length;
  const unknown = counts.filter((security) => security === null).length;
  return (
    <p className="mt-0 mb-4">
      <Link to="/updates" search={waiting > 0 ? { show: 'security' } : {}}>
        Security updates
      </Link>
      {`: ${[
        ...(waiting > 0 || unknown === 0 ? [`waiting on ${waiting} of ${counts.length} machines`] : []),
        ...(unknown > 0 ? [`unknown for ${unknown}`] : []),
      ].join(', ')}`}
    </p>
  );
}
