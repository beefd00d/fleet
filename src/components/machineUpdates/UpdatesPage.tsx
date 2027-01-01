import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Empty,
  Select,
  Table,
  Tag,
  type BadgeProps,
  type TableColumnsType,
} from 'antd';
import { useState } from 'react';
import { allMachineUpdatesQuery } from '../../functions/machineUpdates';
import { countSecurityUpdates, updateUrgencies, type MachineUpdatesRow, type UpdateUrgency } from '../../shared';
import { TimedValue } from '../common/TimedValue';
import {
  describeTrueNasUpdate,
  describeWaiting,
  machineTitle,
  notApplicableText,
  unknownText,
} from '../machines/machineText';
import { InstallOnMachines } from './InstallOnMachines';
import { updateFilters, type UpdateFilter } from './updatesSearch';
import { UpdateRunMachines } from './UpdateRunMachines';

const urgencies: Record<UpdateUrgency, { label: string; badge: BadgeProps['status'] }> = {
  critical: { label: 'Critical', badge: 'error' },
  warning: { label: 'Warning', badge: 'warning' },
  unknown: { label: 'Unknown', badge: 'default' },
  waiting: { label: 'Waiting', badge: 'processing' },
  none: { label: 'Nothing to do', badge: 'success' },
  offline: { label: 'Offline', badge: 'default' },
  not_checked: { label: 'Not checked by Fleet', badge: 'default' },
};

type Compare = (first: MachineUpdatesRow, second: MachineUpdatesRow) => number;
const byNumber =
  (read: (row: MachineUpdatesRow) => number): Compare =>
  (first, second) => {
    const [one, other] = [read(first), read(second)];
    return one === other ? 0 : one - other;
  };
const byUrgency = byNumber(({ urgency }) => updateUrgencies.indexOf(urgency));
const byName: Compare = (first, second) => machineTitle(first).localeCompare(machineTitle(second));
// The most first, and what is not known after it.
const byWaiting = byNumber(({ waiting }) => -(countSecurityUpdates(waiting) ?? -1) * 1e6 - (waiting?.other ?? 0));
// What waits the longest or ends the soonest first, and what has no date last.
const byRestart = byNumber(({ restartNeededSince }) => restartNeededSince?.sortKey ?? Infinity);
const bySupport = byNumber(({ supportEnds }) => supportEnds?.sortKey ?? Infinity);
const byLastSuccess = byNumber(({ lastAutoSuccess }) => lastAutoSuccess?.sortKey ?? Infinity);

const columns: TableColumnsType<MachineUpdatesRow> = [
  { title: 'Urgency', key: 'urgency', width: 225, sorter: byUrgency, render: (_, row) => <Urgency row={row} /> },
  {
    title: 'Machine',
    key: 'name',
    width: 140,
    sorter: byName,
    render: (_, row) => (
      <>
        <MachineLink row={row} />
        <div className="text-xs text-text-secondary">{row.identifier}</div>
      </>
    ),
  },
  { title: 'Waiting', key: 'waiting', width: 150, sorter: byWaiting, render: (_, row) => <Waiting row={row} /> },
  { title: 'Restart needed', key: 'restart', width: 150, sorter: byRestart, render: (_, row) => describeRestart(row) },
  {
    title: 'Automatic updates',
    key: 'automatic',
    width: 190,
    sorter: byLastSuccess,
    render: (_, row) => <Automatic row={row} />,
  },
  {
    title: 'Support ends',
    key: 'support',
    width: 130,
    sorter: bySupport,
    render: (_, row) => describeSupport(row),
  },
];

/** The ways to sort on a phone, which has no heads of columns. */
const phoneOrders: readonly { value: string; label: string; compare: Compare }[] = [
  { value: 'urgency', label: 'Most urgent first', compare: byUrgency },
  { value: 'name', label: 'By name', compare: byName },
  { value: 'waiting', label: 'Most security updates first', compare: byWaiting },
  { value: 'restart', label: 'Longest wait for a restart first', compare: byRestart },
  { value: 'success', label: 'Longest without automatic updates first', compare: byLastSuccess },
  { value: 'support', label: 'Earliest end of support first', compare: bySupport },
];

interface UpdatesPageProps {
  show: UpdateFilter | undefined;
  onShow: (show: UpdateFilter | undefined) => void;
}

/** The updates of all machines. A table on a computer and cards on a phone; the stylesheet shows one of them. */
export function UpdatesPage({ show, onShow }: UpdatesPageProps) {
  const { data } = useSuspenseQuery(allMachineUpdatesQuery());
  const { machines: rows, supportDatesFrom, run } = data;
  const found = show ? rows.filter(updateFilters[show].fits) : rows;
  const [chosen, setChosen] = useState<string[]>([]);
  // Nothing is installed on a machine that the owner does not see.
  const chosenIds = found.filter(({ id, canInstall }) => canInstall && chosen.includes(id)).map(({ id }) => id);
  const nothing = (
    <Empty description={rows.length === 0 ? 'No machines in use yet' : 'No machines match this filter'}>
      {rows.length > 0 && <Button onClick={() => onShow(undefined)}>Show all machines</Button>}
    </Empty>
  );
  return (
    <div className="flex flex-col gap-4">
      <Select
        className="w-full md:w-80"
        aria-label="Show"
        placeholder={`All machines (${rows.length})`}
        allowClear
        value={show}
        onChange={(filter?: UpdateFilter) => onShow(filter)}
        options={Object.entries(updateFilters).map(([value, { label, fits }]) => ({
          value,
          label: `${label} (${rows.filter(fits).length})`,
        }))}
      />
      {supportDatesFrom && (
        <p className="m-0 text-text-secondary">
          The support dates were last verified on {supportDatesFrom}, so they may be out of date. A newer version of
          Fleet may have newer dates.
        </p>
      )}
      {run && (
        <Card
          size="small"
          title={run.isActive ? 'Fleet is updating several machines' : 'The last multi-machine update'}
          extra={
            <Link to="/jobs/$jobId" params={{ jobId: run.jobId }}>
              Started {run.startedAt}
            </Link>
          }
        >
          <UpdateRunMachines run={run} />
        </Card>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <InstallOnMachines machineIds={chosenIds} scope="security" />
        <InstallOnMachines machineIds={chosenIds} scope="all" />
        <span className="text-text-secondary">
          {chosenIds.length === 0 ? 'Select machines first' : `${chosenIds.length} selected`}
        </span>
      </div>
      <div className="hidden md:block">
        <Table<MachineUpdatesRow>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={found}
          rowSelection={{
            selectedRowKeys: chosenIds,
            onChange: (_keys, selected) => setChosen(selected.map(({ id }) => id)),
            getCheckboxProps: (row) => ({
              disabled: !row.canInstall,
              'aria-label': `Select ${machineTitle(row)}`,
            }),
          }}
          scroll={{ x: 'max-content' }}
          pagination={false}
          locale={{ emptyText: nothing }}
        />
      </div>
      <div className="md:hidden">
        {found.length === 0 ? nothing : <MachineCards rows={found} chosenIds={chosenIds} onChoose={setChosen} />}
      </div>
    </div>
  );
}

interface MachineCardsProps {
  rows: MachineUpdatesRow[];
  chosenIds: string[];
  onChoose: (ids: string[]) => void;
}

function MachineCards({ rows, chosenIds, onChoose }: MachineCardsProps) {
  const [order, setOrder] = useState('urgency');
  return (
    <div className="flex flex-col gap-3">
      <Select
        aria-label="Sort"
        value={order}
        onChange={setOrder}
        options={phoneOrders.map(({ value, label }) => ({ value, label }))}
      />
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Machine updates">
        {rows.toSorted(phoneOrders.find(({ value }) => value === order)?.compare).map((row) => (
          <li key={row.id}>
            <Card
              size="small"
              title={
                <>
                  {row.canInstall && (
                    <Checkbox
                      className="me-2"
                      aria-label={`Select ${machineTitle(row)}`}
                      checked={chosenIds.includes(row.id)}
                      onChange={({ target }) =>
                        onChoose(target.checked ? [...chosenIds, row.id] : chosenIds.filter((id) => id !== row.id))
                      }
                    />
                  )}
                  <MachineLink row={row} />
                </>
              }
              extra={row.identifier}
            >
              <Urgency row={row} />
              <Descriptions
                className="mt-2"
                size="small"
                layout="vertical"
                colon={false}
                column={2}
                items={[
                  { key: 'waiting', label: 'Waiting', children: <Waiting row={row} /> },
                  { key: 'restart', label: 'Restart needed', children: describeRestart(row) },
                  { key: 'automatic', label: 'Automatic updates', children: <Automatic row={row} /> },
                  { key: 'support', label: 'Support ends', children: describeSupport(row) },
                ]}
              />
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}

function MachineLink({ row }: { row: MachineUpdatesRow }) {
  return (
    <>
      <Link to="/machines/$machineId" params={{ machineId: row.id }} search={{ tab: 'updates' }}>
        {machineTitle(row)}
      </Link>{' '}
      {row.isCentral && <Tag>Fleet host</Tag>}
    </>
  );
}

/** Always in words. The color is only a help. */
function Urgency({ row: { urgency, reasons } }: { row: MachineUpdatesRow }) {
  const { label, badge } = urgencies[urgency];
  return (
    <>
      <Badge status={badge} text={label} />
      {reasons.length > 0 && <div className="text-xs text-text-secondary">{reasons.join('. ')}</div>}
    </>
  );
}

function Waiting({ row: { waiting, listsRefreshedAt, paidPlanCount, trueNas } }: { row: MachineUpdatesRow }) {
  if (trueNas) return <TimedValue timeText={`Read ${trueNas.readAt}`}>{describeTrueNasUpdate(trueNas)}</TimedValue>;
  const text = describeWaiting(waiting);
  if (!waiting) return text;
  return (
    <div>
      <TimedValue timeText={`Package lists from ${listsRefreshedAt ?? 'an unknown time'}`}>{text}</TimedValue>
      {paidPlanCount !== null && paidPlanCount > 0 && (
        <div className="text-xs text-text-secondary">{paidPlanCount} more need a paid plan</div>
      )}
    </div>
  );
}

const describeSupport = ({ supportEnds, trueNas }: MachineUpdatesRow) =>
  trueNas ? notApplicableText : (supportEnds?.text ?? unknownText);

function describeRestart({ restartNeeded, restartNeededSince, trueNas }: MachineUpdatesRow): string {
  if (trueNas) return notApplicableText;
  if (restartNeeded === null) return unknownText;
  if (!restartNeeded) return 'No';
  return restartNeededSince ? `Since ${restartNeededSince.text}` : 'Yes';
}

function Automatic({ row }: { row: MachineUpdatesRow }) {
  const { automaticIsOn, lastAutoSuccess, hasAutoRunFailed, notApplied, trueNas } = row;
  if (trueNas) return notApplicableText;
  const isTurnedOff = automaticIsOn === false;
  return (
    <div>
      <div>
        {lastAutoSuccess
          ? `Last success ${lastAutoSuccess.text}`
          : isTurnedOff
            ? notApplicableText
            : 'No successful run known'}
      </div>
      {isTurnedOff && <div className="text-xs text-text-secondary">Turned off</div>}
      {hasAutoRunFailed && <div className="text-xs text-text-secondary">The last run failed</div>}
      {notApplied && (
        <div className="text-xs text-text-secondary">
          <TimedValue timeText={notApplied}>Schedule not applied yet</TimedValue>
        </div>
      )}
    </div>
  );
}
