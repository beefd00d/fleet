import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { DiscoveredPage } from '../components/discovered/DiscoveredPage';
import { discoveredQuery, serviceHealthQuery } from '../functions/monitoring';

export const Route = createFileRoute('/discovered')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...discoveredQuery(), staleTime: 'static' }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer
      title="Discovered"
      content="Devices that an outside service knows and Fleet does not. Fleet never adds one by itself."
    >
      <DiscoveredPage />
    </PageContainer>
  ),
});
