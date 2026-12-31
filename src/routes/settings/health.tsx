import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { HealthLimitsForm } from '../../components/machines/HealthLimitsForm';
import { healthLimitsQuery } from '../../functions/monitoring';

export const Route = createFileRoute('/settings/health')({
  loader: ({ context }) => context.queryClient.query({ ...healthLimitsQuery(), staleTime: 'static' }),
  component: () => (
    <PageContainer title="Health limits" content="From where on a machine has the status Warning.">
      <HealthLimitsForm />
    </PageContainer>
  ),
});
