import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { BackupPage } from '../../components/backups/BackupPage';
import { backupsQuery } from '../../functions/backups';

export const Route = createFileRoute('/settings/backups')({
  loader: ({ context }) => context.queryClient.query({ ...backupsQuery(), staleTime: Infinity }),
  component: () => (
    <PageContainer title="Backups">
      <BackupPage />
    </PageContainer>
  ),
});
