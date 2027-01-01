import { Button, Empty, Pagination, Select, Space, Table, Tag, type TableColumnType } from 'antd';
import { useState } from 'react';
import { isOtherRecordType, type DomainRow, type OtherRecord } from '../../shared';
import { CopyableText } from '../common/CopyableText';
import { DeleteButton } from './DeleteButton';
import { AddRecord, RecordDialog } from './OtherRecordForm';
import { OutsideChange } from './OutsideChange';
import { RecordType } from './RecordType';
import { RecordValue } from './RecordValue';
import { SearchBox } from './SearchBox';
import { putOutsideFirst, searchOthers } from './searchRecords';
import { TakeOverButton } from './TakeOverButton';
import { usePages } from './usePages';

type RecordInDomain = OtherRecord & { domain: DomainRow };

/** The same for almost every domain, and never changed here. */
const hiddenAtFirst: readonly string[] = ['NS', 'SOA'];
const narrowestTable = 900;

/**
 * Records that do not point at an address. The search and the filter are shared. Below them are a table and a list, and
 * the stylesheet shows one of the two, because the server does not know the width of the screen.
 */
export function OtherRecords({ domains, chosen }: { domains: readonly DomainRow[]; chosen: string | undefined }) {
  const others = domains.flatMap((domain) => domain.others.map((record) => ({ ...record, domain })));
  const [search, setSearch] = useState('');
  // What is hidden and not what is shown, so that a type that is new here is not missed.
  const [hiddenTypes, setHiddenTypes] = useState(hiddenAtFirst);
  const types = [...new Set(others.map(({ type }) => type))].toSorted();
  const shownTypes = types.filter((type) => !hiddenTypes.includes(type));
  const hidden = others.filter(({ type }) => hiddenTypes.includes(type));
  const found = putOutsideFirst(
    searchOthers(others, search).filter(({ type }) => !hiddenTypes.includes(type)),
    ({ outside }) => outside !== null,
  );
  const { pickPage, pagination, showPage } = usePages(found.length, [chosen, search, ...hiddenTypes].join(' '));
  const hasSeveralDomains = domains.length > 1;
  // Here and not in the row, which goes away with its record while the dialog may still hold what was entered.
  const [edited, setEdited] = useState<{ record: RecordInDomain; isOpen: boolean } | null>(null);
  const edit = (record: RecordInDomain) => setEdited({ record, isOpen: true });
  const nothingFound = <Empty description={others.length === 0 ? 'No other records' : 'No record fits'} />;
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <SearchBox label="Search names and values" value={search} onChange={setSearch} />
          {types.length > 0 && (
            <Select
              mode="multiple"
              aria-label="Types"
              placeholder="No type chosen"
              className="min-w-48"
              value={shownTypes}
              onChange={(wanted) =>
                setHiddenTypes([
                  ...types.filter((type) => !wanted.includes(type)),
                  ...hiddenTypes.filter((type) => !types.includes(type)),
                ])
              }
              options={types.map((value) => ({ value, label: value }))}
              tagRender={({ value }) => (
                <span className="me-1">
                  <RecordType type={value as string} />
                </span>
              )}
            />
          )}
        </div>
        <AddRecord domain={hasSeveralDomains ? null : (domains[0] ?? null)} />
      </div>
      {edited && (
        <RecordDialog
          key={edited.record.id}
          domain={edited.record.domain}
          record={edited.record}
          isGone={!others.some((record) => record.id === edited.record.id && canEdit(record))}
          isOpen={edited.isOpen}
          onClose={() => setEdited({ ...edited, isOpen: false })}
          onClosed={() => setEdited(null)}
        />
      )}
      {hidden.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-x-2 text-text-secondary">
          Not shown: {hidden.length} {hidden.length === 1 ? 'record' : 'records'} of type{' '}
          {types.filter((type) => hiddenTypes.includes(type)).join(', ')}
          <Button type="link" size="small" className="px-0" onClick={() => setHiddenTypes([])}>
            Show all types
          </Button>
        </div>
      )}
      <div className="hidden md:block">
        <Table<RecordInDomain>
          size="small"
          rowKey="id"
          tableLayout="fixed"
          pagination={pagination}
          onChange={(_pagination, _filters, _sorter, { action }) => action === 'sort' && showPage(1)}
          scroll={{ x: narrowestTable }}
          dataSource={found}
          columns={[
            typeColumn,
            ...(hasSeveralDomains ? [domainColumn] : []),
            ...columns,
            {
              title: <span className="sr-only">Actions</span>,
              key: 'actions',
              width: 140,
              render: (_, record) => <RecordActions record={record} onEdit={edit} />,
            },
          ]}
          locale={{ emptyText: nothingFound }}
          expandable={{
            showExpandColumn: false,
            expandedRowKeys: found.filter(({ outside }) => outside).map(({ id }) => id),
            expandedRowRender: (record) => <OutsideChange record={record} />,
          }}
        />
      </div>
      <div className="md:hidden">
        {found.length === 0 ? (
          nothingFound
        ) : (
          <ul aria-label="Other records" className="m-0 list-none p-0">
            {pickPage(found).map((record) => (
              <li key={record.id} className="border-0 border-t border-solid border-border py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <RecordType type={record.type} />
                  <RecordName record={record} />
                </div>
                <div className="mt-1">
                  <RecordValue type={record.type} content={record.content} prio={record.prio} />
                </div>
                <div className="mt-1 mb-2 text-text-secondary">
                  TTL {record.ttl}. {managedText(record, 'Managed by Fleet', 'Not managed by Fleet')}.
                </div>
                <RecordActions record={record} onEdit={edit} />
                <OutsideChange record={record} />
              </li>
            ))}
          </ul>
        )}
        <Pagination {...pagination} className="mt-2" align="end" />
      </div>
    </>
  );
}

const byText = (read: (record: RecordInDomain) => string) => (first: RecordInDomain, second: RecordInDomain) =>
  read(first).localeCompare(read(second));

const typeColumn: TableColumnType<RecordInDomain> = {
  title: 'Type',
  key: 'type',
  width: 90,
  sorter: byText(({ type }) => type),
  render: (_, { type }) => <RecordType type={type} />,
};

const domainColumn: TableColumnType<RecordInDomain> = {
  title: 'Domain',
  key: 'domain',
  width: 140,
  sorter: byText(({ domain }) => domain.name),
  render: (_, { domain }) => <span className="break-all">{domain.name}</span>,
};

const columns: TableColumnType<RecordInDomain>[] = [
  {
    title: 'Name',
    key: 'name',
    width: 190,
    sorter: byText(({ name }) => name),
    render: (_, record) => <RecordName record={record} />,
  },
  {
    title: 'Value',
    key: 'value',
    render: (_, { type, content }) => <RecordValue type={type} content={content} prio={null} />,
  },
  { title: 'Priority', key: 'prio', width: 75, render: (_, { prio }) => prio ?? '-' },
  {
    title: 'TTL',
    key: 'ttl',
    width: 75,
    sorter: (first, second) => first.ttl - second.ttl,
    render: (_, { ttl }) => ttl,
  },
  { title: 'Managed', key: 'managed', width: 90, render: (_, record) => managedText(record, 'Yes', 'No') },
];

const managedText = ({ owner, isReadOnly }: OtherRecord, managed: string, notManaged: string) => {
  if (owner === 'fleet') return managed;
  return isReadOnly ? 'Never changed by Fleet' : notManaged;
};

function RecordName({ record: { name, isMachineName, isForEmail } }: { record: OtherRecord }) {
  return (
    <>
      <CopyableText text={name} /> {isMachineName && <Tag>Name of the machine</Tag>}
      {isForEmail && <Tag color="gold">Email</Tag>}
    </>
  );
}

const canEdit = ({ type, owner, isMachineName, outside }: OtherRecord) =>
  owner === 'fleet' && !isMachineName && !outside && isOtherRecordType(type);

function RecordActions({ record, onEdit }: { record: RecordInDomain; onEdit: (record: RecordInDomain) => void }) {
  const { id, name, owner, isMachineName, isReadOnly, outside } = record;
  if (owner === 'external') return isReadOnly ? null : <TakeOverButton recordIds={[id]} name={name} />;
  if (isMachineName || outside) return null;
  return (
    <Space>
      {canEdit(record) && (
        <Button size="small" onClick={() => onEdit(record)}>
          Edit
        </Button>
      )}
      <DeleteButton name={name} records={[record]} />
    </Space>
  );
}
