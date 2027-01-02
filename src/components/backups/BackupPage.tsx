import { ProTable, type ProTableProps } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Typography } from 'antd';
import { useState } from 'react';
import { backUpNow, backupsQuery, type fetchBackups } from '../../functions/backups';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';

const bytesPerMegabyte = 1_000_000;

const reasonLabels: Record<string, string> = {
  scheduled: 'Scheduled',
  manual: 'Manual',
  'before-update': 'Before an update',
  'before-go-back': 'Before a rollback',
  'before-restore': 'Before a restore',
  'before-undo': 'Before an interrupted change was undone',
  'from-elsewhere': 'Copied here to be restored',
  damaged: 'Damaged, cannot be restored',
  'before-migration': 'Before a database migration',
};

type ShownBackup = Awaited<ReturnType<typeof fetchBackups>>['backups'][number];

const tableProperties: ProTableProps<ShownBackup, Record<string, unknown>> = {
  rowKey: 'name',
  search: false,
  options: false,
  pagination: false,
  cardBordered: true,
  scroll: { x: 'max-content' },
  columns: [
    { title: 'Created', dataIndex: 'madeAt' },
    { title: 'Reason', dataIndex: 'reason', renderText: (reason: string) => reasonLabels[reason] ?? reason },
    {
      title: 'Size',
      dataIndex: 'sizeBytes',
      renderText: (size: number) => `${(size / bytesPerMegabyte).toFixed(1)} MB`,
    },
    { title: 'File', dataIndex: 'name' },
  ],
};

export function BackupPage() {
  const { data } = useSuspenseQuery(backupsQuery());
  const runChange = useChange();
  const [isBusy, setIsBusy] = useState(false);
  const backUp = async () => {
    setIsBusy(true);
    await runChange(() => backUpNow(), 'Backup created');
    setIsBusy(false);
  };
  return (
    <div className="flex max-w-settings flex-col gap-4">
      {data.hasLastRunFailed && (
        <Alert type="error" showIcon title="The last scheduled backup failed. The reason is in Fleet's log." />
      )}
      <ProTable<ShownBackup>
        {...tableProperties}
        headerTitle="Backups of Fleet's database"
        dataSource={data.backups}
        toolBarRender={() => [
          <Button key="now" type="primary" loading={isBusy} onClick={() => void backUp()}>
            Back up now
          </Button>,
        ]}
      />
      <Typography.Paragraph type="secondary">
        Scheduled backups: {data.schedule}. The time is set in <Link to="/settings/schedules">Schedules</Link>. Each
        backup is kept for 14 days. They are on the same disk as Fleet, in <code>/var/lib/fleet/app/data/backups</code>.
        To restore one, run <code>sudo fleet restore &lt;file&gt;</code> on the Fleet host.{' '}
        <GuideLink to={guideLinks.restore}>Backups and restore</GuideLink>
      </Typography.Paragraph>
      {data.pulse && <PulseBackups pulse={data.pulse} />}
    </div>
  );
}

function PulseBackups({ pulse }: { pulse: NonNullable<Awaited<ReturnType<typeof fetchBackups>>['pulse']> }) {
  return (
    <>
      {pulse.isRunning && (
        <Alert type="info" showIcon title="Pulse is being backed up. It is unavailable for a few seconds." />
      )}
      {!pulse.isRunning && pulse.problem && <Alert type="warning" showIcon title={pulse.problem} />}
      <ProTable<ShownBackup> {...tableProperties} headerTitle="Backups of Pulse" dataSource={pulse.backups} />
      <Typography.Paragraph type="secondary">
        Created after a scheduled backup of Fleet, at most twice a day, and with <b>Back up now</b>, at most 6 times a
        day and once every 10 minutes. Pulse is stopped briefly each time. They contain the history, settings and
        secrets of Pulse, are stored in <code>/var/lib/fleet/pulse-backups</code>, and only root can read them. Each
        backup is kept for 14 days. To restore one, run <code>sudo fleet restore &lt;file&gt;</code> on the Fleet host.
      </Typography.Paragraph>
    </>
  );
}
