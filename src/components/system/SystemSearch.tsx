import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Tag } from 'antd';
import { useEffect, useState } from 'react';
import { systemSearchQuery } from '../../functions/system';
import type { Finding } from '../../server/systemDetails/searchSystemDetails';
import { shortestSystemSearch } from '../../shared';
import { SearchBox } from '../domains/SearchBox';
import { FactText } from './FactText';

const pauseMilliseconds = 300;
const longestSearch = 200;
const mostMachines = 20;

/** Such as `openssl 3.0.13`: which machines have it. */
export function SystemSearch() {
  const [text, setText] = useState('');
  const [searched, setSearched] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearched(text.trim().slice(0, longestSearch)), pauseMilliseconds);
    return () => clearTimeout(timer);
  }, [text]);
  const isSearching = searched.length >= shortestSystemSearch;
  const { data, isError } = useQuery({
    ...systemSearchQuery(searched),
    enabled: isSearching,
    placeholderData: keepPreviousData,
  });
  return (
    <>
      <SearchBox label="Such as openssl 3.0.13" value={text} onChange={setText} />
      <div aria-live="polite">
        {isSearching && isError && (
          <Alert className="mt-3" type="error" showIcon title="The search failed. Try again" />
        )}
        {isSearching && data && !isError && <Findings findings={data.findings} total={data.total} />}
      </div>
    </>
  );
}

function Findings({ findings, total }: { findings: Finding[]; total: number }) {
  if (total === 0) return <p className="mt-3 mb-0">No results on any machine.</p>;
  return (
    <>
      <p className="mt-3 mb-2 text-text-secondary">
        {total > findings.length
          ? `The first ${findings.length} of ${total} results. Add a word to narrow them down.`
          : `${total} ${total === 1 ? 'result' : 'results'}.`}
      </p>
      <ul aria-label="Results" className="m-0 flex max-h-96 list-none flex-col gap-3 overflow-y-auto p-0">
        {findings.map((finding) => (
          <li key={JSON.stringify([finding.section, finding.list, finding.name, finding.facts])}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold wrap-anywhere">{finding.name}</span>
              <Tag>{finding.list ?? finding.sectionTitle}</Tag>
            </div>
            <FactText facts={finding.facts} />
            <Machines machines={finding.machines} />
          </li>
        ))}
      </ul>
    </>
  );
}

function Machines({ machines }: { machines: Finding['machines'] }) {
  const [isWhole, setIsWhole] = useState(false);
  const shown = isWhole ? machines : machines.slice(0, mostMachines);
  return (
    <div className="flex flex-wrap gap-x-3">
      <span>
        {machines.length} {machines.length === 1 ? 'machine' : 'machines'}:
      </span>
      {shown.map(({ id, name }) => (
        <Link key={id} to="/machines/$machineId" params={{ machineId: id }} search={{ tab: 'system' }}>
          {name}
        </Link>
      ))}
      {shown.length < machines.length && (
        <Button type="link" className="h-auto p-0" onClick={() => setIsWhole(true)}>
          and {machines.length - shown.length} more
        </Button>
      )}
    </div>
  );
}
