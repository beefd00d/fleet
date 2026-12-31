import { z } from 'zod';
import type { WaitingPackage } from './documents';
import { idSchema } from './formats';

// The updates of the systems of the machines. The updates of Fleet itself are in `updates.ts`.

/** `security` is what the automatic updates install too. */
export const updateScopeSchema = z.enum(['security', 'all']);
export type UpdateScope = z.infer<typeof updateScopeSchema>;

export const installUpdatesSchema = z.strictObject({ machineId: idSchema, scope: updateScopeSchema });
export type UpdatesInstall = z.infer<typeof installUpdatesSchema>;

export const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time such as 03:40');

/** What a machine is told about its automatic updates. */
export const automaticUpdatesSchema = z.strictObject({
  isOn: z.boolean(),
  /** In the timezone of the settings. Null for the time of the system, which differs by machine. */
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
    timezone: string;
    /** Why the machine does not have it like that yet, or null when it does. */
    notApplied: string | null;
    /** What the machine itself says. Null when it did not say. */
    isOnThere: boolean | null;
  } | null;
  /** Why Fleet installs and restarts nothing there, or null. */
  problem: string | null;
  /** What the owner runs on a machine that Fleet only shows. */
  commands: { title: string; text: string }[];
}
