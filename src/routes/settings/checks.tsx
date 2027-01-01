import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { OutsideMachine } from '../../components/checks/OutsideMachine';
import { outsideMachineQuery } from '../../functions/checks';

export const Route = createFileRoute('/settings/checks')({
  loader: ({ context: { queryClient } }) => queryClient.query({ ...outsideMachineQuery(), staleTime: Infinity }),
  component: () => (
    <PageContainer title="Checks">
      <OutsideMachine />
    </PageContainer>
  ),
});
