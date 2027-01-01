import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { serviceSearchSchema } from '../components/services/serviceFilters';
import { ServicesView } from '../components/services/ServicesView';
import { servicesQuery } from '../functions/services';

export const Route = createFileRoute('/services')({
  validateSearch: serviceSearchSchema,
  loader: ({ context: { queryClient } }) =>
    queryClient.query({ ...servicesQuery(), staleTime: Infinity }).then(() => undefined),
  component: Services,
});

function Services() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <PageContainer
      title="Services"
      content="What runs on your machines: the services of Dokploy, the apps of TrueNAS, and containers that nothing manages."
    >
      <ServicesView
        machineId={null}
        search={search}
        onSearch={(chosen) => void navigate({ search: chosen, replace: true, resetScroll: false })}
      />
    </PageContainer>
  );
}
