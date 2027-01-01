import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import { machineSearchSchema } from '../components/machines/machineFilters';
import { MachineTable } from '../components/machines/MachineTable';
import { OldDataNotice } from '../components/machines/OldDataNotice';
import { SummaryStrip } from '../components/machines/SummaryStrip';
import { UpdatesCount } from '../components/machineUpdates/UpdatesCount';
import { OffNotice } from '../components/schedules/OffNotice';
import { UpdateNotice } from '../components/updates/UpdateNotice';
import { machinesQuery } from '../functions/machines';
import { offTasksQuery } from '../functions/schedules';
import { serviceHealthQuery } from '../functions/monitoring';
import { setupProgressQuery } from '../functions/setup';
import { updateStateQuery } from '../functions/updates';

export const Route = createFileRoute('/')({
  validateSearch: machineSearchSchema,
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...machinesQuery(), staleTime: Infinity }),
      queryClient.query({ ...setupProgressQuery(), staleTime: Infinity }),
      queryClient.query({ ...updateStateQuery(), staleTime: Infinity }),
      queryClient.query({ ...offTasksQuery(), staleTime: Infinity }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: Infinity }),
    ]),
  component: Dashboard,
});

function Dashboard() {
  const { data: machines } = useSuspenseQuery(machinesQuery());
  const { data: progress } = useSuspenseQuery(setupProgressQuery());
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <>
      <UpdateNotice />
      <OffNotice />
      {progress.some(({ status }) => status === 'open') && (
        <Alert
          type="info"
          showIcon
          className="mb-4"
          title="The setup is not finished"
          action={<Link to="/settings/setup">Continue</Link>}
        />
      )}
      <OldDataNotice />
      <SummaryStrip machines={machines} />
      <UpdatesCount machines={machines} />
      <MachineTable
        machines={machines}
        search={search}
        onSearch={(chosen) => void navigate({ search: chosen, replace: true, resetScroll: false })}
      />
    </>
  );
}
