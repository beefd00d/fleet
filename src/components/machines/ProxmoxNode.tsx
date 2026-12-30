import { Link } from '@tanstack/react-router';
import { Tag } from 'antd';
import type { MachinePage } from '../../server/machines/readMachine';
import { diskText, machineTitle, memoryText, threadsText, unknownText } from './machineText';

const heading = 'mt-0 mb-2 text-base font-semibold';
const list = 'm-0 mb-4 flex list-none flex-col gap-2 p-0';

export function ProxmoxStorage({ proxmox }: { proxmox: NonNullable<MachinePage['proxmox']> }) {
  return (
    <section aria-label="Storage">
      <h3 className={heading}>Storage</h3>
      <ul className={list}>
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

/** The virtual machines and containers. The node says how they are set up, and Fleet asks nothing inside them. */
export function Guests({ machine: { children, proxmox } }: { machine: MachinePage }) {
  const guestOf = new Map(proxmox?.guests.map((guest) => [guest.machineId, guest]));
  return (
    <section aria-label="Machines inside">
      <h3 className={heading}>Machines inside</h3>
      <ul className={list}>
        {children.map((child) => {
          const guest = guestOf.get(child.id);
          const threads =
            child.threads === null ? null : `${threadsText(child)} ${child.threads === 1 ? 'thread' : 'threads'}`;
          const specs = [threads, `${memoryText(child)} RAM`, `${diskText(child)} disk`, ...child.addresses];
          return (
            <li key={child.id} className="break-words">
              <Link to="/machines/$machineId" params={{ machineId: child.id }}>
                {machineTitle(child)}
              </Link>{' '}
              {child.identifier} {guest && <Tag>{`${guest.kind === 'vm' ? 'VM' : 'LXC'} ${guest.id}`}</Tag>}
              {guest?.isTemplate && <Tag>Template</Tag>}
              {guest && !guest.isGone && (
                <Tag color={guest.state === 'running' ? 'green' : 'default'}>{guest.state}</Tag>
              )}
              {guest?.isGone && <Tag>No longer on the node</Tag>}
              <div className="text-text-secondary">{specs.filter(Boolean).join(' · ')}</div>
            </li>
          );
        })}
      </ul>
      {proxmox && <p className="text-text-secondary">As of {proxmox.readAt}</p>}
    </section>
  );
}
