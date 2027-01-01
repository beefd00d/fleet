import { useSuspenseQuery } from '@tanstack/react-query';
import { Typography } from 'antd';
import { schedulesQuery } from '../../functions/schedules';
import { OffNotice } from './OffNotice';
import { ScheduleList } from './ScheduleList';
import { TimezoneCard } from './TimezoneCard';

/** Everything that Fleet does by itself, and when. */
export function SchedulesPage() {
  const {
    data: { schedules, timezone },
  } = useSuspenseQuery(schedulesQuery());
  return (
    <div className="max-w-settings">
      <OffNotice />
      <TimezoneCard timezone={timezone} />
      <Typography.Paragraph type="secondary" className="mt-4">
        A change works at once. A machine can have a schedule of its own, on its page under Schedules.
      </Typography.Paragraph>
      <ScheduleList schedules={schedules} />
    </div>
  );
}
