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
] as const;
export type FleetTaskKey = (typeof fleetTaskKeys)[number];

/** The tasks that run once for each machine. A machine can have a schedule of its own. */
export const machineTaskKeys = ['full_check', 'quick_check', 'automatic_updates', 'restart_window'] as const;
export type MachineTaskKey = (typeof machineTaskKeys)[number];

export type TaskKey = FleetTaskKey | MachineTaskKey;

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
    isBuilt: false,
  },
  notifications_send: {
    title: 'Send notifications',
    first: every(30),
    ...serviceMinimum,
    isBuilt: false,
    integration: 'notifications',
  },
  pulse_read: {
    title: 'Read Pulse',
    first: every(30),
    ...serviceMinimum,
    isBuilt: false,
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
    isBuilt: false,
    offWarning: 'Fleet notices later when SSH is public or the firewall is off',
  },
  automatic_updates: {
    title: 'Automatic security updates',
    first: every(day),
    ...dailyMinimum,
    isBuilt: false,
    isKeptByMachine: true,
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

const runsThatMayFail = 3;
const shortestLimitSeconds = 5 * minute;

/**
 * From which age on data counts as old, in milliseconds, when it is read every `intervalSeconds`. The only source of such a limit. Two
 * readings in a row can fail, and a service that is read all the time gets 5 minutes. For what is read on a schedule, use
 * `readOldestAcceptable` in `src/server/schedules/schedules.ts`, which knows what the owner chose.
 */
export const oldestAcceptable = (intervalSeconds: number): number =>
  Math.max(runsThatMayFail * intervalSeconds, shortestLimitSeconds) * millisecondsPerSecond;
