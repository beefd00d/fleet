import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { Card } from 'antd';
import { PorkbunForm } from '../../components/integrations/PorkbunForm';
import { porkbunQuery } from '../../functions/integrations';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context }) => context.queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
  component: () => (
    <PageContainer title="Integrations">
      <Card title="Porkbun" className="max-w-3xl">
        <PorkbunForm />
      </Card>
    </PageContainer>
  ),
});
