import { Card, Descriptions, Empty, Tag } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { machineLifecycleLabels } from '../../shared';
import { diskText, machineTitle, memoryText, unknownText } from './machineText';

/** The dashboard on a phone, where the table is too wide. */
export function MachineCards({ machines }: { machines: MachineSummary[] }) {
  if (machines.length === 0) {
    return <Empty description="No machines yet" />;
  }
  return (
    <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Machines">
      {machines.map((machine) => (
        <li key={machine.id}>
          <Card size="small" title={machineTitle(machine)} extra={machine.identifier}>
            {machine.purpose && <p className="mt-0 mb-2 text-text-secondary">{machine.purpose}</p>}
            <div className="mb-2 flex flex-wrap gap-1">
              <Tag>{machineLifecycleLabels[machine.lifecycle]}</Tag>
              {machine.isCentral && <Tag>Central</Tag>}
              {machine.roleName && <Tag color={machine.roleColor ?? undefined}>{machine.roleName}</Tag>}
            </div>
            <Descriptions
              size="small"
              layout="vertical"
              colon={false}
              column={2}
              items={[
                { key: 'provider', label: 'Provider', children: machine.providerName ?? unknownText },
                { key: 'location', label: 'Location', children: machine.city ?? unknownText },
                { key: 'ram', label: 'RAM', children: memoryText(machine) },
                { key: 'disk', label: 'Disk', children: diskText(machine) },
              ]}
            />
          </Card>
        </li>
      ))}
    </ul>
  );
}
