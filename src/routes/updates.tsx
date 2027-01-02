import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute, Link } from '@tanstack/react-router';
import { UpdatesPage } from '../components/machineUpdates/UpdatesPage';
import { updatesSearchSchema } from '../components/machineUpdates/updatesSearch';
import { allMachineUpdatesQuery } from '../functions/machineUpdates';

export const Route = createFileRoute('/updates')({
  validateSearch: updatesSearchSchema,
  loader: ({ context: { queryClient } }) =>
    queryClient.query({ ...allMachineUpdatesQuery(), staleTime: Infinity }).then(() => undefined),
  component: Updates,
});

function Updates() {
  const { show } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <PageContainer
      title="Updates"
      content={
        <>
          Operating system updates for your machines. Select machines to install them on, or open a single machine. New
          versions of Fleet itself are in <Link to="/settings/updates">Settings &gt; Updates</Link>.
        </>
      }
    >
      <UpdatesPage
        show={show}
        onShow={(chosen) => void navigate({ search: { show: chosen }, replace: true, resetScroll: false })}
      />
    </PageContainer>
  );
}
