import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Alert, Button, Collapse, Descriptions, Pagination, Skeleton, Tag } from 'antd';
import { useState } from 'react';
import { systemOverviewQuery, systemSectionQuery } from '../../functions/system';
import type { DetailGroup } from '../../server/systemDetails/describeData';
import type { SystemOverview } from '../../server/systemDetails/readSystemDetails';
import type { SystemSection } from '../../shared';
import { SearchBox } from '../domains/SearchBox';
import { usePages } from '../domains/usePages';
import { DayField } from './DayField';
import { FactText } from './FactText';

/** From here on a list has a field to search in it. */
const longList = 20;
/** What the section itself cannot say. */
const remarks: Partial<Record<SystemSection, string>> = {
  open_ports: 'As seen from the machine itself. This does not show whether a port responds from outside.',
};

/** The sections of the system details. Each is loaded when it is opened. */
export function SystemSections({ machineId }: { machineId: string }) {
  const [day, setDay] = useState('');
  const { data: overview, isError } = useQuery(systemOverviewQuery(machineId));
  if (isError) return <Alert type="error" showIcon title="The details could not be read. Reload the page" />;
  if (!overview) return <Skeleton active title={false} />;
  if (overview.every(({ seenAt }) => seenAt === null)) {
    return <p className="m-0">Not read yet. Fleet reads them with the next full check of this machine.</p>;
  }
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <DayField label="As it was on" value={day} onChange={setDay} />
        {day && <Button onClick={() => setDay('')}>Show the current state</Button>}
      </div>
      <Collapse
        destroyOnHidden
        items={overview.map((entry) => ({
          key: entry.section,
          label: <SectionHeading entry={entry} />,
          children: <Section machineId={machineId} section={entry.section} day={day || undefined} />,
        }))}
      />
    </>
  );
}

function SectionHeading({ entry: { title, seenAt, changedAt } }: { entry: SystemOverview[number] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2">
      <span className="font-semibold">{title}</span>
      <span className="text-text-secondary">
        {seenAt === null ? 'Not read yet' : `Read ${seenAt}${changedAt ? `, changed ${changedAt}` : ''}`}
      </span>
    </div>
  );
}

function Section({ machineId, section, day }: { machineId: string; section: SystemSection; day: string | undefined }) {
  const { data, isError } = useQuery({
    ...systemSectionQuery({ machineId, section, ...(day && { day }) }),
    placeholderData: keepPreviousData,
  });
  if (isError) return <Alert type="error" showIcon title="This section could not be read. Open it again" />;
  if (data === undefined) return <Skeleton active title={false} />;
  if (data === null) {
    return (
      <p className="m-0">
        {day
          ? 'Fleet had not read this section by that day.'
          : 'Not read yet. This needs the current version of fleet-audit, which is installed with the next full check.'}
      </p>
    );
  }
  const { values, lists, notes, seenAt } = data;
  return (
    <>
      {day && <p className="mt-0 mb-3 text-text-secondary">As it was on {seenAt}.</p>}
      {notes.map((note) => (
        <Alert key={note} className="mb-3 wrap-anywhere" type="warning" showIcon title={note} />
      ))}
      {remarks[section] && <p className="mt-0 mb-3 text-text-secondary">{remarks[section]}</p>}
      {values.length > 0 && (
        <Descriptions
          column={{ xs: 1, md: 2 }}
          size="small"
          className="mb-3"
          items={values.map(({ key, title, text }) => ({
            key,
            label: title,
            children: <span className="wrap-anywhere">{text}</span>,
          }))}
        />
      )}
      {lists.map((list) => (
        <DetailList key={list.key} list={list} />
      ))}
    </>
  );
}

function DetailList({ list: { title, rows } }: { list: DetailGroup }) {
  const [text, setText] = useState('');
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const found = rows.filter(({ name, facts }) => {
    const searched = [name, ...facts.map((fact) => fact.text)].join('\n').toLowerCase();
    return words.every((word) => searched.includes(word));
  });
  const { pickPage, pagination } = usePages(found.length, text);
  return (
    <section aria-label={title} className="mb-4 last:mb-0">
      <h4 className="mt-0 mb-2 font-semibold">
        {title} <span className="font-normal text-text-secondary">({rows.length})</span>
      </h4>
      {rows.length > longList && (
        <div className="mb-2">
          <SearchBox label={`Search in ${title.toLowerCase()}`} value={text} onChange={setText} />
        </div>
      )}
      {found.length === 0 ? (
        <p className="m-0">None.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {pickPage(found).map(({ id, name, facts, isKept }) => (
            <li key={id}>
              <div className="flex flex-wrap items-center gap-x-2">
                <span className="wrap-anywhere">{name}</span>
                {isKept && <Tag color="warning">Not in the latest data</Tag>}
              </div>
              <FactText facts={facts} />
            </li>
          ))}
        </ul>
      )}
      <Pagination className="mt-3" {...pagination} />
    </section>
  );
}
