import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import { machineSearchSchema } from '../components/machines/machineFilters';
import { MachineTable } from '../components/machines/MachineTable';
import { SummaryStrip } from '../components/machines/SummaryStrip';
import { UpdateNotice } from '../components/updates/UpdateNotice';
import { machinesQuery } from '../functions/machines';
import { setupProgressQuery } from '../functions/setup';
import { updateStateQuery } from '../functions/updates';

export const Route = createFileRoute('/')({
  validateSearch: machineSearchSchema,
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...machinesQuery(), staleTime: 'static' }),
      queryClient.query({ ...setupProgressQuery(), staleTime: 'static' }),
      queryClient.query({ ...updateStateQuery(), staleTime: 'static' }),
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
      {progress.some(({ status }) => status === 'open') && (
        <Alert
          type="info"
          showIcon
          className="mb-4"
          title="The first-run setup is not finished"
          action={<Link to="/setup">Continue</Link>}
        />
      )}
      <SummaryStrip machines={machines} />
      <MachineTable
        machines={machines}
        search={search}
        onSearch={(chosen) => void navigate({ search: chosen, replace: true, resetScroll: false })}
      />
    </>
  );
}
