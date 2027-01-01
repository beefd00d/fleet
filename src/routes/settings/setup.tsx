import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../../components/guides/GuideLink';
import { guideLinks } from '../../components/guides/guideLinks';
import { SetupChecklist } from '../../components/setup/SetupChecklist';
import { dokployQuery } from '../../functions/dokploy';
import {
  heartbeatQuery,
  iplocateQuery,
  maxmindQuery,
  porkbunQuery,
  tailscaleQuery,
} from '../../functions/integrations';
import { locationsQuery } from '../../functions/locationsQuery';
import { logDeliveryQuery } from '../../functions/logServers';
import { setupQuery } from '../../functions/setup';

export const Route = createFileRoute('/settings/setup')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...setupQuery(), staleTime: Infinity }),
      queryClient.query({ ...locationsQuery(), staleTime: Infinity }),
      queryClient.query({ ...tailscaleQuery(), staleTime: Infinity }),
      queryClient.query({ ...porkbunQuery(), staleTime: Infinity }),
      queryClient.query({ ...dokployQuery(), staleTime: Infinity }),
      queryClient.query({ ...heartbeatQuery(), staleTime: Infinity }),
      queryClient.query({ ...iplocateQuery(), staleTime: Infinity }),
      queryClient.query({ ...maxmindQuery(), staleTime: Infinity }),
      queryClient.query({ ...logDeliveryQuery(), staleTime: Infinity }),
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
