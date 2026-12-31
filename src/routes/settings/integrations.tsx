import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { PorkbunCard } from '../../components/integrations/PorkbunForm';
import { PulseCard } from '../../components/integrations/PulseForm';
import { TailscaleCard } from '../../components/integrations/TailscaleForm';
import { porkbunQuery, tailscaleQuery } from '../../functions/integrations';
import { serviceHealthQuery } from '../../functions/monitoring';
import { pulseQuery } from '../../functions/pulse';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...tailscaleQuery(), staleTime: 'static' }),
      queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
      queryClient.query({ ...pulseQuery(), staleTime: 'static' }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer title="Integrations">
      <div className="flex flex-col gap-4">
        <TailscaleCard />
        <PorkbunCard />
        <PulseCard />
      </div>
    </PageContainer>
  ),
});
