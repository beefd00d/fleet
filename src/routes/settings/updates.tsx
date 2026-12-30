import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../../components/guides/GuideLink';
import { guideLinks } from '../../components/guides/guideLinks';
import { UpdatePage } from '../../components/updates/UpdatePage';
import { updateStateQuery } from '../../functions/updates';

export const Route = createFileRoute('/settings/updates')({
  loader: ({ context }) => context.queryClient.query({ ...updateStateQuery(), staleTime: 'static' }),
  component: Updates,
});

function Updates() {
  const { data: state } = useSuspenseQuery(updateStateQuery());
  return (
    <PageContainer
      title="Updates"
      content={<GuideLink to={guideLinks.updating}>Read the guide for updating</GuideLink>}
    >
      <UpdatePage state={state} />
    </PageContainer>
  );
}
