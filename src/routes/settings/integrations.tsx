import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { DokployCard } from '../../components/dokploy/DokployForm';
import { HeartbeatCard } from '../../components/integrations/HeartbeatForm';
import { PorkbunCard } from '../../components/integrations/PorkbunForm';
import { PulseCard } from '../../components/integrations/PulseForm';
import { TailscaleCard } from '../../components/integrations/TailscaleForm';
import { LogServersCard } from '../../components/logServers/LogServers';
import { dokployQuery } from '../../functions/dokploy';
import { heartbeatQuery, porkbunQuery, tailscaleQuery } from '../../functions/integrations';
import { logDeliveryQuery } from '../../functions/logServers';
import { serviceHealthQuery } from '../../functions/monitoring';
import { pulseQuery } from '../../functions/pulse';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...tailscaleQuery(), staleTime: 'static' }),
      queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
      queryClient.query({ ...dokployQuery(), staleTime: 'static' }),
      queryClient.query({ ...heartbeatQuery(), staleTime: 'static' }),
      queryClient.query({ ...logDeliveryQuery(), staleTime: 'static' }),
      queryClient.query({ ...pulseQuery(), staleTime: 'static' }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer title="Integrations">
      <div className="flex flex-col gap-4">
        <TailscaleCard />
        <PorkbunCard />
        <DokployCard />
        <PulseCard />
        <HeartbeatCard />
        <LogServersCard />
      </div>
    </PageContainer>
  ),
});
