import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { CentralMachinePage } from '../components/machines/CentralMachineForm';
import { fleetHostQuery } from '../functions/fleetHost';
import { locationsQuery } from '../functions/locationsQuery';

export const Route = createFileRoute('/machines/fleet-host')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...fleetHostQuery(), staleTime: Infinity }),
      queryClient.query({ ...locationsQuery(), staleTime: Infinity }),
    ]),
  component: () => (
    <PageContainer title="Register the Fleet host">
      <CentralMachinePage />
    </PageContainer>
  ),
});
