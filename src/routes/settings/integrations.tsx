import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { DokployCard } from '../../components/dokploy/DokployForm';
import { HeartbeatCard } from '../../components/integrations/HeartbeatForm';
import { PorkbunCard } from '../../components/integrations/PorkbunForm';
import { PulseCard } from '../../components/integrations/PulseForm';
import { TailscaleCard } from '../../components/integrations/TailscaleForm';
import { LocationLookupCard } from '../../components/locationLookup/LocationLookup';
import { LogServersCard } from '../../components/logServers/LogServers';
import { dokployQuery } from '../../functions/dokploy';
import {
  heartbeatQuery,
  iplocateQuery,
  maxmindQuery,
  porkbunQuery,
  tailscaleQuery,
} from '../../functions/integrations';
import { logDeliveryQuery } from '../../functions/logServers';
import { serviceHealthQuery } from '../../functions/monitoring';
import { pulseQuery } from '../../functions/pulse';

export const Route = createFileRoute('/settings/integrations')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...tailscaleQuery(), staleTime: Infinity }),
      queryClient.query({ ...porkbunQuery(), staleTime: Infinity }),
      queryClient.query({ ...dokployQuery(), staleTime: Infinity }),
      queryClient.query({ ...heartbeatQuery(), staleTime: Infinity }),
      queryClient.query({ ...iplocateQuery(), staleTime: Infinity }),
      queryClient.query({ ...maxmindQuery(), staleTime: Infinity }),
      queryClient.query({ ...logDeliveryQuery(), staleTime: Infinity }),
      queryClient.query({ ...pulseQuery(), staleTime: Infinity }),
      queryClient.query({ ...serviceHealthQuery(), staleTime: Infinity }),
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
        <LocationLookupCard />
      </div>
    </PageContainer>
  ),
});
