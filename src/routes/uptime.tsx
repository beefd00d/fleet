import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../components/guides/GuideLink';
import { guideLinks } from '../components/guides/guideLinks';
import { UptimeView } from '../components/uptime/UptimeView';
import { uptimeQuery } from '../functions/uptime';

export const Route = createFileRoute('/uptime')({
  loader: ({ context: { queryClient } }) =>
    queryClient.query({ ...uptimeQuery(), staleTime: Infinity }).then(() => undefined),
  component: () => (
    <PageContainer
      title="Uptime"
      content={
        <>
          Checks from your own machines whether your websites and ports respond.{' '}
          <GuideLink to={guideLinks.uptime}>Guide to uptime monitoring</GuideLink>
        </>
      }
    >
      <UptimeView machineId={null} />
    </PageContainer>
  ),
});
