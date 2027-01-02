import { Link } from '@tanstack/react-router';
import { Button, Card, Popconfirm, Tag } from 'antd';
import { useState, type ReactNode } from 'react';
import { resetTaskSchedule, startTaskNow } from '../../functions/schedules';
import type { ShownSchedule } from '../../server/schedules/listSchedules';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { scheduleLinkOf } from '../guides/guideLinks';
import { RunList, ScheduleForm } from './ScheduleForm';

/** One card for each schedule. They fit on a phone as they are. */
export function ScheduleList({ schedules }: { schedules: ShownSchedule[] }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = schedules.find(({ taskKey }) => taskKey === openKey);
  return (
    <>
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Schedules">
        {schedules.map((schedule) => (
          <li key={schedule.taskKey} aria-label={`${schedule.title}, ${stateOf(schedule)}`}>
            <ScheduleCard schedule={schedule} onChange={() => setOpenKey(schedule.taskKey)} />
          </li>
        ))}
      </ul>
      {open && <ScheduleForm schedule={open} onClose={() => setOpenKey(null)} />}
    </>
  );
}

const stateOf = ({ enabled, notHere }: ShownSchedule) => {
  if (notHere !== null) return 'Not on this machine';
  return enabled ? 'On' : 'Off';
};

/** Of the schedule that the card is about: the default, or that of the machine. */
function StateTag({ schedule }: { schedule: ShownSchedule }) {
  const { enabled, notHere, offWarning } = schedule;
  const colorWhenOff = offWarning === null || notHere !== null ? 'default' : 'warning';
  return (
    <Tag className="me-0 shrink-0" color={enabled && notHere === null ? 'success' : colorWhenOff}>
      {stateOf(schedule)}
    </Tag>
  );
}

function ScheduleCard({ schedule, onChange }: { schedule: ShownSchedule; onChange: () => void }) {
  const { taskKey, machineId, title, enabled, description, usual, lastRun, nextRuns, isWaiting } = schedule;
  const { isKeptByMachine, needsWindow, applyProblem, ownMachines, isForAll, notHere } = schedule;
  const change = useChange();
  const data = { taskKey, machineId };
  return (
    <Card
      size="small"
      data-testid={`schedule-${taskKey}`}
      title={
        <div className="flex items-center gap-2 whitespace-normal">
          <span>{title}</span>
          <StateTag schedule={schedule} />
          <GuideLink to={scheduleLinkOf(taskKey)} iconLabel={`About ${title}`} />
        </div>
      }
      extra={usual !== null && <Tag className="me-0">{machineId === null ? 'Changed' : 'Own schedule'}</Tag>}
    >
      {notHere !== null ? (
        <LinkedText text={notHere} />
      ) : (
        <div className="grid gap-3 md:grid-cols-3">
          <Part label={isForAll ? 'Default for machines' : 'Schedule'}>
            <div className={enabled ? undefined : 'text-text-secondary'}>{description}</div>
            {ownMachines.length > 0 && (
              <div>
                Own schedule:{' '}
                {ownMachines.map(({ id, name }, index) => (
                  <span key={id}>
                    {index > 0 && ', '}
                    <Link to="/machines/$machineId" params={{ machineId: id }} search={{ tab: 'schedules' }}>
                      {name ?? 'a machine'}
                    </Link>
                  </span>
                ))}
              </div>
            )}
            {applyProblem && (
              <div className="text-error">
                <LinkedText text={applyProblem} />
              </div>
            )}
          </Part>
          {!isKeptByMachine && (
            <>
              <Part label="Last run">
                {lastRun ? (
                  <>
                    <div>{lastRun.at}</div>
                    <div className={`break-words ${lastRun.hasFailed ? 'text-error' : ''}`}>
                      <LinkedText text={lastRun.result} />
                    </div>
                  </>
                ) : (
                  'Never'
                )}
              </Part>
              <Part label="Next runs">
                {isWaiting && <div>As soon as possible, because a run was requested</div>}
                {enabled ? <RunList runs={nextRuns} /> : !isWaiting && 'None, because it is off'}
              </Part>
            </>
          )}
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2 empty:hidden">
        {notHere === null && (
          <Button size="small" onClick={onChange}>
            Change
          </Button>
        )}
        {notHere === null && !isKeptByMachine && !needsWindow && (
          <Button
            size="small"
            disabled={isWaiting}
            onClick={() => void change(() => startTaskNow({ data }), 'It starts as soon as possible')}
          >
            Run now
          </Button>
        )}
        {usual !== null && (
          <Popconfirm
            title="Reset to default?"
            description={`The schedule will be: ${usual}`}
            okText="Reset"
            onConfirm={() => void change(() => resetTaskSchedule({ data }), 'Schedule reset to default')}
          >
            <Button size="small">Reset to default</Button>
          </Popconfirm>
        )}
      </div>
    </Card>
  );
}

function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-text-secondary">{label}</div>
      {children}
    </div>
  );
}
