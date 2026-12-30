import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { previewMachineNames } from '../server/dns/machineNames';
import { getWebSettings } from '../server/settings';
import { previewNamesSchema } from '../shared';
import { machinesKey } from './machines';

/** Asks the DNS provider, so it can take seconds. Never wait for it before a page is shown. */
export const fetchNamesPreview = createServerFn({ method: 'GET' })
  .validator(previewNamesSchema)
  .handler(({ data }) => previewMachineNames(getDatabase(), getWebSettings(), data));

export const namesPreviewQuery = (machineId: string, newIdentifier: string | null) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'names-preview', newIdentifier],
    queryFn: () => fetchNamesPreview({ data: { machineId, newIdentifier } }),
    // An answer from before says nothing about what is there now, so each screen that opens asks again.
    gcTime: 0,
    // `useChange` waits until everything else is loaded again, and would wait for the provider too.
    staleTime: 'static',
  });
