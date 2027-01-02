import { Link } from '@tanstack/react-router';
import { Empty, Pagination } from 'antd';
import { useState } from 'react';
import type { DomainRow } from '../../shared';
import { NameItem } from './NameItem';
import { SearchBox } from './SearchBox';
import { putOutsideFirst, searchNames } from './searchRecords';
import { usePages } from './usePages';

/** The names with an address, one row for each. */
export function NameList({ domains, chosen }: { domains: readonly DomainRow[]; chosen: string | undefined }) {
  const [search, setSearch] = useState('');
  const names = domains.flatMap((domain) => domain.names.map((entry) => ({ ...entry, domainName: domain.name })));
  const found = putOutsideFirst(searchNames(names, search), ({ records }) => records.some(({ outside }) => outside));
  const { pickPage, pagination } = usePages(found.length, `${chosen ?? ''} ${search}`);
  const [onlyDomain, ...otherDomains] = domains;
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <SearchBox label="Search names, addresses and machines" value={search} onChange={setSearch} />
        <Link
          to="/domains/point"
          search={{ domain: otherDomains.length === 0 ? onlyDomain?.name : undefined, from: chosen }}
        >
          Point a name at a machine
        </Link>
      </div>
      {found.length === 0 ? (
        <Empty description={names.length === 0 ? 'No names point at an address yet' : 'No names match this search'} />
      ) : (
        <ul aria-label="Names" className="m-0 list-none p-0">
          {pickPage(found).map((entry) => (
            <NameItem
              key={`${entry.domainName} ${entry.key}`}
              domainName={entry.domainName}
              entry={entry}
              chosen={chosen}
            />
          ))}
        </ul>
      )}
      <Pagination {...pagination} className="mt-2" align="end" />
    </>
  );
}
