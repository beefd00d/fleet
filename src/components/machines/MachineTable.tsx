import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Tag } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { machineKindLabels, machineLifecycleLabels } from '../../shared';
import { diskText, machineTitle, memoryText, threadsText, unknownText } from './machineText';

const columns: ProColumns<MachineSummary>[] = [
  {
    title: 'Name',
    dataIndex: 'name',
    render: (_, machine) => (
      <>
        {machineTitle(machine)} {machine.isCentral && <Tag>Central</Tag>}
      </>
    ),
  },
  { title: 'Identifier', dataIndex: 'identifier', renderText: (identifier: string | null) => identifier ?? '-' },
  { title: 'State', dataIndex: 'lifecycle', render: (_, { lifecycle }) => machineLifecycleLabels[lifecycle] },
  { title: 'Purpose', dataIndex: 'purpose', ellipsis: true },
  {
    title: 'Role',
    dataIndex: 'roleName',
    render: (_, { roleName, roleColor }) => (roleName ? <Tag color={roleColor ?? undefined}>{roleName}</Tag> : '-'),
  },
  { title: 'Kind', dataIndex: 'kind', render: (_, { kind }) => machineKindLabels[kind] },
  { title: 'Provider', dataIndex: 'providerName', renderText: (name: string | null) => name ?? unknownText },
  { title: 'Location', dataIndex: 'city', renderText: (city: string | null) => city ?? unknownText },
  { title: 'Threads', dataIndex: 'threads', render: (_, machine) => threadsText(machine) },
  { title: 'RAM', dataIndex: 'ramMb', render: (_, machine) => memoryText(machine) },
  { title: 'Disk', dataIndex: 'diskTotalGb', render: (_, machine) => diskText(machine) },
];

export function MachineTable({ machines }: { machines: MachineSummary[] }) {
  return (
    <ProTable<MachineSummary>
      rowKey="id"
      headerTitle="Machines"
      columns={columns}
      dataSource={machines}
      search={false}
      options={{ reload: false }}
      pagination={false}
      size="small"
      scroll={{ x: 'max-content' }}
      locale={{ emptyText: 'No machines yet' }}
    />
  );
}
