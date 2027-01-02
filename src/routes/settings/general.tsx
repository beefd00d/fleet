import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GeneralPage } from '../../components/general/GeneralPage';
import { generalSettingsQuery } from '../../functions/general';

export const Route = createFileRoute('/settings/general')({
  loader: ({ context: { queryClient } }) => queryClient.query({ ...generalSettingsQuery(), staleTime: Infinity }),
  component: () => (
    <PageContainer title="General">
      <GeneralPage />
    </PageContainer>
  ),
});
