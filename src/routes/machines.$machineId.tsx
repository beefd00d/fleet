import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, notFound } from '@tanstack/react-router';
import { useNoticedJob } from '../components/jobs/JobFollower';
import { MachinePage } from '../components/machines/MachinePage';
import { machineTabSearchSchema } from '../components/machines/machineTabs';
import { rolesQuery, suggestionsQuery } from '../functions/catalog';
import { benchmarksQuery } from '../functions/benchmarks';
import { machineChecksQuery } from '../functions/checks';
import { outdatedRecordsQuery } from '../functions/domains';
import { isUnfinished, machineAccessQuery, machineJobsQuery } from '../functions/jobs';
import { locationsQuery } from '../functions/locationsQuery';
import { machineUpdatesQuery } from '../functions/machineUpdates';
import { machineEventsQuery, machineQuery } from '../functions/machines';
import { pulseUsageQuery } from '../functions/pulse';
import { publicSshQuery } from '../functions/publicSsh';
import { systemChangesQuery, systemOverviewQuery } from '../functions/system';
import { machineSchedulesQuery } from '../functions/schedules';
import { trueNasQuery } from '../functions/trueNas';
import { idSchema } from '../shared';

export const Route = createFileRoute('/machines/$machineId')({
  validateSearch: machineTabSearchSchema,
  loader: async ({ context: { queryClient }, params: { machineId } }) => {
    if (!idSchema.safeParse(machineId).success) throw notFound();
    const [machine] = await Promise.all([
      queryClient.query({ ...machineQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineEventsQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineChecksQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineJobsQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineAccessQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineUpdatesQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...publicSshQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...pulseUsageQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...trueNasQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...rolesQuery(), staleTime: Infinity }),
      queryClient.query({ ...suggestionsQuery(), staleTime: Infinity }),
      queryClient.query({ ...locationsQuery(), staleTime: Infinity }),
      queryClient.query({ ...outdatedRecordsQuery(), staleTime: Infinity }),
      // The tab says so itself when these fail. The rest of the page must open.
      Promise.allSettled([
        queryClient.query({ ...systemOverviewQuery(machineId), staleTime: Infinity }),
        queryClient.query({ ...systemChangesQuery({ machineId }), staleTime: Infinity }),
        queryClient.query({ ...benchmarksQuery(machineId), staleTime: Infinity }),
      ]),
      queryClient.query({ ...machineSchedulesQuery(machineId), staleTime: Infinity }),
    ]);
    if (!machine) throw notFound();
  },
  component: Machine,
});

function Machine() {
  const { machineId } = Route.useParams();
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();
  const { data: machine } = useSuspenseQuery(machineQuery(machineId));
  const { data: events } = useSuspenseQuery(machineEventsQuery(machineId));
  const { data: jobs } = useSuspenseQuery(machineJobsQuery(machineId));
  const { data: schedules } = useSuspenseQuery(machineSchedulesQuery(machineId));
  useNoticedJob(jobs.some(isUnfinished));
  // Gone for a moment after its order was cancelled, until the dashboard opens.
  return (
    machine && (
      <MachinePage
        machine={machine}
        events={events}
        jobs={jobs}
        schedules={schedules}
        tab={tab}
        onTab={(chosen) => void navigate({ search: { tab: chosen }, replace: true, resetScroll: false })}
      />
    )
  );
}
