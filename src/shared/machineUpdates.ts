import { z } from 'zod';
import type { WaitingPackage } from './documents';
import { idSchema } from './formats';
import type { TrueNasSource } from './trueNas';

// The updates of the systems of the machines. The updates of Fleet itself are in `updates.ts`.

/** `security` is what the automatic updates install too. */
export const updateScopeSchema = z.enum(['security', 'all']);
export type UpdateScope = z.infer<typeof updateScopeSchema>;

export const installUpdatesSchema = z.strictObject({ machineId: idSchema, scope: updateScopeSchema });
export type UpdatesInstall = z.infer<typeof installUpdatesSchema>;

/** They are all in the address of one request. */
const mostMachinesAtOnce = 200;
/** The order is that of the page, whatever the order here. */
export const updateRunSchema = z.strictObject({
  machineIds: z.array(idSchema).min(1).max(mostMachinesAtOnce),
  scope: updateScopeSchema,
});
export type UpdateRunStart = z.infer<typeof updateRunSchema>;

/** What the owner sees before the updates of several machines start. */
export interface UpdateRunPreview {
  /** In the order in which they are updated. */
  machines: { id: string; name: string; packages: string[]; leftOut: string[]; interruptions: string[] }[];
  /** Why they cannot start, or null. */
  problem: string | null;
}

/** `cut_off` was installed or begun when the run ended, and nobody has looked at the machine since. */
export type UpdateRunState = 'waiting' | 'installing' | 'checking' | 'done' | 'failed' | 'not_started' | 'cut_off';

/** The updates of several machines, one after the other. */
export interface UpdateRun {
  jobId: string;
  isActive: boolean;
  startedAt: string;
  scope: UpdateScope;
  machines: {
    id: string;
    name: string;
    state: UpdateRunState;
    note: string | null;
    /** The job that installs them there. */
    jobId: string | null;
  }[];
}

export const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time such as 03:40');

/** What a machine is told about its automatic updates. */
export const automaticUpdatesSchema = z.strictObject({
  isOn: z.boolean(),
  /** In UTC. Null for the time of the system, which differs by machine. */
  time: timeOfDaySchema.nullable(),
});
export type AutomaticUpdates = z.infer<typeof automaticUpdatesSchema>;

export const saveAutomaticUpdatesSchema = automaticUpdatesSchema.extend({ machineId: idSchema });
export type AutomaticUpdatesChange = z.infer<typeof saveAutomaticUpdatesSchema>;

/**
 * The beginnings of the names that automatic updates leave out, as in `52fleet-unattended-upgrades` of the role: a test compares them.
 * Updating Docker restarts the containers, and Tailscale is the way in.
 */
export const leftOutPackages = ['docker', 'containerd', 'runc', 'tailscale'] as const;
export const isLeftOut = (name: string) => leftOutPackages.some((start) => name.startsWith(start));

const interruptions: readonly { packages: RegExp; consequence: string }[] = [
  { packages: /^(docker|containerd|runc)/, consequence: 'Docker restarts, and with it the containers on the machine' },
  {
    packages: /^tailscale/,
    consequence: 'Tailscale restarts, so the connection to the machine breaks for some seconds',
  },
  { packages: /^openssh-server/, consequence: 'The SSH server restarts. Open sessions stay' },
  {
    packages: /^(libc6|libssl|openssl|systemd|libsystemd|dbus)/,
    consequence: 'Services that use the changed libraries can restart, which is most of them',
  },
];

/** What stops for a moment while these packages are installed, as whole sentences. */
export const listInterruptions = (names: readonly string[]): string[] =>
  interruptions
    .filter(({ packages }) => names.some((name) => packages.test(name)))
    .map(({ consequence }) => consequence);

export interface SystemSupport {
  /** `unknown` for a system that `data/os-support.json` does not have, or without a date there. */
  state: 'supported' | 'ends_soon' | 'ended' | 'unknown';
  /** Ready to show. */
  endsOn: string | null;
}

/** The updates of a TrueNAS system come as a whole, and only TrueNAS itself installs them. */
export interface TrueNasUpdates {
  source: TrueNasSource;
  version: string;
  /** Null when it has the newest one, or when `problem` says why nobody knows. */
  newVersion: string | null;
  problem: string | null;
  readAt: string;
  /** False when Fleet has not read it for longer than its schedule explains. */
  isCurrent: boolean;
}

/** The updates of one machine, for its page. Moments are ready to show. */
export interface MachineUpdates {
  /** Null when no audit has looked for updates yet. */
  found: {
    checkedAt: string;
    /** Null when the machine could not tell, which is not zero. */
    securityCount: number | null;
    otherCount: number | null;
    packages: (Omit<WaitingPackage, 'firstSeenAt'> & { waitsSince: string })[];
    listsRefreshedAt: string | null;
    /** The package lists are too old, or nobody knows how old, so nobody can say what waits. */
    areListsOld: boolean;
    restartNeeded: boolean | null;
    restartNeededSince: string | null;
    restartReasons: string[];
    /** Fleet restarts it in its restart window. */
    hasRestartWindow: boolean;
    lastAutoRunAt: string | null;
    lastAutoSuccessAt: string | null;
    hasAutoRunFailed: boolean;
    newRelease: string | null;
    heldPackages: string[];
    paidPlanCount: number | null;
  } | null;
  support: SystemSupport & {
    systemName: string | null;
    source: string | null;
    /** When somebody compared the dates with their sources last. Null while that is recent enough. */
    outdatedSince: string | null;
  };
  /** Null for a machine whose automatic updates Fleet does not set. */
  automatic: {
    wanted: AutomaticUpdates;
    /** The one that the time is shown and entered in, and how far it is ahead of UTC now. */
    timezone: string;
    offsetMinutes: number;
    /** Why the machine does not have it like that yet, or null when it does. */
    notApplied: string | null;
    /** What the machine itself says. Null when it did not say. */
    isOnThere: boolean | null;
  } | null;
  /** Null for a machine that is no TrueNAS system, or that nobody has read yet. */
  trueNas: TrueNasUpdates | null;
  /** Why Fleet installs and restarts nothing there, or null. */
  problem: string | null;
  /** What the owner runs on a machine that Fleet only shows. */
  commands: { title: string; text: string }[];
}

/** The counts of the last look. */
export interface WaitingUpdates {
  /** Null when the machine could not tell, which is not zero. */
  security: number | null;
  other: number | null;
  /** The package lists are too old, or nobody knows how old, so nobody can say what waits. */
  areListsOld: boolean;
}

/** Updates that old lists show wait all the same. Only their zero proves nothing. */
export const countSecurityUpdates = (waiting: WaitingUpdates | null): number | null =>
  waiting?.security || (waiting && !waiting.areListsOld ? waiting.security : null);

/** What needs the owner first. */
export const updateUrgencies = ['critical', 'warning', 'unknown', 'waiting', 'none', 'offline', 'not_checked'] as const;
export type UpdateUrgency = (typeof updateUrgencies)[number];

interface SortableMoment {
  text: string;
  sortKey: number;
}

/** One machine on the page Updates. Moments are ready to show. */
export interface MachineUpdatesRow {
  id: string;
  name: string | null;
  identifier: string | null;
  isCentral: boolean;
  urgency: UpdateUrgency;
  /** Only what the spec warns about, the worst first. */
  reasons: string[];
  /** As in `MachineUpdates`. What comes after it says nothing then. */
  trueNas: TrueNasUpdates | null;
  /** Null when no audit has looked for updates yet. */
  waiting: WaitingUpdates | null;
  /** Security updates that wait for a paid plan, and are not in the counts. */
  paidPlanCount: number | null;
  listsRefreshedAt: string | null;
  restartNeeded: boolean | null;
  restartNeededSince: SortableMoment | null;
  lastAutoSuccess: SortableMoment | null;
  hasAutoRunFailed: boolean;
  supportState: SystemSupport['state'];
  supportEnds: SortableMoment | null;
  /** Whether Fleet may install updates there. */
  canInstall: boolean;
  /** Null for a machine whose automatic updates Fleet does not set. */
  automaticIsOn: boolean | null;
  /** Why the machine does not follow its schedule yet, or null. */
  notApplied: string | null;
}

export interface AllMachineUpdates {
  /** The most urgent first. */
  machines: MachineUpdatesRow[];
  /** When somebody compared the dates of support with their sources last. Null while that is recent enough. */
  supportDatesFrom: string | null;
  /** The one that goes on, or the last one of the last day. */
  run: UpdateRun | null;
}
