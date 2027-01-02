import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Alert, Form, Input, Modal, Select, Switch } from 'antd';
import { useState } from 'react';
import { saveTaskSchedule, schedulePreviewQuery } from '../../functions/schedules';
import type { ShownRun, ShownSchedule } from '../../server/schedules/listSchedules';
import {
  describeDay,
  latestDayOfMonth,
  weekdays,
  type DayOfMonth,
  type ScheduleTarget,
  type Timing,
} from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useChange } from '../common/useChange';
import { useHeldPage } from '../connection/heldPage';
import {
  findDayProblem,
  isCalendarDraft,
  isNewSchedule,
  listRepeatOptions,
  readDraft,
  readTiming,
  type ScheduleDraft,
} from './scheduleDraft';

const longestExpression = 100;
const weekdayOptions = weekdays.map((label, value) => ({ label, value }));
const dayOptions: { value: DayOfMonth; label: string }[] = [
  ...Array.from({ length: latestDayOfMonth }, (_, index) => ({ value: index + 1, label: describeDay(index + 1) })),
  { value: 'last', label: 'Last day' },
];

interface ScheduleFormProps {
  schedule: ShownSchedule;
  onClose: () => void;
}

/** Changes one schedule. It shows the next runs, or why the schedule cannot be, before anything is saved. */
export function ScheduleForm({ schedule, onClose }: ScheduleFormProps) {
  const { taskKey, machineId, title, offWarning, limits, isKeptByMachine, needsWindow } = schedule;
  const [seen] = useState(schedule);
  const [draft, setDraft] = useState(() => readDraft(schedule));
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  useHeldPage();
  const set = (values: Partial<ScheduleDraft>) => setDraft((current) => ({ ...current, ...values }));
  const timing = readTiming(draft);
  const dayProblem = findDayProblem(draft);
  const isInUtc = draft.offsetMinutes !== seen.offsetMinutes;
  const isTurnedOff = !draft.enabled && offWarning !== null;
  const save = async () => {
    // Turning it off must also work while the fields are not complete.
    const saved = timing ?? (draft.enabled ? null : schedule.timing);
    if (!saved) return;
    setIsSaving(true);
    const data = {
      taskKey,
      machineId,
      seen: { enabled: seen.enabled, timing: seen.timing },
      value: { enabled: draft.enabled, timing: saved },
    };
    const message = isKeptByMachine
      ? 'Saved. Fleet is now applying it to the machines'
      : 'Saved. The new schedule is active';
    const result = await change(() => saveTaskSchedule({ data }), message);
    setIsSaving(false);
    if (result) onClose();
  };
  return (
    <Modal
      open
      title={title}
      okText={isTurnedOff ? 'Turn off' : 'Save'}
      okButtonProps={{ danger: isTurnedOff, disabled: !isNewSchedule(seen, draft) }}
      confirmLoading={isSaving}
      onOk={() => void save()}
      onCancel={onClose}
    >
      <Form layout="vertical" className="pt-2" component="div">
        <Form.Item label="On" htmlFor="schedule-on">
          <Switch id="schedule-on" checked={draft.enabled} onChange={(enabled) => set({ enabled })} />
        </Form.Item>
        {isTurnedOff && <Alert type="warning" showIcon title={offWarning} />}
        {draft.enabled && (
          <>
            <Form.Item label="How often" htmlFor="schedule-repeat" extra={`${limits}.`}>
              <Select
                id="schedule-repeat"
                value={draft.repeat}
                options={listRepeatOptions(schedule)}
                onChange={(repeat: ScheduleDraft['repeat']) => set({ repeat })}
              />
            </Form.Item>
            {draft.repeat === 'week' && (
              <Form.Item label="Day of the week" htmlFor="schedule-weekday">
                <Select
                  id="schedule-weekday"
                  value={draft.weekday}
                  options={weekdayOptions}
                  onChange={(weekday: number) => set({ weekday })}
                />
              </Form.Item>
            )}
            {draft.repeat === 'month' && (
              <Form.Item label="Day of the month" htmlFor="schedule-day" extra="Only days that exist in every month.">
                <Select
                  id="schedule-day"
                  value={draft.dayOfMonth}
                  options={dayOptions}
                  onChange={(dayOfMonth: DayOfMonth) => set({ dayOfMonth })}
                />
              </Form.Item>
            )}
            {isCalendarDraft(draft) && (
              <TimeFields
                draft={draft}
                hasWindow={schedule.isForAll || machineId !== null}
                mustHaveWindow={needsWindow}
                withoutWindow={
                  isKeptByMachine && schedule.isForAll
                    ? 'each starts within an hour after the start time'
                    : 'all start at the same time'
                }
                set={set}
              />
            )}
            {isCalendarDraft(draft) && (
              <p className="mt-0 text-text-secondary">
                {isInUtc ? (
                  `The day and the times here are in UTC, because this schedule cannot be expressed in ${seen.timezone}.`
                ) : (
                  <LinkedText
                    text={`Times are in ${seen.timezone}, as set in Settings > General.`}
                    onFollow={onClose}
                  />
                )}
              </p>
            )}
            {dayProblem && <Alert type="error" showIcon title={dayProblem} />}
            {draft.repeat === 'cron' && (
              <Form.Item
                label="Cron expression"
                htmlFor="schedule-cron"
                extra="Five fields in UTC: minute, hour, day of the month, month and day of the week. For example, 30 2 * * 1-5."
              >
                <Input
                  id="schedule-cron"
                  autoComplete="off"
                  maxLength={longestExpression}
                  value={draft.cronExpression}
                  onChange={({ target }) => set({ cronExpression: target.value })}
                />
              </Form.Item>
            )}
            {!isKeptByMachine && timing && <Preview target={{ taskKey, machineId }} timing={timing} />}
          </>
        )}
      </Form>
    </Modal>
  );
}

interface TimeFieldsProps {
  draft: ScheduleDraft;
  /** Only a task of several machines has a reason to be spread over a time. */
  hasWindow: boolean;
  mustHaveWindow: boolean;
  /** What the machines do without a window. */
  withoutWindow: string;
  set: (values: Partial<ScheduleDraft>) => void;
}

function TimeFields({ draft, hasWindow, mustHaveWindow, withoutWindow, set }: TimeFieldsProps) {
  return (
    <div className="flex flex-wrap gap-x-4">
      <Form.Item label={hasWindow ? 'From' : 'At'} htmlFor="schedule-from">
        <Input
          id="schedule-from"
          type="time"
          value={draft.from}
          onChange={({ target }) => set({ from: target.value })}
        />
      </Form.Item>
      {hasWindow && (
        <Form.Item
          label={mustHaveWindow ? 'Until' : 'Until (optional)'}
          htmlFor="schedule-until"
          extra={
            mustHaveWindow
              ? 'A restart starts only in this window, if an update needs one and nothing prevents it.'
              : `Spreads the machines over this window. Without one, ${withoutWindow}.`
          }
        >
          <Input
            id="schedule-until"
            type="time"
            value={draft.until}
            onChange={({ target }) => set({ until: target.value })}
          />
        </Form.Item>
      )}
    </div>
  );
}

function Preview({ target, timing }: { target: ScheduleTarget; timing: Timing }) {
  const { data } = useQuery({ ...schedulePreviewQuery(target, timing), placeholderData: keepPreviousData });
  if (!data) return null;
  if ('problem' in data) return <Alert type="error" showIcon title={data.problem} />;
  return (
    <div data-testid="next-runs">
      <div className="text-text-secondary">Next runs</div>
      <RunList runs={data.runs} />
    </div>
  );
}

export function RunList({ runs }: { runs: ShownRun[] }) {
  if (runs.length === 0) return <div>None, because no machine uses this schedule</div>;
  return (
    <ul className="m-0 list-none p-0">
      {runs.map(({ at, machineName }, index) => (
        // Two machines can start in the same minute.
        <li key={`${index} ${at}`}>
          {at}
          {machineName && ` on ${machineName}`}
        </li>
      ))}
    </ul>
  );
}
