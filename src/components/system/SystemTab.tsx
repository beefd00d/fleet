import type { ReactNode } from 'react';
import { SystemChanges } from './SystemChanges';
import { SystemSearch } from './SystemSearch';
import { SystemSections } from './SystemSections';

/** Everything that fleet-audit says about a machine, what changed in it, and a search in that of all machines. */
export function SystemTab({ machineId }: { machineId: string }) {
  return (
    <>
      <Area title="Search all machines">
        <SystemSearch />
      </Area>
      <Area title="What changed">
        <SystemChanges machineId={machineId} />
      </Area>
      <Area title="Details">
        <SystemSections machineId={machineId} />
      </Area>
    </>
  );
}

function Area({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-6 last:mb-0">
      <h3 className="mt-0 mb-2 text-base font-semibold">{title}</h3>
      {children}
    </section>
  );
}
