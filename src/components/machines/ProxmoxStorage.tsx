import type { MachinePage } from '../../server/machines/readMachine';
import { unknownText } from './machineText';

export function ProxmoxStorage({ proxmox }: { proxmox: NonNullable<MachinePage['proxmox']> }) {
  return (
    <section aria-label="Storage">
      <h3 className="mt-0 mb-2 text-base font-semibold">Storage</h3>
      <ul className="m-0 mb-4 flex list-none flex-col gap-2 p-0">
        {proxmox.storage.map(({ name, type, isActive, sizeGb, usedGb }) => (
          <li key={name} className="break-words">
            <strong>{name}</strong> {type}{' '}
            <span className="text-text-secondary">
              {isActive ? `${usedGb ?? unknownText} of ${sizeGb ?? unknownText} GB used` : 'Not available'}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
