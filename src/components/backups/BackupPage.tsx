import { ProTable } from '@ant-design/pro-components';
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Typography } from 'antd';
import { backUpNow, backupsQuery } from '../../functions/backups';
import type { Backup } from '../../server/backups/backups';
import { formatMoment } from '../formatMoment';

const bytesPerMegabyte = 1_000_000;

const reasonLabels: Record<string, string> = {
  scheduled: 'Every night',
  manual: 'By hand',
  'before-update': 'Before an update',
  'before-go-back': 'Before going back',
  'before-restore': 'Before a restore',
  'before-migration': 'Before a change of the tables',
};

export function BackupPage() {
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(backupsQuery());
  const backup = useMutation({
    mutationFn: () => backUpNow(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: backupsQuery().queryKey }),
  });
  return (
    <div className="flex max-w-3xl flex-col gap-4">
      {data.hasLastRunFailed && (
        <Alert type="error" showIcon title="The last nightly backup failed. The reason is in Fleet's log." />
      )}
      {backup.isError && <Alert type="error" showIcon title="The backup failed. The reason is in Fleet's log." />}
      <ProTable<Backup>
        headerTitle="Backups of Fleet's database"
        rowKey="name"
        search={false}
        options={false}
        pagination={false}
        cardBordered
        scroll={{ x: 'max-content' }}
        dataSource={data.backups}
        toolBarRender={() => [
          <Button key="now" type="primary" loading={backup.isPending} onClick={() => backup.mutate()}>
            Back up now
          </Button>,
        ]}
        columns={[
          { title: 'Made', dataIndex: 'createdAt', renderText: (moment: string) => formatMoment(moment) },
          { title: 'Reason', dataIndex: 'reason', renderText: (reason: string) => reasonLabels[reason] ?? reason },
          {
            title: 'Size',
            dataIndex: 'sizeBytes',
            renderText: (size: number) => `${(size / bytesPerMegabyte).toFixed(1)} MB`,
          },
          { title: 'File', dataIndex: 'name' },
        ]}
      />
      <Typography.Paragraph type="secondary">
        One is made every night, and each is kept for 14 days. They are on the same disk as Fleet, in{' '}
        <code>/var/lib/fleet/app/data/backups</code>. To go back to one, run{' '}
        <code>sudo fleet restore &lt;file&gt;</code> on this machine.
      </Typography.Paragraph>
    </div>
  );
}
