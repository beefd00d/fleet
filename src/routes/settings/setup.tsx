import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../../components/guides/GuideLink';
import { guideLinks } from '../../components/guides/guideLinks';
import { SetupChecklist } from '../../components/setup/SetupChecklist';
import { dokployQuery } from '../../functions/dokploy';
import { heartbeatQuery, porkbunQuery, tailscaleQuery } from '../../functions/integrations';
import { locationsQuery } from '../../functions/locationsQuery';
import { logDeliveryQuery } from '../../functions/logServers';
import { setupQuery } from '../../functions/setup';

export const Route = createFileRoute('/settings/setup')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...setupQuery(), staleTime: 'static' }),
      queryClient.query({ ...locationsQuery(), staleTime: 'static' }),
      queryClient.query({ ...tailscaleQuery(), staleTime: 'static' }),
      queryClient.query({ ...porkbunQuery(), staleTime: 'static' }),
      queryClient.query({ ...dokployQuery(), staleTime: 'static' }),
      queryClient.query({ ...heartbeatQuery(), staleTime: 'static' }),
      queryClient.query({ ...logDeliveryQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer
      title="Setup"
      content={
        <>
          You can skip any part and finish it later.{' '}
          <GuideLink to={guideLinks.firstRun}>Guide for the first-run setup</GuideLink>
        </>
      }
    >
      <SetupChecklist />
    </PageContainer>
  ),
});
