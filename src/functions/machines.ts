import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { listMachines } from '../server/machines/listMachines';
import { noInputSchema } from '../shared';

export const fetchMachines = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listMachines(getDatabase()));

export const machinesQuery = () => queryOptions({ queryKey: ['machines'], queryFn: () => fetchMachines() });
