import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { getDatabase } from '../server/database';
import { listServices } from '../server/services/listServices';
import { getWebSettings } from '../server/settings';
import { idSchema } from '../shared';
import { refreshMilliseconds } from './monitoring';

/** While Fleet looks at the machine, so that the result shows by itself. */
const refreshWhileChecking = 3000;

export const fetchServices = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ machineId: idSchema.nullable() }))
  .handler(({ data }) => listServices(getDatabase(), getWebSettings(), data.machineId));

/** What runs on all machines, or on one. */
export const servicesQuery = (machineId: string | null = null) =>
  queryOptions({
    queryKey: ['services', machineId],
    queryFn: () => fetchServices({ data: { machineId } }),
    refetchInterval: ({ state }) => (state.data?.isChecking ? refreshWhileChecking : refreshMilliseconds),
  });
