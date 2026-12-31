import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert } from 'antd';
import { offTasksQuery } from '../../functions/schedules';

/** Stays as long as a task is off that protects the machines or Fleet. */
export function OffNotice() {
  const { data: tasks } = useSuspenseQuery(offTasksQuery());
  if (tasks.length === 0) return null;
  return (
    <Alert
      className="mb-4"
      type="warning"
      showIcon
      title="Something important is switched off"
      description={
        <ul className="m-0 list-none p-0">
          {tasks.map(({ taskKey, title, warning, machine }) => (
            <li key={`${taskKey} ${machine?.id}`}>
              {machine ? (
                <Link to="/machines/$machineId" params={{ machineId: machine.id }} search={{ tab: 'schedules' }}>
                  {title} on {machine.name ?? 'a machine'}
                </Link>
              ) : (
                <Link to="/settings/schedules">{title}</Link>
              )}
              : {warning}.
            </li>
          ))}
        </ul>
      }
    />
  );
}
