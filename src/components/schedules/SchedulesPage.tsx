import { useSuspenseQuery } from '@tanstack/react-query';
import { Typography } from 'antd';
import { schedulesQuery } from '../../functions/schedules';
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
      <Typography.Paragraph type="secondary">
        All times are in {timezone}. A change works at once. A machine can have a schedule of its own, on its page under
        Schedules.
      </Typography.Paragraph>
      <ScheduleList schedules={schedules} />
    </div>
  );
}
