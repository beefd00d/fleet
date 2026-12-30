import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { Card } from 'antd';
import { PorkbunForm } from '../../components/integrations/PorkbunForm';
import { TailscaleForm } from '../../components/integrations/TailscaleForm';
import { porkbunQuery, tailscaleQuery } from '../../functions/integrations';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...tailscaleQuery(), staleTime: 'static' }),
      queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer title="Integrations">
      <div className="flex max-w-3xl flex-col gap-4">
        <Card title="Tailscale" data-testid="tailscale">
          <TailscaleForm />
        </Card>
        <Card title="Porkbun" data-testid="porkbun">
          <PorkbunForm />
        </Card>
      </div>
    </PageContainer>
  ),
});
