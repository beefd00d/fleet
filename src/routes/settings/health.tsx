import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { HealthLimitsForm } from '../../components/machines/HealthLimitsForm';
import { healthLimitsQuery } from '../../functions/monitoring';

export const Route = createFileRoute('/settings/health')({
  loader: ({ context }) => context.queryClient.query({ ...healthLimitsQuery(), staleTime: Infinity }),
  component: () => (
    <PageContainer title="Health limits" content="The limits at which a machine gets the Warning status.">
      <HealthLimitsForm />
    </PageContainer>
  ),
});
