import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { PorkbunCard } from '../../components/integrations/PorkbunForm';
import { porkbunQuery } from '../../functions/integrations';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context }) => context.queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
  component: () => (
    <PageContainer title="Integrations">
      <PorkbunCard />
    </PageContainer>
  ),
});
