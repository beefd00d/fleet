import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { UpdatePage } from '../../components/updates/UpdatePage';
import { updateStateQuery } from '../../functions/updates';

export const Route = createFileRoute('/settings/updates')({
  loader: ({ context }) => context.queryClient.query({ ...updateStateQuery(), staleTime: 'static' }),
  component: Updates,
});

function Updates() {
  const { data: state } = useSuspenseQuery(updateStateQuery());
  return (
    <PageContainer title="Updates">
      <UpdatePage state={state} />
    </PageContainer>
  );
}
