import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, notFound } from '@tanstack/react-router';
import { MachinePage } from '../components/machines/MachinePage';
import { rolesQuery, suggestionsQuery } from '../functions/catalog';
import { machineAccessQuery, machineJobsQuery } from '../functions/jobs';
import { locationsQuery } from '../functions/locationsQuery';
import { machineEventsQuery, machineQuery } from '../functions/machines';
import { publicSshQuery } from '../functions/publicSsh';
import { idSchema } from '../shared';

export const Route = createFileRoute('/machines/$machineId')({
  loader: async ({ context: { queryClient }, params: { machineId } }) => {
    if (!idSchema.safeParse(machineId).success) throw notFound();
    const [machine] = await Promise.all([
      queryClient.query({ ...machineQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...machineEventsQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...machineJobsQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...machineAccessQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...publicSshQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...rolesQuery(), staleTime: 'static' }),
      queryClient.query({ ...suggestionsQuery(), staleTime: 'static' }),
      queryClient.query({ ...locationsQuery(), staleTime: 'static' }),
    ]);
    if (!machine) throw notFound();
  },
  component: Machine,
});

function Machine() {
  const { machineId } = Route.useParams();
  const { data: machine } = useSuspenseQuery(machineQuery(machineId));
  const { data: events } = useSuspenseQuery(machineEventsQuery(machineId));
  const { data: jobs } = useSuspenseQuery(machineJobsQuery(machineId));
  // Gone for a moment after its order was cancelled, until the dashboard opens.
  return machine && <MachinePage machine={machine} events={events} jobs={jobs} />;
}
