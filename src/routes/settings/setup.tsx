import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../../components/guides/GuideLink';
import { guideLinks } from '../../components/guides/guideLinks';
import { SetupChecklist } from '../../components/setup/SetupChecklist';
import { heartbeatQuery, porkbunQuery, tailscaleQuery } from '../../functions/integrations';
import { locationsQuery } from '../../functions/locationsQuery';
import { setupQuery } from '../../functions/setup';

export const Route = createFileRoute('/settings/setup')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...setupQuery(), staleTime: Infinity }),
      queryClient.query({ ...locationsQuery(), staleTime: Infinity }),
      queryClient.query({ ...tailscaleQuery(), staleTime: Infinity }),
      queryClient.query({ ...porkbunQuery(), staleTime: Infinity }),
      queryClient.query({ ...heartbeatQuery(), staleTime: Infinity }),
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
