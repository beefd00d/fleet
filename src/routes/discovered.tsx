import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { DiscoveredPage } from '../components/discovered/DiscoveredPage';
import { discoveredQuery, serviceHealthQuery } from '../functions/monitoring';

export const Route = createFileRoute('/discovered')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...discoveredQuery(), staleTime: Infinity }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: Infinity }),
    ]),
  component: () => (
    <PageContainer
      title="Discovered"
      content="Devices that are in an external service but not in Fleet. Fleet never adds a device automatically."
    >
      <DiscoveredPage />
    </PageContainer>
  ),
});
