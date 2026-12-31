import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Alert, Skeleton, Tag } from 'antd';
import { useState } from 'react';
import { systemChangesQuery } from '../../functions/system';
import type { SystemChange } from '../../server/systemDetails/readSystemDetails';
import { DayField } from './DayField';
import { FactText } from './FactText';

const kindTags: Record<SystemChange['kind'], { text: string; color: string }> = {
  added: { text: 'New', color: 'green' },
  removed: { text: 'Gone', color: 'red' },
  changed: { text: 'Changed', color: 'blue' },
  moved: { text: 'Changed', color: 'blue' },
  returned: { text: 'Changed and changed back', color: 'default' },
};
const nothing = 'nothing';

/** What is different between two days. Without a choice, in the last week. */
export function SystemChanges({ machineId }: { machineId: string }) {
  const [days, setDays] = useState<{ from?: string; to?: string }>({});
  const isPossible = !days.from || !days.to || days.from <= days.to;
  const { data, isError } = useQuery({
    ...systemChangesQuery({ machineId, ...days }),
    enabled: isPossible,
    placeholderData: keepPreviousData,
  });
  const choose = (chosen: { from?: string; to?: string }) => {
    // An empty field is what the browser gives while a date is typed.
    const [from, to] = [chosen.from || data?.from, chosen.to || data?.to];
    setDays({ ...(from && { from }), ...(to && { to }) });
  };
  const from = days.from ?? data?.from ?? '';
  const to = days.to ?? data?.to ?? '';
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-x-4 gap-y-2">
        <DayField label="From" value={from} onChange={(day) => choose({ from: day, to })} />
        <DayField label="To" value={to} onChange={(day) => choose({ from, to: day })} />
      </div>
      {!isPossible && <Alert type="warning" showIcon title="The first day must not be after the last one" />}
      {isPossible && isError && (
        <Alert type="error" showIcon title="The changes could not be read. Load the page again" />
      )}
      {isPossible && !isError && !data && <Skeleton active title={false} />}
      {isPossible && !isError && data && (
        <>
          {data.knownSince.map(({ at, titles }) => (
            <p key={at} className="mt-0 mb-2 text-text-secondary">
              What changed before {at} is not known{titles && ` for ${titles.join(', ')}`}.
            </p>
          ))}
          {data.changes.length === 0 ? (
            <p className="m-0">Nothing changed in this time.</p>
          ) : (
            <ul aria-label="Changes" className="m-0 flex list-none flex-col gap-3 p-0">
              {data.changes.map((change) => (
                <ChangeItem key={`${change.section} ${change.id}`} change={change} />
              ))}
            </ul>
          )}
          {data.total > data.changes.length && (
            <p className="mb-0 text-text-secondary">
              These are the latest {data.changes.length} of {data.total} changes. Choose fewer days to see the others.
            </p>
          )}
        </>
      )}
    </>
  );
}

function ChangeItem({ change }: { change: SystemChange }) {
  const { kind, list, sectionTitle, name, facts, changes, at } = change;
  const { text, color } = kindTags[kind];
  return (
    <li>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Tag color={color}>{text}</Tag>
        <span className="font-semibold wrap-anywhere">{name}</span>
        <span className="text-text-secondary">
          {list ?? sectionTitle}, seen {at}
        </span>
      </div>
      <FactText facts={facts} />
      {changes.map(({ label, before, after }) => (
        <div key={label} className="wrap-anywhere text-text-secondary">
          {label && `${label}: `}
          {before ?? nothing} → {after ?? nothing}
        </div>
      ))}
    </li>
  );
}
