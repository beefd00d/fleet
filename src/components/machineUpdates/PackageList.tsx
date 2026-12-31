import { Button, Tag } from 'antd';
import { useState } from 'react';
import type { MachineUpdates } from '../../shared';

const shownAtFirst = 20;

type Package = NonNullable<MachineUpdates['found']>['packages'][number];

/** A list and no table, so that it also fits on a phone. */
export function PackageList({ packages }: { packages: Package[] }) {
  const [isWhole, setIsWhole] = useState(false);
  if (packages.length === 0) return null;
  const shown = isWhole ? packages : packages.slice(0, shownAtFirst);
  return (
    <section aria-label="Packages" className="mb-4">
      <h3 className="mt-0 mb-2 text-base font-semibold">Packages</h3>
      <ul className="m-0 list-none p-0">
        {shown.map(({ name, installed, available, isSecurity, waitsSince }) => (
          <li key={`${name} ${isSecurity}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1">
            <strong className="break-all">{name}</strong>
            {isSecurity && <Tag color="warning">Security</Tag>}
            <span className="break-all">
              {installed ?? 'not installed'} → {available}
            </span>
            <span className="text-text-secondary">since {waitsSince}</span>
          </li>
        ))}
      </ul>
      {shown.length < packages.length && (
        <Button type="link" className="px-0" onClick={() => setIsWhole(true)}>
          Show all {packages.length}
        </Button>
      )}
    </section>
  );
}
