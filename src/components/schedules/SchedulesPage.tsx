import { useSuspenseQuery } from '@tanstack/react-query';
import { Typography } from 'antd';
import { schedulesQuery } from '../../functions/schedules';
import { OffNotice } from './OffNotice';
import { ScheduleList } from './ScheduleList';
import { TimezoneLine } from './TimezoneLine';

/** Everything that Fleet does by itself, and when. */
export function SchedulesPage() {
  const {
    data: { schedules, timezone },
  } = useSuspenseQuery(schedulesQuery());
  return (
    <div className="max-w-settings">
      <OffNotice />
      <TimezoneLine timezone={timezone} />
      <Typography.Paragraph type="secondary" className="mt-2">
        Changes take effect immediately. A machine can have its own schedule, set on its Schedules tab.
      </Typography.Paragraph>
      <ScheduleList schedules={schedules} />
    </div>
  );
}
