import { Link } from '@tanstack/react-router';
import { Empty, Pagination } from 'antd';
import { useState } from 'react';
import type { DomainRow } from '../../shared';
import { NameItem } from './NameItem';
import { SearchBox } from './SearchBox';
import { searchNames } from './searchRecords';
import { usePages } from './usePages';

/** The names with an address, one row for each. */
export function NameList({ domains, listKey }: { domains: readonly DomainRow[]; listKey: string }) {
  const [search, setSearch] = useState('');
  const names = domains.flatMap((domain) => domain.names.map((entry) => ({ ...entry, domainName: domain.name })));
  const found = searchNames(names, search);
  const { pickPage, pagination } = usePages(found.length, `${listKey} ${search}`);
  const [onlyDomain, ...otherDomains] = domains;
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <SearchBox label="Search names, addresses and machines" value={search} onChange={setSearch} />
        <Link to="/domains/point" search={{ domain: otherDomains.length === 0 ? onlyDomain?.name : undefined }}>
          Point a name at a machine
        </Link>
      </div>
      {found.length === 0 ? (
        <Empty description={names.length === 0 ? 'No name points at an address yet' : 'No name fits this search'} />
      ) : (
        <ul aria-label="Names" className="m-0 list-none p-0">
          {pickPage(found).map((entry) => (
            <NameItem key={`${entry.domainName} ${entry.key}`} domainName={entry.domainName} entry={entry} />
          ))}
        </ul>
      )}
      <Pagination {...pagination} className="mt-2" align="end" />
    </>
  );
}
