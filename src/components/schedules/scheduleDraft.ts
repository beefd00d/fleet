import { deepEqual } from '@tanstack/react-router';
import {
  describeInterval,
  formatMinuteOfDay,
  intervalChoices,
  readCronExpression,
  toCronExpression,
  shiftTiming,
  type CalendarChoice,
  type DayOfMonth,
  type Timing,
} from '../../shared';

/** What the form holds. Every field keeps its text while another way to repeat is chosen. */
export interface ScheduleDraft {
  enabled: boolean;
  /** How far the times here are ahead of UTC. 0 for a schedule that can only be written in UTC. */
  offsetMinutes: number;
  /** The seconds of an interval, or one of the others. */
  repeat: number | CalendarChoice['every'] | 'cron';
  weekday: number;
  dayOfMonth: DayOfMonth;
  /** As the browser writes a time, such as 08:00. Empty while it is not complete. */
  from: string;
  /** Empty for a schedule at an exact time. */
  until: string;
  cronExpression: string;
}

const firstTime = '03:00';

interface SavedSchedule {
  enabled: boolean;
  /** In UTC. */
  timing: Timing;
  offsetMinutes: number;
}

export function readDraft({ enabled, timing, offsetMinutes }: SavedSchedule): ScheduleDraft {
  const shown = shiftTiming(timing, offsetMinutes);
  const { intervalSeconds, cronExpression, windowStart, windowEnd } = shown ?? timing;
  const calendar = cronExpression === null ? null : readCronExpression(cronExpression);
  const choice = calendar?.choice;
  const start = windowStart ?? calendar?.minuteOfDay;
  return {
    enabled,
    offsetMinutes: shown || !calendar ? offsetMinutes : 0,
    repeat: intervalSeconds ?? choice?.every ?? 'cron',
    weekday: choice?.every === 'week' ? choice.weekday : 0,
    dayOfMonth: choice?.every === 'month' ? choice.day : 1,
    from: start === undefined ? firstTime : formatMinuteOfDay(start),
    until: windowEnd === null ? '' : formatMinuteOfDay(windowEnd),
    cronExpression: cronExpression ?? '',
  };
}

const timeText = /^(\d{2}):(\d{2})/;
function readMinuteOfDay(text: string): number | null {
  const [, hours, minutes] = timeText.exec(text) ?? [];
  return hours && minutes ? Number(hours) * 60 + Number(minutes) : null;
}

const calendarChoiceOf = ({ repeat, weekday, dayOfMonth }: ScheduleDraft): CalendarChoice | null => {
  if (repeat === 'day') return { every: 'day' };
  if (repeat === 'week') return { every: 'week', weekday };
  return repeat === 'month' ? { every: 'month', day: dayOfMonth } : null;
};

export const isCalendarDraft = (draft: ScheduleDraft) => calendarChoiceOf(draft) !== null;

/** As the fields say it. Null while something is missing. */
function readEntered(draft: ScheduleDraft): Timing | null {
  const exact = { intervalSeconds: null, cronExpression: null, windowStart: null, windowEnd: null };
  if (typeof draft.repeat === 'number') return { ...exact, intervalSeconds: draft.repeat };
  const choice = calendarChoiceOf(draft);
  if (!choice) {
    const cronExpression = draft.cronExpression.trim();
    return cronExpression === '' ? null : { ...exact, cronExpression };
  }
  const start = readMinuteOfDay(draft.from);
  if (start === null) return null;
  const end = readMinuteOfDay(draft.until);
  const cronExpression = toCronExpression(choice, start);
  return end === null ? { ...exact, cronExpression } : { ...exact, cronExpression, windowStart: start, windowEnd: end };
}

/** In UTC, as it is saved. Null while something is missing, and for a day that cannot be written in UTC. */
export function readTiming(draft: ScheduleDraft): Timing | null {
  const entered = readEntered(draft);
  // A cron expression is entered in UTC.
  return entered && (isCalendarDraft(draft) ? shiftTiming(entered, -draft.offsetMinutes) : entered);
}

/** Why what is entered cannot be saved, or null. */
export const findDayProblem = (draft: ScheduleDraft): string | null =>
  draft.enabled && readEntered(draft) && !readTiming(draft)
    ? 'Fleet keeps schedules in UTC, where this is already another day, and one that not every month has. Choose another day or another time'
    : null;

interface SeenSchedule extends SavedSchedule {
  machineId: string | null;
  isKeptByMachine: boolean;
  /** Null while it is the default. */
  usual: string | null;
}

/** Whether saving the draft would change something. False while something is missing. */
export function isNewSchedule(seen: SeenSchedule, draft: ScheduleDraft): boolean {
  if (!draft.enabled) return seen.enabled;
  const timing = readTiming(draft);
  if (!timing) return false;
  // The machines spread the time of the default. One that asks for exactly this time has a schedule of its own.
  const becomesOwn =
    seen.machineId !== null &&
    seen.isKeptByMachine &&
    seen.usual === null &&
    timing.cronExpression !== null &&
    timing.windowStart === null;
  // Through the same fields, because an expression can be written in several ways.
  return !seen.enabled || becomesOwn || !deepEqual(timing, readTiming(readDraft(seen)));
}

const calendarOptions: { value: ScheduleDraft['repeat']; label: string }[] = [
  { value: 'day', label: 'Daily, at a set time' },
  { value: 'week', label: 'Weekly, on a set day' },
  { value: 'month', label: 'Monthly, on a set day' },
  { value: 'cron', label: 'Cron expression' },
];

interface Limits {
  minimumSeconds: number;
  maximumSeconds: number | null;
  needsWindow: boolean;
  timing: Timing;
}

/** Without what is too often or too rare, and with the interval that is set now. */
export function listRepeatOptions({
  minimumSeconds,
  maximumSeconds,
  needsWindow,
  timing: { intervalSeconds },
}: Limits) {
  // The others say nothing about when the window begins and ends.
  if (needsWindow) return calendarOptions.filter(({ value }) => value !== 'cron');
  const isAllowed = (choice: number) => choice >= minimumSeconds && choice <= (maximumSeconds ?? Infinity);
  const seconds = intervalChoices.map((choice) => choice.seconds).filter(isAllowed);
  if (intervalSeconds !== null && !seconds.includes(intervalSeconds)) seconds.push(intervalSeconds);
  return [
    ...seconds.sort((first, second) => first - second).map((value) => ({ value, label: describeInterval(value) })),
    // The others come once a day at most.
    ...calendarOptions.filter(({ value }) => maximumSeconds === null || value === 'cron'),
  ];
}
