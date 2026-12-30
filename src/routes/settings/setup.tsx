import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { SetupChecklist } from '../../components/setup/SetupChecklist';
import { porkbunQuery, tailscaleQuery } from '../../functions/integrations';
import { locationsQuery } from '../../functions/locationsQuery';
import { setupQuery } from '../../functions/setup';

export const Route = createFileRoute('/settings/setup')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...setupQuery(), staleTime: 'static' }),
      queryClient.query({ ...locationsQuery(), staleTime: 'static' }),
      queryClient.query({ ...tailscaleQuery(), staleTime: 'static' }),
      queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer title="Setup" content="You can skip any part and finish it later.">
      <SetupChecklist />
    </PageContainer>
  ),
});
