import { Button, Card, Empty, Pagination, Select, Table, type TableColumnsType } from 'antd';
import { useState } from 'react';
import type { DiagnosticsRow } from '../../shared';
import { JobStateText } from '../jobs/jobText';
import { approximately, describeSpread, formatOptional } from './diagnosticsText';

const rowsOnPage = 25;

type Compare = (first: DiagnosticsRow, second: DiagnosticsRow) => number;
const byNumber =
  (read: (row: DiagnosticsRow) => number | undefined): Compare =>
  (first, second) =>
    (read(first) ?? -1) - (read(second) ?? -1);
const byText =
  (read: (row: DiagnosticsRow) => string): Compare =>
  (first, second) =>
    read(first).localeCompare(read(second));

/** The ways to sort on a phone, which has no heads of columns. */
const phoneOrders: readonly { value: string; label: string; compare: Compare }[] = [
  { value: 'name', label: 'By name', compare: byText(({ title }) => title) },
  { value: 'total', label: 'Most total time first', compare: byNumber(({ totalTime }) => -(totalTime ?? -1)) },
  { value: 'slowest', label: 'Slowest first', compare: byNumber(({ duration }) => -(duration?.slowest ?? -1)) },
  { value: 'waited', label: 'Longest wait first', compare: byNumber(({ waiting }) => -(waiting?.slowest ?? -1)) },
  { value: 'failed', label: 'Most failures first', compare: byNumber(({ failed }) => -failed) },
  { value: 'last', label: 'Last run first', compare: byNumber(({ lastAt }) => -lastAt) },
];

interface DiagnosticsListProps {
  rows: DiagnosticsRow[];
  perMachine: boolean;
  /** The steps of a job follow each other at once. */
  hasWaiting: boolean;
  onOpen: (row: DiagnosticsRow) => void;
}

/** A table on a computer and cards on a phone. The stylesheet shows one of them. */
export function DiagnosticsList({ rows, perMachine, hasWaiting, onOpen }: DiagnosticsListProps) {
  const spreadColumns = (key: 'duration' | 'waiting'): TableColumnsType<DiagnosticsRow> =>
    (
      [
        ['median', 'Median'],
        ['percentile95', '95%'],
        ['slowest', 'Slowest'],
      ] as const
    ).map(([part, title]) => ({
      title,
      key: `${key}-${part}`,
      align: 'right',
      width: 110,
      sorter: byNumber((row) => row[key]?.[part]),
      render: (_, row) => {
        const text = formatOptional(row[key]?.[part]);
        return row.isPoll && row[key] && part !== 'slowest' ? approximately(text) : text;
      },
    }));
  const columns: TableColumnsType<DiagnosticsRow> = [
    {
      title: 'Work',
      key: 'title',
      width: 260,
      sorter: byText(({ title }) => title),
      render: (_, row) => <RowName row={row} onOpen={onOpen} />,
    },
    ...(perMachine
      ? [
          {
            title: 'Machine',
            key: 'machine',
            width: 140,
            sorter: byText(({ machine }) => machine?.name ?? ''),
            render: (_: unknown, { machine }: DiagnosticsRow) => machine?.name,
          },
        ]
      : []),
    { title: 'Runs', dataIndex: 'runs', align: 'right', width: 80, sorter: byNumber(({ runs }) => runs) },
    { title: 'Failed', dataIndex: 'failed', align: 'right', width: 85, sorter: byNumber(({ failed }) => failed) },
    {
      title: 'Total time',
      key: 'total',
      align: 'right',
      width: 115,
      sorter: byNumber(({ totalTime }) => totalTime ?? undefined),
      render: (_, { totalTime }) => formatOptional(totalTime),
    },
    { title: 'Duration', children: spreadColumns('duration') },
    ...(hasWaiting ? [{ title: 'Wait before start', children: spreadColumns('waiting') }] : []),
    {
      title: 'Last run',
      key: 'last',
      width: 200,
      sorter: byNumber(({ lastAt }) => lastAt),
      render: (_, { lastText, lastState }) => (
        <>
          {lastText}
          <div>
            <JobStateText state={lastState} />
          </div>
        </>
      ),
    },
  ];
  const nothing = <Empty description="No runs in this period" />;
  return (
    <>
      <div className="hidden md:block">
        <Table<DiagnosticsRow>
          rowKey="id"
          size="small"
          bordered
          columns={columns}
          dataSource={rows}
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: rowsOnPage, showSizeChanger: false, hideOnSinglePage: true }}
          locale={{ emptyText: nothing }}
        />
      </div>
      <div className="md:hidden">{rows.length === 0 ? nothing : <RowCards {...{ rows, hasWaiting, onOpen }} />}</div>
    </>
  );
}

function RowCards({ rows, hasWaiting, onOpen }: Pick<DiagnosticsListProps, 'rows' | 'hasWaiting' | 'onOpen'>) {
  const [order, setOrder] = useState('name');
  const [page, setPage] = useState(1);
  const sorted = rows.toSorted(phoneOrders.find(({ value }) => value === order)?.compare);
  // Another filter can leave fewer pages.
  const shownPage = Math.min(page, Math.ceil(rows.length / rowsOnPage));
  return (
    <div className="flex flex-col gap-3">
      <Select
        aria-label="Sort"
        value={order}
        onChange={(chosen) => {
          setOrder(chosen);
          setPage(1);
        }}
        options={phoneOrders.map(({ value, label }) => ({ value, label }))}
      />
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Diagnostics">
        {sorted.slice((shownPage - 1) * rowsOnPage, shownPage * rowsOnPage).map((row) => (
          <li key={row.id}>
            <Card size="small">
              <RowName row={row} onOpen={onOpen} />
              {row.machine && <div>{row.machine.name}</div>}
              <div>
                Runs: {row.runs}, failed: {row.failed}
              </div>
              <div>Total time {formatOptional(row.totalTime)}</div>
              <div>Took {describeSpread(row.duration, row.isPoll)}</div>
              {hasWaiting && <div>Waited {describeSpread(row.waiting)}</div>}
              <div className="flex flex-wrap gap-x-3 text-text-secondary">
                Last {row.lastText} <JobStateText state={row.lastState} />
              </div>
            </Card>
          </li>
        ))}
      </ul>
      <Pagination
        size="small"
        current={shownPage}
        pageSize={rowsOnPage}
        total={rows.length}
        showSizeChanger={false}
        hideOnSinglePage
        onChange={setPage}
      />
    </div>
  );
}

function RowName({ row, onOpen }: { row: DiagnosticsRow; onOpen: (row: DiagnosticsRow) => void }) {
  return (
    <>
      <Button type="link" className="h-auto p-0 text-left whitespace-normal" onClick={() => onOpen(row)}>
        {row.title}
      </Button>
      {row.jobTitle && <div className="text-xs text-text-secondary">{row.jobTitle}</div>}
    </>
  );
}
