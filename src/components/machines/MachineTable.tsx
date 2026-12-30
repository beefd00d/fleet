import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link } from '@tanstack/react-router';
import { Button, Empty, Tag, Tooltip } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { formatPrice, hostingKindLabels, machineKindLabels } from '../../shared';
import { MachineCards } from './MachineCards';
import { MachineFilters } from './MachineFilters';
import { filterMachines, machineFilters, type MachineSearch } from './machineFilters';
import { diskText, machineTitle, memoryText, threadsText, unknownText } from './machineText';
import { StatusText, statusLabels } from './StatusText';
import { useColumnChoice } from './useColumnChoice';
import { useSearchText } from './useSearchText';

const headerHeight = 56;

const byText = (read: (machine: MachineSummary) => string | null) => (first: MachineSummary, second: MachineSummary) =>
  (read(first) ?? '').localeCompare(read(second) ?? '');
const byNumber =
  (read: (machine: MachineSummary) => number | null) => (first: MachineSummary, second: MachineSummary) =>
    (read(first) ?? -1) - (read(second) ?? -1);

const columns: ProColumns<MachineSummary>[] = [
  {
    title: 'Status',
    key: 'status',
    sorter: byText(({ status }) => statusLabels[status]),
    render: (_, { status, reasons }) => (
      <Tooltip title={reasons.join('. ')}>
        <span tabIndex={0}>
          <StatusText status={status} />
        </span>
      </Tooltip>
    ),
  },
  {
    title: 'Name',
    key: 'name',
    sorter: byText(({ name }) => name),
    render: (_, machine) => (
      <>
        <Link to="/machines/$machineId" params={{ machineId: machine.id }}>
          {machineTitle(machine)}
        </Link>{' '}
        {machine.isCentral && <Tag>Central</Tag>}
      </>
    ),
  },
  {
    title: 'Identifier',
    key: 'identifier',
    sorter: byText(({ identifier }) => identifier),
    render: (_, { identifier }) => identifier ?? '-',
  },
  { title: 'Purpose', dataIndex: 'purpose', key: 'purpose', ellipsis: true, width: 220 },
  {
    title: 'Roles',
    key: 'roles',
    render: (_, { roles }) =>
      roles.length === 0
        ? '-'
        : roles.map(({ name, color }) => (
            <Tag key={name} color={color}>
              {name}
            </Tag>
          )),
  },
  {
    title: 'Provider',
    key: 'provider',
    sorter: byText(({ providerName }) => providerName),
    render: (_, { providerName }) => providerName ?? unknownText,
  },
  {
    title: 'Location',
    key: 'location',
    sorter: byText(({ city }) => city),
    render: (_, { city }) => city ?? unknownText,
  },
  {
    title: 'CPU threads',
    key: 'threads',
    sorter: byNumber(({ threads }) => threads),
    render: (_, machine) => threadsText(machine),
  },
  {
    title: 'RAM',
    key: 'ram',
    sorter: byNumber(({ ramMb }) => ramMb),
    render: (_, machine) => memoryText(machine),
  },
  {
    title: 'Disk',
    key: 'disk',
    sorter: byNumber(({ diskTotalGb }) => diskTotalGb),
    render: (_, machine) => diskText(machine),
  },
  { title: 'Kind', key: 'kind', render: (_, { kind }) => machineKindLabels[kind] },
  { title: 'Hosting', key: 'hosting', render: (_, { hosting }) => hostingKindLabels[hosting] },
  { title: 'Tags', key: 'tags', render: (_, { tags }) => tags.map((name) => <Tag key={name}>{name}</Tag>) },
  {
    title: 'Per month',
    key: 'monthly',
    sorter: byNumber(({ monthlyCents }) => monthlyCents),
    render: (_, { monthlyCents }) => (monthlyCents === null ? unknownText : formatPrice(monthlyCents)),
  },
];

const hiddenAtFirst = Object.fromEntries(['kind', 'hosting', 'tags', 'monthly'].map((key) => [key, { show: false }]));

interface MachineTableProps {
  machines: MachineSummary[];
  search: MachineSearch;
  onSearch: (search: MachineSearch) => void;
}

/**
 * The search and the filters are shared. Below them are a table and cards, and the stylesheet shows one of the two,
 * because the server does not know the width of the screen.
 */
export function MachineTable({ machines, search, onSearch }: MachineTableProps) {
  const columnsState = useColumnChoice(hiddenAtFirst);
  const { text, setText } = useSearchText(search, onSearch);
  // By what is typed, so that the list does not wait for the address of the page.
  const found = filterMachines(machines, { ...search, text });
  const showAll = () => {
    setText('');
    onSearch({});
  };
  const isFiltered = Boolean(text) || machineFilters.some(({ key }) => search[key]?.length);
  const nothingFound = (
    <Empty description={machines.length === 0 ? 'No machines yet' : 'No machine fits this search'}>
      {machines.length === 0 ? (
        <Link to="/machines/new">Add a machine</Link>
      ) : (
        <Button onClick={showAll}>Show all machines</Button>
      )}
    </Empty>
  );
  return (
    <ProTable<MachineSummary>
      className="machine-table"
      rowKey="id"
      columns={columns}
      dataSource={found}
      search={false}
      options={{ reload: false }}
      columnsState={columnsState}
      pagination={false}
      defaultSize="small"
      sticky={{ offsetHeader: headerHeight }}
      scroll={{ x: 'max-content' }}
      locale={{ emptyText: nothingFound }}
      toolbar={{
        search: {
          placeholder: 'Search machines',
          'aria-label': 'Search machines',
          allowClear: true,
          value: text,
          onChange: (event) => setText(event.target.value),
        },
        filter: <MachineFilters machines={machines} search={search} onSearch={onSearch} />,
        actions: isFiltered
          ? [
              <Button key="all" size="small" onClick={showAll}>
                Clear
              </Button>,
            ]
          : [],
      }}
      tableViewRender={(_, table) => (
        <>
          <div className="hidden md:block">{typeof table === 'function' ? table() : table}</div>
          <div className="md:hidden">{found.length === 0 ? nothingFound : <MachineCards machines={found} />}</div>
        </>
      )}
    />
  );
}
