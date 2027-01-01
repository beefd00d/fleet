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
  scheduled: 'On schedule',
  manual: 'By hand',
  'before-update': 'Before an update',
  'before-go-back': 'Before going back',
  'before-restore': 'Before a restore',
  'before-undo': 'Before a change that was cut off was undone',
  'from-elsewhere': 'Copied here to restore it',
  damaged: 'Damaged, cannot be restored',
  'before-migration': 'Before a change of the tables',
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
    { title: 'Made', dataIndex: 'madeAt' },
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
    await runChange(() => backUpNow(), 'The backup is made');
    setIsBusy(false);
  };
  return (
    <div className="flex max-w-settings flex-col gap-4">
      {data.hasLastRunFailed && (
        <Alert type="error" showIcon title="The last backup on schedule failed. The reason is in Fleet's log." />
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
        Backups on schedule: {data.schedule}. <Link to="/settings/schedules">Schedules</Link> has the time. Each backup
        is kept for 14 days. They are on the same disk as Fleet, in <code>/var/lib/fleet/app/data/backups</code>. To go
        back to one, run <code>sudo fleet restore &lt;file&gt;</code> on this machine.{' '}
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
        <Alert type="info" showIcon title="A backup of Pulse is being made. Pulse is away for some seconds." />
      )}
      {!pulse.isRunning && pulse.problem && <Alert type="warning" showIcon title={pulse.problem} />}
      <ProTable<ShownBackup> {...tableProperties} headerTitle="Backups of Pulse" dataSource={pulse.backups} />
      <Typography.Paragraph type="secondary">
        Made after a backup of Fleet on schedule, at most twice a day, and with <b>Back up now</b>, at most 6 times a
        day and once in 10 minutes. Pulse is stopped for a moment each time. They hold the history, settings and secrets
        of Pulse, and only root can read them, in <code>/var/lib/fleet/pulse-backups</code>. Each is kept for 14 days.
        To go back to one, run <code>sudo fleet restore &lt;file&gt;</code> on this machine.
      </Typography.Paragraph>
    </>
  );
}
