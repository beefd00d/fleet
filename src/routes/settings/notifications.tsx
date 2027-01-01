import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { NotificationsPage } from '../../components/notifications/NotificationsPage';
import { notificationsQuery } from '../../functions/notifications';

export const Route = createFileRoute('/settings/notifications')({
  loader: ({ context: { queryClient } }) => queryClient.query({ ...notificationsQuery(), staleTime: Infinity }),
  component: () => (
    <PageContainer title="Notifications">
      <NotificationsPage />
    </PageContainer>
  ),
});
