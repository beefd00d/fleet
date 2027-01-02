import { ProTable, type ProColumns } from '@ant-design/pro-components';
import { Link } from '@tanstack/react-router';
import { Button, Empty, Tag } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { describeHosting, formatPrice, isRented, machineKindLabels } from '../../shared';
import { AppsText } from '../services/AppsText';
import { MachineCards } from './MachineCards';
import { MachineFilters } from './MachineFilters';
import { filterMachines, machineFilters, type MachineSearch } from './machineFilters';
import {
  diskText,
  firewallText,
  lastSeenText,
  logErrorsText,
  machineTitle,
  memoryText,
  notApplicableText,
  providerText,
  processorText,
  trafficText,
  unknownText,
  updatesText,
} from './machineText';
import { StatusText, statusOrder } from './StatusText';
import { UsageText } from './UsageText';
import { useColumnChoice } from './useColumnChoice';
import { useSearchText } from './useSearchText';

const headerHeight = 56;
/** A long tag wraps. antd keeps it on one line, where it would cover the next column. */
const tagInColumn = 'max-w-full break-words whitespace-normal';

const byText = (read: (machine: MachineSummary) => string | null) => (first: MachineSummary, second: MachineSummary) =>
  (read(first) ?? '').localeCompare(read(second) ?? '');
const byNumber =
  (read: (machine: MachineSummary) => number | null) => (first: MachineSummary, second: MachineSummary) =>
    (read(first) ?? -1) - (read(second) ?? -1);

type MachineColumn = ProColumns<MachineSummary> & { key: string; title: string; width: number };

// Each has a width, because the header and the rows are two tables. Without one the browser measures the rows first and
// then moves the header.
const columns: MachineColumn[] = [
  {
    title: 'Status',
    key: 'status',
    width: 170,
    sorter: byNumber(({ status, isDown }) => statusOrder.indexOf(status) * 2 - Number(isDown)),
    render: (_, { status, isDown, reasons }) => (
      <>
        <StatusText status={status} isDown={isDown} />
        <div className="text-xs text-text-secondary">{reasons.join('. ')}</div>
      </>
    ),
  },
  {
    title: 'Name',
    key: 'name',
    width: 140,
    sorter: byText(({ name }) => name),
    render: (_, machine) => (
      <>
        <Link to="/machines/$machineId" params={{ machineId: machine.id }}>
          {machineTitle(machine)}
        </Link>{' '}
        {machine.isCentral && <Tag>Fleet host</Tag>}
      </>
    ),
  },
  {
    title: 'Identifier',
    key: 'identifier',
    width: 110,
    sorter: byText(({ identifier }) => identifier),
    render: (_, { identifier }) => identifier ?? '-',
  },
  { title: 'Purpose', dataIndex: 'purpose', key: 'purpose', ellipsis: true, width: 180 },
  {
    title: 'Roles',
    key: 'roles',
    width: 155,
    render: (_, { roles }) =>
      roles.length === 0
        ? '-'
        : roles.map(({ name, color }) => (
            <Tag key={name} color={color} className={tagInColumn}>
              {name}
            </Tag>
          )),
  },
  {
    title: 'Provider',
    key: 'provider',
    width: 130,
    sorter: byText(({ providerName }) => providerName),
    render: (_, machine) => providerText(machine),
  },
  {
    title: 'Location',
    key: 'location',
    width: 110,
    sorter: byText(({ city }) => city),
    render: (_, { city }) => city ?? unknownText,
  },
  {
    title: 'CPU',
    key: 'threads',
    width: 120,
    sorter: byNumber(({ threads }) => threads),
    render: (_, machine) => <UsageText machine={machine} write={processorText} />,
  },
  {
    title: 'RAM',
    key: 'ram',
    width: 125,
    sorter: byNumber(({ ramMb }) => ramMb),
    render: (_, machine) => <UsageText machine={machine} write={memoryText} />,
  },
  {
    title: 'Disk',
    key: 'disk',
    width: 125,
    sorter: byNumber(({ diskTotalGb }) => diskTotalGb),
    render: (_, machine) => <UsageText machine={machine} write={diskText} />,
  },
  {
    title: 'Traffic',
    key: 'traffic',
    width: 120,
    sorter: byNumber(({ trafficTb }) => trafficTb),
    render: (_, machine) => trafficText(machine),
  },
  {
    title: 'Updates',
    key: 'updates',
    width: 110,
    sorter: byNumber(({ updatesWaiting }) => updatesWaiting?.security ?? null),
    render: (_, machine) => updatesText(machine),
  },
  {
    title: 'Apps',
    key: 'apps',
    width: 130,
    sorter: byNumber(({ apps }) => apps?.total ?? null),
    render: (_, machine) => <AppsText machine={machine} />,
  },
  {
    title: 'Firewall',
    key: 'firewall',
    width: 120,
    sorter: byText(firewallText),
    render: (_, machine) => firewallText(machine),
  },
  {
    title: '24h errors',
    key: 'logErrors',
    width: 115,
    sorter: byNumber(({ logErrors }) => (logErrors === 'not_collected' ? null : (logErrors?.count ?? null))),
    render: (_, machine) => logErrorsText(machine),
  },
  {
    title: 'Last seen',
    key: 'lastSeen',
    width: 130,
    sorter: byNumber(({ lastSeen }) => lastSeen?.sortKey ?? null),
    render: (_, machine) => lastSeenText(machine),
  },
  { title: 'Kind', key: 'kind', width: 130, render: (_, { kind }) => machineKindLabels[kind] },
  { title: 'Hosting', key: 'hosting', width: 130, render: (_, machine) => describeHosting(machine) },
  {
    title: 'Tags',
    key: 'tags',
    width: 140,
    render: (_, { tags }) =>
      tags.map((name) => (
        <Tag key={name} className={tagInColumn}>
          {name}
        </Tag>
      )),
  },
  {
    title: 'Per month',
    key: 'monthly',
    width: 110,
    sorter: byNumber(({ monthlyCents }) => monthlyCents),
    render: (_, machine) => {
      if (machine.monthlyCents !== null) return formatPrice(machine.monthlyCents);
      return isRented(machine) ? unknownText : notApplicableText;
    },
  },
];

const hiddenAtFirst = Object.fromEntries(['kind', 'hosting', 'tags', 'monthly'].map((key) => [key, { show: false }]));

/** One line in the list of columns. The list has no visible scroll bar, so it shows all of them. */
const columnChoiceHeight = 28;

interface MachineTableProps {
  machines: MachineSummary[];
  search: MachineSearch;
  onSearch: (search: MachineSearch) => void;
}

// As functions, because Pro Components makes all styles of a tooltip again for each title that is a text.
const shownColumns = columns.map((column) => ({ ...column, title: () => column.title }));

/**
 * The search and the filters are shared. Below them are a table and cards, and the stylesheet shows one of the two,
 * because the server does not know the width of the screen.
 */
export function MachineTable({ machines, search, onSearch }: MachineTableProps) {
  const columnsState = useColumnChoice(hiddenAtFirst);
  const tableWidth = columns
    .filter(({ key }) => columnsState.value[key]?.show !== false)
    .reduce((sum, { width }) => sum + width, 0);
  const { text, setText } = useSearchText(search, onSearch);
  // By what is typed, so that the list does not wait for the address of the page.
  const found = filterMachines(machines, { ...search, text });
  const showAll = () => {
    setText('');
    onSearch({});
  };
  const isFiltered = Boolean(text) || machineFilters.some(({ key }) => search[key]?.length);
  const nothingFound = (
    <Empty description={machines.length === 0 ? 'No machines yet' : 'No machines match this search'}>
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
      columns={shownColumns}
      dataSource={found}
      search={false}
      options={{ reload: false, setting: { listsHeight: columns.length * columnChoiceHeight } }}
      columnsState={columnsState}
      pagination={false}
      defaultSize="small"
      sticky={{ offsetHeader: headerHeight }}
      scroll={{ x: tableWidth }}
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
