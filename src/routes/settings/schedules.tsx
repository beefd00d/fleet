import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { SchedulesPage } from '../../components/schedules/SchedulesPage';
import { offTasksQuery, schedulesQuery } from '../../functions/schedules';

export const Route = createFileRoute('/settings/schedules')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...schedulesQuery(), staleTime: 'static' }),
      queryClient.query({ ...offTasksQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer title="Schedules">
      <SchedulesPage />
    </PageContainer>
  ),
});
