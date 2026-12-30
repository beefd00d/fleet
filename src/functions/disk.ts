import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { readDiskState } from '../server/disk';
import { getWebSettings } from '../server/settings';
import { noInputSchema } from '../shared';

const refreshMilliseconds = 60_000;

export const fetchDiskState = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readDiskState(getWebSettings().FLEET_DATA_DIRECTORY));

export const diskStateQuery = () =>
  queryOptions({ queryKey: ['diskState'], queryFn: () => fetchDiskState(), refetchInterval: refreshMilliseconds });
