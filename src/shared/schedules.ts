import { z } from 'zod';
import { formChangeSchema } from './formChange';
import { idSchema } from './formats';

// What Fleet does on a schedule. The table `schedule` decides when, so nothing outside this file has a time of its own.

const minute = 60;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;
const millisecondsPerSecond = 1000;

const everyFleetTaskKey = [
  'fleet_backup',
  'fleet_release_check',
  'specs_refresh',
  'proxmox_refresh',
  'domains_read',
  'location_database_refresh',
  'geolite_refresh',
  'daily_summary',
  'notifications_send',
  'pulse_read',
  'tailscale_read',
  'network_read',
  'home_ports_check',
  'truenas_read',
  'monitors_check',
  'heartbeat_send',
  'dokploy_read',
  'log_counts',
  'log_silence',
  'log_space',
  'certificates_renew',
  'private_names_check',
] as const;
export type FleetTaskKey = (typeof everyFleetTaskKey)[number];

const everyMachineTaskKey = [
  'full_check',
  'quick_check',
  'automatic_updates',
  'restart_window',
  'kernel_check',
  'hardware_check',
  'disk_test_short',
  'disk_test_long',
  'sftp_login_check',
  'sftp_folders_check',
  'sftp_space_check',
  'benchmark',
  'steal_read',
] as const;
export type MachineTaskKey = (typeof everyMachineTaskKey)[number];

export type TaskKey = FleetTaskKey | MachineTaskKey;
export const isMachineTask = (key: TaskKey): key is MachineTaskKey =>
  (everyMachineTaskKey as readonly TaskKey[]).includes(key);

/** Exactly one of them is set, as the table `schedule` demands. */
export interface Timing {
  intervalSeconds: number | null;
  /** Five fields, in UTC. */
  cronExpression: string | null;
  /** Minutes after midnight in UTC, both or neither. The end can be before the start, for a window over midnight. */
  windowStart: number | null;
  windowEnd: number | null;
}

export interface TaskDefinition {
  title: string;
  /**
   * In the winter time of the installation, and the only times here that are not in UTC. Read it with `readFirstSchedule`, which converts it. Only for a
   * table without a row for the task. After that the table counts.
   */
  first: Timing & { enabled: boolean };
  /** The shortest time between two runs that the owner can choose. */
  minimumSeconds: number;
  /** Why it cannot be shorter, for the owner who tries. */
  minimumReason: string;
  /** False while the task is only a stand-in. It has no row in `schedule` then, never runs, and no page shows it. */
  isBuilt?: false;
  /** The longest time that is allowed, for a task that does not work with a longer one, and why. */
  maximum?: { seconds: number; reason: string };
  /**
   * The key in `integration_state` for a poll. How the last one went is only in that table, and the time of all in the sums of `poll_hour`, because a row in
   * `schedule_run` for each of them would fill the database.
   */
  integration?: string;
  /** True when the machine keeps the time itself. The worker then never runs the task and only brings the time to the machine. */
  isKeptByMachine?: boolean;
  /** True when the task only does something inside a window, and never because somebody asked for it. */
  needsWindow?: boolean;
  /** On which machines a task of machines runs, when it is not those that Fleet logs in to. */
  runsOn?: 'sftp';
  /** What the owner reads before turning the task off, and as long as it is off. */
  offWarning?: string;
}

/** One that runs so often that Fleet keeps only the sums of each hour. */
export const isPoll = (key: TaskKey) => taskDefinitions[key].integration !== undefined;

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
  minimumReason: 'Each check logs in to the machine and takes a few seconds',
};
const serviceMinimum = {
  minimumSeconds: 30,
  minimumReason: 'Running it more often would only put load on the other service',
};
const diskTestMinimum = { minimumSeconds: day, minimumReason: 'A self-test slows down the disk while it runs' };
const sftpTask = {
  minimumSeconds: 5 * minute,
  minimumReason: 'Many providers block addresses that log in too often',
  runsOn: 'sftp',
} as const;
const dailyMinimum = { minimumSeconds: day, minimumReason: 'Once a day is enough. More would only use space' };

export const taskDefinitions: Readonly<Record<TaskKey, TaskDefinition>> = {
  fleet_backup: {
    title: "Fleet's own backup",
    first: at('30 2 * * *'),
    minimumSeconds: hour,
    minimumReason: 'Each backup takes as much space as the database',
    offWarning: "Without a backup, Fleet's data cannot be restored if its database is damaged",
  },
  fleet_release_check: {
    title: 'Check for new Fleet versions',
    first: every(day),
    minimumSeconds: hour,
    minimumReason: 'GitHub limits how often it can be queried',
  },
  specs_refresh: {
    title: 'Read the Fleet host and look up rDNS names',
    first: every(day),
    ...checkMinimum,
  },
  proxmox_refresh: {
    title: 'Read the Proxmox nodes',
    first: every(5 * minute),
    ...checkMinimum,
  },
  domains_read: {
    title: 'Read DNS records',
    first: every(15 * minute),
    minimumSeconds: 5 * minute,
    minimumReason: 'Porkbun limits how often it can be queried',
  },
  location_database_refresh: {
    title: 'Location database refresh',
    first: at('0 4 2 * *'),
    ...dailyMinimum,
  },
  geolite_refresh: {
    title: 'GeoLite2 database refresh',
    first: every(day),
    ...dailyMinimum,
    minimumReason: 'MaxMind publishes a new version every few days',
    maximum: { seconds: week, reason: "MaxMind's license does not allow outdated databases" },
    offWarning: 'Fleet stops using GeoLite2 when its databases are 30 days old, as their license requires',
  },
  daily_summary: {
    title: 'Daily summary of findings',
    first: at('0 8 * * *'),
    ...dailyMinimum,
  },
  notifications_send: {
    title: 'Send notifications',
    first: every(30),
    ...serviceMinimum,
    maximum: { seconds: 15 * minute, reason: 'Failed messages are retried only when this task runs' },
    integration: 'notifications',
    offWarning: 'Fleet does not send any messages, even for a critical finding',
  },
  pulse_read: {
    title: 'Read Pulse',
    first: every(30),
    ...serviceMinimum,
    integration: 'pulse',
  },
  tailscale_read: {
    title: 'Read Tailscale',
    first: every(5 * minute),
    ...serviceMinimum,
    integration: 'tailscale',
  },
  network_read: {
    title: 'Check network devices and home machines without Tailscale',
    first: every(5 * minute),
    minimumSeconds: minute,
    minimumReason: 'Each time Fleet logs in to the gateway of every home',
    integration: 'network',
  },
  home_ports_check: {
    title: 'Look for open ports at home addresses',
    first: every(day),
    minimumSeconds: hour,
    minimumReason: 'An internet provider may mistake frequent checks for an attack',
    offWarning: 'Fleet does not notice if a router starts letting the internet in',
  },
  truenas_read: {
    title: 'Read TrueNAS systems directly with an API key',
    first: every(5 * minute),
    minimumSeconds: minute,
    minimumReason: 'Each time, Fleet logs in to every TrueNAS system it has a key for',
    integration: 'truenas',
    offWarning: 'Fleet shows only the TrueNAS data from Pulse',
  },
  full_check: {
    title: 'Full setup check',
    first: every(6 * hour),
    ...checkMinimum,
    offWarning: 'Fleet does not notice when the setup of the machine changes',
  },
  quick_check: {
    title: 'Quick check of public SSH and UFW',
    first: every(hour),
    ...checkMinimum,
    offWarning: 'Fleet notices later when SSH is public or the firewall is off',
  },
  automatic_updates: {
    title: 'Automatic security updates',
    first: every(day),
    ...dailyMinimum,
    isKeptByMachine: true,
    offWarning: 'Security updates then wait until someone installs them',
  },
  restart_window: {
    title: 'Restart window',
    first: { ...at('0 3 * * 0'), windowStart: (3 * hour) / minute, windowEnd: (5 * hour) / minute, enabled: false },
    minimumSeconds: day,
    minimumReason: 'In this window, Fleet restarts a machine that needs it',
    needsWindow: true,
  },
  monitors_check: {
    title: 'Uptime monitors',
    first: every(30),
    ...serviceMinimum,
    minimumReason: 'A monitor can be checked at most every 30 seconds',
    maximum: {
      seconds: 30,
      reason: 'Each monitor has its own interval. This is how often Fleet looks for monitors that are due',
    },
    integration: 'uptime',
    offWarning: 'Fleet does not notice if a site or port stops responding',
  },
  heartbeat_send: {
    title: 'Heartbeat to the external service',
    first: every(minute),
    minimumSeconds: minute,
    minimumReason: 'Once a minute is enough. The external service must use the same interval',
    integration: 'heartbeat',
    offWarning: 'No one is alerted if Fleet itself is down',
  },
  dokploy_read: {
    title: 'Read Dokploy',
    first: every(minute),
    ...serviceMinimum,
    integration: 'dokploy',
  },
  log_counts: {
    title: 'Count log errors',
    first: every(5 * minute),
    minimumSeconds: minute,
    minimumReason: 'Each time, a log server reads the lines of a whole day',
    integration: 'logs',
  },
  log_silence: {
    title: 'Find machines that send no logs',
    first: every(5 * minute),
    minimumSeconds: minute,
    minimumReason: 'A machine counts as silent after 15 minutes, so checking more often finds nothing new',
    integration: 'log_silence',
    offWarning: "Fleet does not notice if a machine's logs stop arriving",
  },
  log_space: {
    title: 'Log space usage',
    first: every(day),
    ...dailyMinimum,
  },
  certificates_renew: {
    title: 'Renew certificates',
    first: every(12 * hour),
    minimumSeconds: hour,
    minimumReason: "Let's Encrypt limits how often it can be asked",
    isBuilt: false,
    offWarning: 'Certificates expire, and browsers then refuse to open the sites',
  },
  private_names_check: {
    title: 'Check that private names are refused from the internet',
    first: every(6 * hour),
    ...checkMinimum,
    isBuilt: false,
    offWarning: 'Fleet does not notice if a private service can be reached from the internet',
  },
  kernel_check: {
    title: 'Kernel errors and read-only disks',
    first: every(hour),
    ...checkMinimum,
    offWarning: 'Fleet notices later when a disk fails or cannot be written to',
  },
  hardware_check: {
    title: 'Hardware and filesystem health',
    first: every(day),
    ...checkMinimum,
    offWarning: 'Fleet does not notice when a disk, an array or memory begins to fail',
  },
  disk_test_short: {
    title: 'Disk self-test, short',
    first: every(week),
    ...diskTestMinimum,
    offWarning: 'Errors in rarely read parts of a disk are found later',
  },
  disk_test_long: {
    title: 'Disk self-test, long',
    // Not in the night of the benchmark, which it would slow down.
    first: { ...at('0 1 15 * *'), windowStart: (1 * hour) / minute, windowEnd: (5 * hour) / minute },
    ...diskTestMinimum,
    offWarning: 'Errors in rarely read parts of a disk are found later',
  },
  sftp_login_check: {
    title: 'SFTP login check',
    first: every(5 * minute),
    ...sftpTask,
    offWarning: 'Fleet does not notice when the login to the storage stops working',
  },
  sftp_folders_check: {
    title: 'SFTP folder ages',
    first: every(hour),
    ...sftpTask,
    offWarning: 'Fleet does not notice when backups stop arriving',
  },
  sftp_space_check: {
    title: 'SFTP space used',
    first: every(day),
    minimumSeconds: hour,
    minimumReason: 'If the server does not report it, Fleet adds up the size of every file',
    runsOn: 'sftp',
  },
  benchmark: {
    title: 'Benchmark',
    first: { ...at('0 2 1 * *'), windowStart: (2 * hour) / minute, windowEnd: (5 * hour) / minute },
    minimumSeconds: day,
    minimumReason: 'Each run puts full load on the machine for about 5 minutes, and uses traffic',
  },
  steal_read: {
    title: 'Read CPU steal time',
    first: every(day),
    ...checkMinimum,
  },
};

const isBuilt = (key: TaskKey) => taskDefinitions[key].isBuilt !== false;

/** The tasks of Fleet itself. */
export const fleetTaskKeys = everyFleetTaskKey.filter(isBuilt);
/** The tasks that run once for each machine. A machine can have a schedule of its own. */
export const machineTaskKeys = everyMachineTaskKey.filter(isBuilt);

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
  | { every: 'month'; day: DayOfMonth };
/** Up to 28, because a later day is missing in some months. */
export type DayOfMonth = number | 'last';

/** The cron expression for "Monthly, on the 1st, at 02:00". With a window, `minuteOfDay` is where the window starts. */
export function toCronExpression(choice: CalendarChoice, minuteOfDay: number): string {
  const time = `${minuteOfDay % 60} ${Math.floor(minuteOfDay / 60)}`;
  if (choice.every === 'week') return `${time} * * ${choice.weekday}`;
  if (choice.every === 'day') return `${time} * * *`;
  return `${time} ${choice.day === 'last' ? lastDayInCron : choice.day} * *`;
}

const lastDayInCron = 'L';
const calendarExpression = /^(\d{1,2}) (\d{1,2}) (\*|L|\d{1,2}) \* (\*|[0-7])$/;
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
  if (weekday !== '*') return null;
  if (dayOfMonth === lastDayInCron) return { choice: { every: 'month', day: 'last' }, minuteOfDay };
  const chosenDay = Number(dayOfMonth);
  if (chosenDay < 1 || chosenDay > latestDayOfMonth) return null;
  return { choice: { every: 'month', day: chosenDay }, minuteOfDay };
}

export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const ordinals = new Intl.PluralRules('en-US', { type: 'ordinal' });
const ordinalEndings: Readonly<Partial<Record<Intl.LDMLPluralRule, string>>> = { one: 'st', two: 'nd', few: 'rd' };
export const describeDay = (dayOfMonth: DayOfMonth) =>
  dayOfMonth === 'last' ? 'last day' : `${dayOfMonth}${ordinalEndings[ordinals.select(dayOfMonth)] ?? 'th'}`;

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

/** A schedule in words, such as "Monthly, on the 1st, between 02:00 and 05:00". The times are those in the schedule: see `describeShown` and `describeInUtc`. */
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
    'A window needs a start and an end',
  );

/** One schedule: of Fleet itself or the default of all machines when `machineId` is null, and else of one machine. */
export const scheduleTargetSchema = z.strictObject({
  taskKey: z.enum([...fleetTaskKeys, ...machineTaskKeys]),
  machineId: idSchema.nullable(),
});
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

export const previewScheduleSchema = scheduleTargetSchema.extend({ timing: timingSchema });
const scheduleValuesSchema = z.strictObject({ enabled: z.boolean(), timing: timingSchema });
export const saveScheduleSchema = scheduleTargetSchema.extend(formChangeSchema(scheduleValuesSchema).shape);
export type ScheduleChange = ScheduleTarget & z.infer<typeof scheduleValuesSchema>;

const runsThatMayFail = 3;
const shortestLimitSeconds = 5 * minute;

/**
 * From which age on data counts as old, in milliseconds, when it is read every `intervalSeconds`. The only source of such a limit. Two
 * readings in a row can fail, and a service that is read all the time gets 5 minutes. For what is read on a schedule, use
 * `readOldestAcceptable` in `src/server/schedules/schedules.ts`, which knows what the owner chose.
 */
export const oldestAcceptable = (intervalSeconds: number): number =>
  Math.max(runsThatMayFail * intervalSeconds, shortestLimitSeconds) * millisecondsPerSecond;
