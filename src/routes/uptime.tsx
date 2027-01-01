import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../components/guides/GuideLink';
import { guideLinks } from '../components/guides/guideLinks';
import { UptimeView } from '../components/uptime/UptimeView';
import { uptimeQuery } from '../functions/uptime';

export const Route = createFileRoute('/uptime')({
  loader: ({ context: { queryClient } }) =>
    queryClient.query({ ...uptimeQuery(), staleTime: 'static' }).then(() => undefined),
  component: () => (
    <PageContainer
      title="Uptime"
      content={
        <>
          Whether your websites and ports answer, checked from your own machines.{' '}
          <GuideLink to={guideLinks.uptime}>Guide for uptime monitoring</GuideLink>
        </>
      }
    >
      <UptimeView machineId={null} />
    </PageContainer>
  ),
});
