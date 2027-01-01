import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { HeartbeatCard } from '../../components/integrations/HeartbeatForm';
import { PorkbunCard } from '../../components/integrations/PorkbunForm';
import { PulseCard } from '../../components/integrations/PulseForm';
import { TailscaleCard } from '../../components/integrations/TailscaleForm';
import { heartbeatQuery, porkbunQuery, tailscaleQuery } from '../../functions/integrations';
import { serviceHealthQuery } from '../../functions/monitoring';
import { pulseQuery } from '../../functions/pulse';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...tailscaleQuery(), staleTime: Infinity }),
      queryClient.query({ ...porkbunQuery(), staleTime: Infinity }),
      queryClient.query({ ...heartbeatQuery(), staleTime: Infinity }),
      queryClient.query({ ...pulseQuery(), staleTime: Infinity }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: Infinity }),
    ]),
  component: () => (
    <PageContainer title="Integrations">
      <div className="flex flex-col gap-4">
        <TailscaleCard />
        <PorkbunCard />
        <PulseCard />
        <HeartbeatCard />
      </div>
    </PageContainer>
  ),
});
