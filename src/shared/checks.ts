import { z } from 'zod';
import { formChangeSchema } from './formChange';
import { idSchema } from './formats';
import { checkSeveritySchema, type CheckSeverity } from './values';

// The scheduled checks of a machine. The keys are in `expected_state.check_key` and `check_result.check_key`.

export const checkAreas = {
  ssh: 'SSH',
  firewall: 'Firewall',
  exposure: 'Exposure',
  accounts: 'Accounts',
  tailscale: 'Tailscale',
  updates: 'Updates',
  services: 'Services',
  hostname: 'Hostname',
  dns: 'DNS',
  recovery: 'Recovery',
  storage: 'Storage',
  truenas: 'TrueNAS',
  hardware: 'Hardware and filesystems',
  performance: 'Performance',
} as const;
export type CheckArea = keyof typeof checkAreas;

/** What **Fix it** does. Each is one job of the type `fix_check`, or starts the job that exists for it. */
export const fixActions = [
  /** The job `lock_down_machine`. */
  'close_public_ssh',
  /** Only the matching tasks of the role `base`: the whole role installs all updates and may restart the machine. */
  'set_hostname',
  'start_time_sync',
  /** These run the role with the same name again. */
  'run_sshd_role',
  'run_tailscale_role',
  'run_firewall_role',
  'run_docker_role',
  'run_audit_role',
  'run_pulse_agent_role',
  'run_automatic_updates_role',
  /** Puts back the rules that the owner made in Fleet. */
  'run_firewall_rules_role',
  /** Takes out the one key and keeps a copy. Never one of Fleet or of Dokploy. */
  'remove_key',
  /** Takes out the key that Fleet's setup leaves only until its end. */
  'remove_setup_key',
  /** Locks and expires the user, and deletes nothing. Never the admin user. */
  'lock_user',
  /** Never a service of Swarm. */
  'stop_container',
  /** The job `install_updates`. */
  'install_updates',
  /** The job `restart_machine`. */
  'restart_machine',
  /** The job `update_names`. */
  'update_names',
] as const;
export type FixAction = (typeof fixActions)[number];

export interface CheckDefinition {
  area: CheckArea;
  /** What is right, as in the list of everything that is as expected. */
  title: string;
  /** What is wrong, in place of the title wherever a finding is shown. */
  problemTitle: string;
  severity: CheckSeverity;
  /** Null when only the owner can put it right. */
  fix: FixAction | null;
  /**
   * `always` for a rule that holds for every machine that Fleet has set up. `reviewed` when it is compared with what the machine had,
   * so that it counts only once a setup or the owner has said that this was right. Until then it is "not reviewed".
   */
  appliesFrom: 'always' | 'reviewed';
  /** Also part of the quick check. */
  isQuick?: boolean;
}

export const checkDefinitions = {
  ssh_public_ports: {
    area: 'ssh',
    title: 'Public SSH is closed',
    problemTitle: 'Public SSH is open',
    severity: 'critical',
    fix: 'close_public_ssh',
    appliesFrom: 'always',
    isQuick: true,
  },
  ssh_listening: {
    area: 'ssh',
    title: 'SSH listens only on its own port',
    problemTitle: 'SSH also listens on another port',
    severity: 'critical',
    fix: 'run_sshd_role',
    appliesFrom: 'always',
  },
  ssh_logins: {
    area: 'ssh',
    title: 'Root and password logins are disabled',
    problemTitle: 'Root or password logins are possible',
    severity: 'critical',
    fix: 'run_sshd_role',
    appliesFrom: 'always',
  },
  ssh_keys: {
    area: 'ssh',
    title: 'No unexpected SSH keys',
    problemTitle: 'Unexpected SSH key',
    severity: 'critical',
    fix: 'remove_key',
    appliesFrom: 'reviewed',
  },
  ssh_setup_key: {
    area: 'ssh',
    title: "Fleet's setup key has been removed",
    problemTitle: "Fleet's setup key is still there",
    severity: 'critical',
    fix: 'remove_setup_key',
    appliesFrom: 'always',
  },
  firewall_on: {
    area: 'firewall',
    title: 'The firewall is on and starts at boot',
    problemTitle: 'The firewall is off or does not start at boot',
    severity: 'critical',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
    isQuick: true,
  },
  firewall_defaults: {
    area: 'firewall',
    title: 'The firewall blocks everything that no rule allows, over IPv4 and IPv6',
    problemTitle: 'The firewall lets in more than its rules allow',
    severity: 'critical',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
  firewall_rules: {
    area: 'firewall',
    title: 'The firewall rules are unchanged',
    problemTitle: 'The firewall rules changed',
    severity: 'critical',
    fix: 'run_firewall_rules_role',
    appliesFrom: 'reviewed',
  },
  firewall_docker_rules: {
    area: 'firewall',
    title: 'The rules for Docker are in place',
    problemTitle: 'The rules for Docker are not in place',
    severity: 'critical',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
  firewall_package_guard: {
    area: 'firewall',
    title: 'Package updates cannot open SSH',
    problemTitle: 'Package updates could open SSH',
    severity: 'warning',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
  exposure_from_outside: {
    area: 'exposure',
    title: 'No unexpected port responds from outside',
    problemTitle: 'An unexpected port responds from outside',
    severity: 'critical',
    fix: null,
    appliesFrom: 'reviewed',
  },
  exposure_programs: {
    area: 'exposure',
    title: 'No new program listens on a public address',
    problemTitle: 'A new program listens on a public address',
    severity: 'critical',
    fix: null,
    appliesFrom: 'reviewed',
  },
  exposure_containers: {
    area: 'exposure',
    title: 'No new container port is public',
    problemTitle: 'A new container port is public',
    severity: 'critical',
    fix: 'stop_container',
    appliesFrom: 'reviewed',
  },
  exposure_home_ports: {
    area: 'exposure',
    title: 'No unexpected port responds at the home address',
    problemTitle: 'An unexpected port responds at the home address',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  accounts_logins: {
    area: 'accounts',
    title: 'No new users who can log in',
    problemTitle: 'A new user can log in',
    severity: 'critical',
    fix: 'lock_user',
    appliesFrom: 'reviewed',
  },
  accounts_sudo: {
    area: 'accounts',
    title: 'No new ways to become root',
    problemTitle: 'There is a new way to become root',
    severity: 'critical',
    fix: 'lock_user',
    appliesFrom: 'reviewed',
  },
  tailscale_connected: {
    area: 'tailscale',
    title: 'Tailscale is connected',
    problemTitle: 'Tailscale is not connected',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  tailscale_ssh: {
    area: 'tailscale',
    title: 'Tailscale SSH is on',
    problemTitle: 'Tailscale SSH is off',
    severity: 'warning',
    fix: 'run_tailscale_role',
    appliesFrom: 'always',
  },
  tailscale_tag: {
    area: 'tailscale',
    title: 'The machine has the correct tag',
    problemTitle: 'The machine has the wrong tag',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  tailscale_key: {
    area: 'tailscale',
    title: 'The Tailscale key does not expire soon',
    problemTitle: 'The Tailscale key has expired or expires soon',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  updates_security: {
    area: 'updates',
    title: 'Security updates are installed in time',
    problemTitle: 'Security updates are overdue',
    severity: 'warning',
    fix: 'install_updates',
    appliesFrom: 'always',
  },
  updates_automatic: {
    area: 'updates',
    title: 'Automatic updates run and succeed',
    problemTitle: 'Automatic updates do not work',
    severity: 'warning',
    fix: 'run_automatic_updates_role',
    appliesFrom: 'always',
  },
  updates_restart: {
    area: 'updates',
    title: 'No restart is overdue',
    problemTitle: 'A restart is overdue',
    severity: 'warning',
    fix: 'restart_machine',
    appliesFrom: 'always',
  },
  updates_support: {
    area: 'updates',
    title: 'The operating system is supported',
    problemTitle: 'Support for the operating system has ended or ends soon',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  services_fail2ban: {
    area: 'services',
    title: 'fail2ban runs',
    problemTitle: 'fail2ban has a problem',
    severity: 'warning',
    fix: 'run_sshd_role',
    appliesFrom: 'always',
  },
  services_docker: {
    area: 'services',
    title: 'Docker runs',
    problemTitle: 'Docker has a problem',
    severity: 'warning',
    fix: 'run_docker_role',
    appliesFrom: 'always',
  },
  services_pulse_agent: {
    area: 'services',
    title: 'The Pulse agent runs',
    problemTitle: 'The Pulse agent has a problem',
    severity: 'warning',
    fix: 'run_pulse_agent_role',
    appliesFrom: 'always',
  },
  services_vlagent: {
    area: 'services',
    title: 'The log agent runs',
    problemTitle: 'The log agent has a problem',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  services_journal_upload: {
    area: 'services',
    title: 'The journal is sent to the log agent',
    problemTitle: 'The journal does not reach the log agent',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  services_journal: {
    area: 'services',
    title: 'The journal is saved to disk',
    problemTitle: 'The journal is not saved to disk',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  services_clock: {
    area: 'services',
    title: 'The clock is correct',
    problemTitle: 'The clock may be wrong',
    severity: 'warning',
    fix: 'start_time_sync',
    appliesFrom: 'always',
  },
  hostname: {
    area: 'hostname',
    title: 'The hostname is the name in Fleet',
    problemTitle: 'The hostname is not the name in Fleet',
    severity: 'warning',
    fix: 'set_hostname',
    appliesFrom: 'always',
  },
  dns_names: {
    area: 'dns',
    title: 'The DNS names point at the machine',
    problemTitle: 'A DNS name does not point at the machine',
    severity: 'warning',
    fix: 'update_names',
    appliesFrom: 'always',
  },
  recovery_restore_ssh: {
    area: 'recovery',
    title: 'fleet-restore-ssh is present and unchanged',
    problemTitle: 'fleet-restore-ssh is missing or was changed',
    severity: 'notice',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
  // After all checks that read the answer of the program, because they note what it did not say.
  audit_program: {
    area: 'services',
    title: 'The checks program reports everything that Fleet needs',
    problemTitle: 'The checks program is older than Fleet',
    severity: 'warning',
    fix: 'run_audit_role',
    appliesFrom: 'always',
  },
  // Only for a TrueNAS system. Pulse answers them, or its own API when Fleet has a key.
  truenas_pools: {
    area: 'storage',
    title: 'The pools are healthy',
    problemTitle: 'A pool has a problem',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  truenas_disks: {
    area: 'storage',
    title: 'The pool disks are healthy',
    problemTitle: 'A pool disk has a problem',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  truenas_replication: {
    area: 'storage',
    title: 'The replications work',
    problemTitle: 'A replication does not work',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  truenas_alerts: {
    area: 'truenas',
    title: 'TrueNAS has no critical alert',
    problemTitle: 'TrueNAS has a critical alert',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  truenas_access: {
    area: 'truenas',
    title: 'Fleet has read-only access to TrueNAS',
    problemTitle: 'Fleet does not have read-only access to TrueNAS',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  // Each of these is judged by a task of its own: see `ownTaskCheckKeys`.
  hardware_disks: {
    area: 'hardware',
    title: 'No disk is failing or worn',
    problemTitle: 'A disk has a problem',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_disk_tests: {
    area: 'hardware',
    title: 'The disk self-tests pass',
    problemTitle: 'The disk self-tests do not pass',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_raid: {
    area: 'hardware',
    title: 'Every RAID array is complete',
    problemTitle: 'A RAID array has a problem',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_filesystems: {
    area: 'hardware',
    title: 'No filesystem has errors',
    problemTitle: 'A filesystem has errors',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_read_only: {
    area: 'hardware',
    title: 'No disk has become read-only',
    problemTitle: 'A disk has become read-only',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_disk_errors: {
    area: 'hardware',
    title: 'The kernel reports no disk errors',
    problemTitle: 'The kernel may have reported disk errors',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_memory: {
    area: 'hardware',
    title: 'The memory has no errors',
    problemTitle: 'The memory has errors',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_temperature: {
    area: 'hardware',
    title: 'Nothing overheats',
    problemTitle: 'Something overheats',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_crashes: {
    area: 'hardware',
    title: 'No unexpected restarts and no memory shortage',
    problemTitle: 'There were unexpected restarts or a memory shortage',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  hardware_scrubs: {
    area: 'hardware',
    title: 'ZFS and Btrfs data was verified recently',
    problemTitle: 'ZFS or Btrfs data was not verified recently',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  sftp_host_key: {
    area: 'storage',
    title: 'The storage fingerprint is unchanged',
    problemTitle: 'The storage fingerprint changed',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  sftp_login: {
    area: 'storage',
    title: 'The login to the storage works',
    problemTitle: 'Fleet cannot use the storage',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  sftp_space: {
    area: 'storage',
    title: 'The storage has enough space',
    problemTitle: 'The storage is getting full',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  sftp_folders: {
    area: 'storage',
    title: 'New files arrive in the watched folders',
    problemTitle: 'New files are missing in a watched folder',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  // Judged by a task of its own too. One difference for each log server, and those of the log server on the machine itself.
  logs_silent: {
    area: 'services',
    title: 'The logs arrive on the log servers',
    problemTitle: 'There is a problem with the logs',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  // Judged by tasks of their own too. One difference for each name.
  https_certificate: {
    area: 'services',
    title: 'The sites show valid certificates',
    problemTitle: 'A site has a problem with its certificate',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  private_name_refused: {
    area: 'exposure',
    title: 'Private names are refused from the internet',
    problemTitle: 'A private name responds from the internet',
    severity: 'critical',
    fix: null,
    appliesFrom: 'always',
  },
  benchmark_results: {
    area: 'performance',
    title: 'The benchmarks are not slower than before',
    problemTitle: 'The benchmarks are slower than before',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
} as const satisfies Record<string, CheckDefinition>;

export type CheckKey = keyof typeof checkDefinitions;
export const checkKeys = Object.keys(checkDefinitions) as [CheckKey, ...CheckKey[]];
/** Judged only when `home_ports_check` has looked at the home of a gateway. A check of the machine itself says nothing about it. */
export const homePortsCheckKey = 'exposure_home_ports' satisfies CheckKey;
export const checkKeySchema = z.enum(checkKeys);
export const trueNasCheckKeys = [
  'truenas_pools',
  'truenas_disks',
  'truenas_replication',
  'truenas_alerts',
  'truenas_access',
] as const satisfies CheckKey[];
export const hardwareCheckKeys = [
  'hardware_disks',
  'hardware_disk_tests',
  'hardware_raid',
  'hardware_filesystems',
  'hardware_read_only',
  'hardware_disk_errors',
  'hardware_memory',
  'hardware_temperature',
  'hardware_crashes',
  'hardware_scrubs',
] as const satisfies CheckKey[];
export const sftpCheckKeys = [
  'sftp_host_key',
  'sftp_login',
  'sftp_space',
  'sftp_folders',
] as const satisfies CheckKey[];
export const logSilenceCheckKey = 'logs_silent' satisfies CheckKey;
export const certificateCheckKey = 'https_certificate' satisfies CheckKey;
export const privateNameCheckKey = 'private_name_refused' satisfies CheckKey;
export const benchmarkCheckKey = 'benchmark_results' satisfies CheckKey;
/** The full check leaves them out, because only a task of their own knows what they are judged from. */
export const ownTaskCheckKeys: readonly CheckKey[] = [
  homePortsCheckKey,
  ...hardwareCheckKeys,
  ...sftpCheckKeys,
  logSilenceCheckKey,
  certificateCheckKey,
  privateNameCheckKey,
  benchmarkCheckKey,
];
/** What the look from outside answers, and the only checks of a machine that Fleet never logs in to. */
export const outsideCheckKeys = ['ssh_public_ports', 'exposure_from_outside'] as const satisfies CheckKey[];
export const isCheckKey = (key: string): key is CheckKey => checkKeySchema.safeParse(key).success;

/** When it is about the same thing, one of the numbers is lower than before and none is higher, a finding got better, which is no news. */
export const harmSchema = z.object({
  /** An ID can stand for another thing later, such as a place for the disk that is mounted there. */
  of: z.string(),
  numbers: z.array(z.number()),
});
export type Harm = z.infer<typeof harmSchema>;

/** One thing that is not as expected. A check can find several, such as two new users. */
export const checkDifferenceSchema = z.object({
  /** The same thing keeps its ID from one check to the next, such as `user:sam`. It decides whether a finding is new. */
  id: z.string(),
  severity: checkSeveritySchema,
  /** As the owner reads it. Null when nothing was expected there. */
  expected: z.string().nullable(),
  /** Null when what was expected is missing. */
  actual: z.string().nullable(),
  /**
   * What is wrong, without the name of the thing, which can change. Where both have one, only it decides whether a finding is new. So
   * everything that makes the finding worse must be in it: with a `state` that is always the same, each change of `actual` is silent, also
   * for what the owner accepted.
   */
  state: z.string().optional(),
  /** How bad it is, beside `state`. */
  harm: harmSchema.optional(),
  firstSeenAt: z.iso.datetime(),
  /** Only when it changed while it was open, which starts `firstSeenAt` again: since when something with this ID is open without a break. */
  openSince: z.iso.datetime().optional(),
  /** What it means, in plain words. */
  meaning: z.string(),
  /** Of a port that answered from outside: `<address> <port>` of each place. It ends only when each was tried again. */
  answeredAt: z.array(z.string()).optional(),
  /** SSH listens over IPv6 too, and nobody tried it from outside. Only for the text: it never makes another finding. */
  isIpv6Untested: z.boolean().optional(),
  /** The owner said in a review that it is not expected. So no job of Fleet can make it expected again. */
  isRejected: z.boolean().optional(),
  /** With `isRejected`: it is no longer what the owner looked at. */
  hasChangedSinceReview: z.boolean().optional(),
});
/** Before what it means, for what the owner unticked in a review. */
export const rejectedText = 'You said that this is not expected when you reviewed the list.';
export type CheckDifference = z.infer<typeof checkDifferenceSchema>;

/** Tried from outside on every public address, beside the ports that the machine itself says are in use or allowed. */
export const portsTriedFromOutside = [22, 5822, 80, 443, 3000, 8006] as const;

/** After this time a check that cannot run is a warning of its own. */
export const longestUnknownMilliseconds = 24 * 60 * 60 * 1000;

/**
 * What a page shows. The database has only `ok`, `changed` and `unknown`: with `not_reviewed` nobody has said yet that what was found is
 * right, and with `not_checked` a part was left out, such as IPv6 without a machine that can look. Neither is ever called right.
 */
export const shownCheckStates = ['changed', 'unknown', 'not_reviewed', 'not_checked', 'ok'] as const;
export type ShownCheckState = (typeof shownCheckStates)[number];

const longestReason = 500;
/** One for each thing that was shown, and one for a whole list. */
export const seenMarkSchema = z.string().regex(/^[0-9a-f]{64}$/);
const mostSeenMarks = 2000;

export const acceptCheckSchema = z.strictObject({
  machineId: idSchema,
  checkKey: checkKeySchema,
  reason: z.string().trim().min(1, 'Enter why this is expected').max(longestReason),
  /** `mark` of everything that the owner saw. Nothing else is accepted. */
  seen: z.array(seenMarkSchema).min(1).max(mostSeenMarks),
  /** With the mark of a whole list: the lines of it that the owner does not expect. */
  unexpected: z.array(seenMarkSchema).max(mostSeenMarks).default([]),
});
export type CheckAcceptance = z.input<typeof acceptCheckSchema>;

/** All machines without one. */
export const checkNowSchema = z.strictObject({ machineId: idSchema.nullable() });
export const chooseOutsideMachineSchema = formChangeSchema(idSchema.nullable());

export interface ShownDifference extends Omit<CheckDifference, 'firstSeenAt'> {
  /** `actual` in the words of the owner. `actual` itself is compared, so its words never change. */
  found: string | null;
  /** Ready to show, as every other moment here. */
  firstSeenAt: string;
  /** Stands for exactly this finding. Send it back to accept it. */
  mark: string;
  /** Whether **Fix it** is there. The server refuses a fix by the same rule. */
  canFix: boolean;
}

export const describeListsToReview = (count: number) => `${count} ${count === 1 ? 'list' : 'lists'} to review`;

export interface ReviewLine {
  text: string;
  /** Where it comes from, as far as Fleet can tell. */
  hint: string | null;
  mark: string;
}

export interface ShownCheck {
  machineId: string;
  machineName: string;
  key: CheckKey;
  title: string;
  area: CheckArea;
  state: ShownCheckState;
  /** Of the worst thing that is open, or of the check itself. */
  severity: CheckSeverity;
  /** What to do about all that is open, once for the check, or null. */
  advice: string | null;
  /** With `unknown`, those that were open when the check ran last. */
  differences: ShownDifference[];
  /** Why the check could not run or what it left out, as a sentence, or null. */
  note: string | null;
  unknownSince: string | null;
  /** It could not run for longer than `longestUnknownMilliseconds`. */
  isUnknownTooLong: boolean;
  /** For `not_reviewed`: what the owner is asked to look at. */
  review: { lines: ReviewLine[]; mark: string; isAfterSetup: boolean } | null;
  /** What was accepted last, and by whom it was said. Null when nothing was. */
  accepted: { by: 'setup' | 'owner'; reason: string | null; at: string } | null;
  checkedAt: string;
}

export interface CheckHistoryEntry {
  id: string;
  machineId: string | null;
  machineName: string | null;
  message: string;
  actor: string;
  at: string;
}

export interface MachineChecks {
  /** Not a machine that the owner only wrote down, or that is not set up yet. */
  isChecked: boolean;
  checks: ShownCheck[];
  /** Fleet only monitors it and the owner has not asked for the checks of its firewall. */
  isFirewallSkipped: boolean;
  /** A check was asked for or runs now. */
  isChecking: boolean;
}

export interface ChecksPage {
  /** Without those that are right. */
  checks: ShownCheck[];
  /** How many machines have results. */
  checkedMachines: number;
  history: CheckHistoryEntry[];
  /** Machines that Fleet checks and that have no result yet. */
  waiting: { id: string; name: string }[];
  isChecking: boolean;
  /** Public addresses can go unchecked, because no machine was chosen that looks at those of the central machine and at IPv6. */
  hasOutsideMachine: boolean;
}

export interface OutsideMachineChoice {
  chosen: { id: string; name: string } | null;
  /** Why the chosen one cannot look at the moment, or null. */
  problem: string | null;
  candidates: { id: string; name: string }[];
}
