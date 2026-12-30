import { Link } from '@tanstack/react-router';
import { Card, Descriptions, Tag } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { diskText, machineTitle, memoryText, providerText, specText, unknownText } from './machineText';
import { StatusText } from './StatusText';

/** The machines on a phone, where the table is too wide. */
export function MachineCards({ machines }: { machines: readonly MachineSummary[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Machines">
      {machines.map((machine) => (
        <li key={machine.id}>
          <Card
            size="small"
            title={
              <Link to="/machines/$machineId" params={{ machineId: machine.id }}>
                {machineTitle(machine)}
              </Link>
            }
            extra={machine.identifier}
          >
            <StatusText status={machine.status} />
            <p className="mt-0 mb-2 text-text-secondary">{machine.reasons.join('. ')}</p>
            {machine.purpose && <p className="mt-0 mb-2">{machine.purpose}</p>}
            <div className="mb-2 flex flex-wrap gap-1">
              {machine.isCentral && <Tag>Central</Tag>}
              {machine.roles.map(({ name, color }) => (
                <Tag key={name} color={color}>
                  {name}
                </Tag>
              ))}
            </div>
            <Descriptions
              size="small"
              layout="vertical"
              colon={false}
              column={2}
              items={[
                { key: 'provider', label: 'Provider', children: providerText(machine) },
                { key: 'location', label: 'Location', children: machine.city ?? unknownText },
                { key: 'ram', label: 'RAM', children: specText(machine, memoryText) },
                { key: 'disk', label: 'Disk', children: specText(machine, diskText) },
              ]}
            />
          </Card>
        </li>
      ))}
    </ul>
  );
}
