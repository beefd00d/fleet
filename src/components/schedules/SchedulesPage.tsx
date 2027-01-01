import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Typography } from 'antd';
import { schedulesQuery } from '../../functions/schedules';
import { describeTimezone } from '../../shared';
import { OffNotice } from './OffNotice';
import { ScheduleList } from './ScheduleList';

/** Everything that Fleet does by itself, and when. */
export function SchedulesPage() {
  const {
    data: { schedules, timezone },
  } = useSuspenseQuery(schedulesQuery());
  return (
    <div className="max-w-settings">
      <OffNotice />
      <Typography.Paragraph className="mb-2">
        The times below are shown in {describeTimezone(timezone)}, as chosen in{' '}
        <Link to="/settings/general">Settings &gt; General</Link>.
      </Typography.Paragraph>
      <Typography.Paragraph type="secondary">
        A change works at once. A machine can have a schedule of its own, on its page under Schedules.
      </Typography.Paragraph>
      <ScheduleList schedules={schedules} />
    </div>
  );
}
