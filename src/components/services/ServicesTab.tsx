import { useState } from 'react';
import type { ServiceSearch } from './serviceFilters';
import { ServicesView } from './ServicesView';

/** What runs on one machine. */
export function ServicesTab({ machineId }: { machineId: string }) {
  const [search, setSearch] = useState<ServiceSearch>({});
  return <ServicesView machineId={machineId} search={search} onSearch={setSearch} />;
}
