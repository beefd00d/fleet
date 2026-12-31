import { z } from 'zod';
import { idSchema } from './formats';

// What Fleet does on a schedule. The table `schedule` decides when, so nothing outside this file has a time of its own.

const minute = 60;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;
const millisecondsPerSecond = 1000;

/** The tasks of Fleet itself. */
export const fleetTaskKeys = [
  'fleet_backup',
  'fleet_release_check',
  'specs_refresh',
  'proxmox_refresh',
  'domains_read',
  'location_database_refresh',
  'daily_summary',
  'notifications_send',
  'pulse_read',
  'tailscale_read',
  'network_read',
  'home_ports_check',
  'truenas_read',
] as const;
export type FleetTaskKey = (typeof fleetTaskKeys)[number];

/** The tasks that run once for each machine. A machine can have a schedule of its own. */
export const machineTaskKeys = ['full_check', 'quick_check', 'automatic_updates', 'restart_window'] as const;
export type MachineTaskKey = (typeof machineTaskKeys)[number];

export type TaskKey = FleetTaskKey | MachineTaskKey;
export const isMachineTask = (key: TaskKey): key is MachineTaskKey =>
  (machineTaskKeys as readonly TaskKey[]).includes(key);

/** Exactly one of them is set, as the table `schedule` demands. */
export interface Timing {
  intervalSeconds: number | null;
  /** Five fields, in the timezone of the settings. */
  cronExpression: string | null;
  /** Minutes after midnight in that timezone, both or neither. The end can be before the start, for a window over midnight. */
  windowStart: number | null;
  windowEnd: number | null;
}

export interface TaskDefinition {
  title: string;
  /** Only for a table without a row for the task. After that the table counts. */
  first: Timing & { enabled: boolean };
  /** The shortest time between two runs that the owner can choose. */
  minimumSeconds: number;
  /** Why it cannot be shorter, for the owner who tries. */
  minimumReason: string;
  /** The longest time that is allowed, for a task that does not work with a longer one, and why. */
  maximum?: { seconds: number; reason: string };
  /** False while the task is only a stand-in. It has no row in `schedule` then, never runs, and no page may show it. */
  isBuilt: boolean;
  /**
   * The key in `integration_state` for a poll. Its runs are only in that table, because a row in `schedule_run` for each of them
   * would fill the database.
   */
  integration?: string;
  /** True when the machine keeps the time itself. The worker then never runs the task and only brings the time to the machine. */
  isKeptByMachine?: boolean;
  /** What the owner reads before turning the task off, and as long as it is off. */
  offWarning?: string;
}

/** Once a day is all that a machine which keeps the time itself can do. The groups are the minute and the hour. */
export const dailyExpression = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
export const isDaily = ({ intervalSeconds, cronExpression, windowStart }: Timing): boolean =>
  cronExpression === null ? intervalSeconds === day && windowStart === null : dailyExpression.test(cronExpression);

const every = (intervalSeconds: number): TaskDefinition['first'] => ({
  intervalSeconds,
  cronExpression: null,
  windowStart: null,
  windowEnd: null,
  enabled: true,
});
const at = (cronExpression: string): TaskDefinition['first'] => ({
  ...every(0),
  intervalSeconds: null,
  cronExpression,
});

const checkMinimum = {
  minimumSeconds: 5 * minute,
  minimumReason: 'A check logs in to the machine and takes some seconds there',
};
const serviceMinimum = {
  minimumSeconds: 30,
  minimumReason: 'More often would only load the other service',
};
const dailyMinimum = { minimumSeconds: day, minimumReason: 'Once a day is enough, and more would only take space' };

export const taskDefinitions: Readonly<Record<TaskKey, TaskDefinition>> = {
  fleet_backup: {
    title: "Fleet's own backup",
    first: at('30 2 * * *'),
    minimumSeconds: hour,
    minimumReason: 'Each backup takes as much space as the database',
    isBuilt: true,
    offWarning: 'Without a backup, everything that Fleet knows is lost with its disk',
  },
  fleet_release_check: {
    title: 'Check for new Fleet versions',
    first: every(day),
    minimumSeconds: hour,
    minimumReason: 'GitHub limits how often it answers',
    isBuilt: true,
  },
  specs_refresh: {
    title: 'Read the central machine and look up the names of addresses',
    first: every(day),
    ...checkMinimum,
    isBuilt: true,
  },
  proxmox_refresh: {
    title: 'Read the Proxmox nodes',
    first: every(5 * minute),
    ...checkMinimum,
    isBuilt: true,
  },
  domains_read: {
    title: 'Read DNS records',
    first: every(15 * minute),
    minimumSeconds: 5 * minute,
    minimumReason: 'Porkbun limits how often it answers',
    isBuilt: true,
  },
  location_database_refresh: {
    title: 'Location database refresh',
    first: at('0 4 2 * *'),
    ...dailyMinimum,
    isBuilt: true,
  },
  daily_summary: {
    title: 'Daily summary of findings',
    first: at('0 8 * * *'),
    ...dailyMinimum,
    isBuilt: true,
  },
  notifications_send: {
    title: 'Send notifications',
    first: every(30),
    ...serviceMinimum,
    isBuilt: true,
    maximum: { seconds: 15 * minute, reason: 'A message that failed is tried again in this time' },
    integration: 'notifications',
    offWarning: 'Fleet sends no messages, also not about a critical finding',
  },
  pulse_read: {
    title: 'Read Pulse',
    first: every(30),
    ...serviceMinimum,
    isBuilt: true,
    integration: 'pulse',
  },
  tailscale_read: {
    title: 'Read Tailscale',
    first: every(5 * minute),
    ...serviceMinimum,
    isBuilt: true,
    integration: 'tailscale',
  },
  network_read: {
    title: 'Ask network devices and home machines without Tailscale',
    first: every(5 * minute),
    minimumSeconds: minute,
    minimumReason: 'Each time Fleet logs in to the gateway of every home',
    isBuilt: true,
    integration: 'network',
  },
  home_ports_check: {
    title: 'Look for open ports at home addresses',
    first: every(day),
    minimumSeconds: hour,
    minimumReason: 'An internet provider can take frequent looks for an attack',
    isBuilt: true,
    offWarning: 'Fleet does not notice when a router starts to let the internet in',
  },
  truenas_read: {
    title: 'Ask TrueNAS systems with a key directly',
    first: every(5 * minute),
    minimumSeconds: minute,
    minimumReason: 'Each time Fleet logs in to every TrueNAS system that it has a key of',
    isBuilt: true,
    integration: 'truenas',
    offWarning: 'Fleet shows only what Pulse says about TrueNAS',
  },
  full_check: {
    title: 'Full setup check',
    first: every(6 * hour),
    ...checkMinimum,
    isBuilt: true,
    offWarning: 'Fleet does not notice when the setup of the machine changes',
  },
  quick_check: {
    title: 'Quick check of public SSH and UFW',
    first: every(hour),
    ...checkMinimum,
    isBuilt: true,
    offWarning: 'Fleet notices later when SSH is public or the firewall is off',
  },
  automatic_updates: {
    title: 'Automatic security updates',
    first: every(day),
    ...dailyMinimum,
    isBuilt: true,
    isKeptByMachine: true,
    offWarning: 'Security updates then wait until somebody installs them',
  },
  restart_window: {
    title: 'Restart window',
    first: { ...at('0 3 * * 0'), windowStart: (3 * hour) / minute, windowEnd: (5 * hour) / minute, enabled: false },
    ...dailyMinimum,
    isBuilt: false,
  },
};

/** The plain choices for a schedule without a time of day. */
export const intervalChoices: readonly { label: string; seconds: number }[] = [
  { label: 'Every 30 seconds', seconds: 30 },
  { label: 'Every minute', seconds: minute },
  { label: 'Every 5 minutes', seconds: 5 * minute },
  { label: 'Every 15 minutes', seconds: 15 * minute },
  { label: 'Every hour', seconds: hour },
  { label: 'Every 6 hours', seconds: 6 * hour },
  { label: 'Every 12 hours', seconds: 12 * hour },
  { label: 'Daily', seconds: day },
  { label: 'Weekly', seconds: week },
];

export type CalendarChoice =
  | { every: 'day' }
  /** 0 is Sunday. */
  | { every: 'week'; weekday: number }
  /** Up to 28, because a later day is missing in some months. */
  | { every: 'month'; day: number };

/** The cron expression for "Monthly, on the 1st, at 02:00". With a window, `minuteOfDay` is where the window starts. */
export function toCronExpression(choice: CalendarChoice, minuteOfDay: number): string {
  const time = `${minuteOfDay % 60} ${Math.floor(minuteOfDay / 60)}`;
  if (choice.every === 'week') return `${time} * * ${choice.weekday}`;
  return `${time} ${choice.every === 'month' ? choice.day : '*'} * *`;
}

const calendarExpression = /^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|[0-7])$/;
const lastMinute = 59;
const lastHour = 23;
const minutesPerHour = 60;
/** Later days are missing in some months. */
export const latestDayOfMonth = 28;

/** The opposite of `toCronExpression`. Null for an expression that is none of the plain choices. */
export function readCronExpression(expression: string): { choice: CalendarChoice; minuteOfDay: number } | null {
  const [, minutes, hours, dayOfMonth, weekday] = calendarExpression.exec(expression) ?? [];
  if (!dayOfMonth || !weekday || Number(minutes) > lastMinute || Number(hours) > lastHour) return null;
  const minuteOfDay = Number(hours) * minutesPerHour + Number(minutes);
  if (dayOfMonth === '*') {
    const choice: CalendarChoice =
      weekday === '*' ? { every: 'day' } : { every: 'week', weekday: Number(weekday) % weekdays.length };
    return { choice, minuteOfDay };
  }
  const chosenDay = Number(dayOfMonth);
  if (weekday !== '*' || chosenDay < 1 || chosenDay > latestDayOfMonth) return null;
  return { choice: { every: 'month', day: chosenDay }, minuteOfDay };
}

export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const ordinals = new Intl.PluralRules('en-US', { type: 'ordinal' });
const ordinalEndings: Readonly<Partial<Record<Intl.LDMLPluralRule, string>>> = { one: 'st', two: 'nd', few: 'rd' };
export const describeDay = (dayOfMonth: number) =>
  `${dayOfMonth}${ordinalEndings[ordinals.select(dayOfMonth)] ?? 'th'}`;

/** As the browser writes it in a field for a time, such as 08:00. */
export const formatMinuteOfDay = (minuteOfDay: number) =>
  [Math.floor(minuteOfDay / minutesPerHour), minuteOfDay % minutesPerHour]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');

const intervalUnits = [
  [day, 'day'],
  [hour, 'hour'],
  [minute, 'minute'],
  [1, 'second'],
] as const;

export function describeInterval(seconds: number): string {
  const known = intervalChoices.find((choice) => choice.seconds === seconds);
  if (known) return known.label;
  const [size, unit] = intervalUnits.find(([unitSeconds]) => seconds % unitSeconds === 0) ?? intervalUnits[3];
  const count = seconds / size;
  return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
}

/** A schedule in words, such as "Monthly, on the 1st, between 02:00 and 05:00". */
export function describeTiming({ intervalSeconds, cronExpression, windowStart, windowEnd }: Timing): string {
  const window =
    windowStart === null || windowEnd === null
      ? null
      : `between ${formatMinuteOfDay(windowStart)} and ${formatMinuteOfDay(windowEnd)}`;
  if (cronExpression === null) return [describeInterval(intervalSeconds ?? 0), window].filter(Boolean).join(', ');
  const calendar = readCronExpression(cronExpression);
  if (!calendar) return [`Cron expression ${cronExpression}`, window].filter(Boolean).join(', ');
  const { choice, minuteOfDay } = calendar;
  const time = window ?? `at ${formatMinuteOfDay(minuteOfDay)}`;
  if (choice.every === 'day') return `Daily, ${time}`;
  if (choice.every === 'week') return `Weekly, on ${weekdays[choice.weekday]}, ${time}`;
  return `Monthly, on the ${describeDay(choice.day)}, ${time}`;
}

const longestIntervalSeconds = 366 * day;
const longestExpression = 100;
const minutesPerDay = 24 * minutesPerHour;
const minuteOfDaySchema = z
  .int()
  .min(0)
  .max(minutesPerDay - 1);
export const timingSchema = z
  .strictObject({
    intervalSeconds: z.int().min(1).max(longestIntervalSeconds).nullable(),
    cronExpression: z.string().trim().max(longestExpression).nullable(),
    windowStart: minuteOfDaySchema.nullable(),
    windowEnd: minuteOfDaySchema.nullable(),
  })
  .refine(
    ({ intervalSeconds, cronExpression }) => (intervalSeconds === null) !== (cronExpression === null),
    'Choose an interval or a cron expression',
  )
  .refine(
    ({ windowStart, windowEnd }) => (windowStart === null) === (windowEnd === null),
    'A window has a start and an end',
  );

/** One schedule: of Fleet itself or the default of all machines when `machineId` is null, and else of one machine. */
export const scheduleTargetSchema = z.strictObject({
  taskKey: z.enum([...fleetTaskKeys, ...machineTaskKeys]),
  machineId: idSchema.nullable(),
});
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

export const previewScheduleSchema = scheduleTargetSchema.extend({ timing: timingSchema });
export const saveScheduleSchema = previewScheduleSchema.extend({ enabled: z.boolean() });
export type ScheduleChange = z.infer<typeof saveScheduleSchema>;

const runsThatMayFail = 3;
const shortestLimitSeconds = 5 * minute;

/**
 * From which age on data counts as old, in milliseconds, when it is read every `intervalSeconds`. The only source of such a limit. Two
 * readings in a row can fail, and a service that is read all the time gets 5 minutes. For what is read on a schedule, use
 * `readOldestAcceptable` in `src/server/schedules/schedules.ts`, which knows what the owner chose.
 */
export const oldestAcceptable = (intervalSeconds: number): number =>
  Math.max(runsThatMayFail * intervalSeconds, shortestLimitSeconds) * millisecondsPerSecond;
