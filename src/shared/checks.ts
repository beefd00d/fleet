import { z } from 'zod';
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
  title: string;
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
    severity: 'critical',
    fix: 'close_public_ssh',
    appliesFrom: 'always',
    isQuick: true,
  },
  ssh_listening: {
    area: 'ssh',
    title: 'SSH listens only on its own port',
    severity: 'critical',
    fix: 'run_sshd_role',
    appliesFrom: 'always',
  },
  ssh_logins: {
    area: 'ssh',
    title: 'Logins as root and with a password are off',
    severity: 'critical',
    fix: 'run_sshd_role',
    appliesFrom: 'always',
  },
  ssh_keys: {
    area: 'ssh',
    title: 'No unexpected SSH keys',
    severity: 'critical',
    fix: 'remove_key',
    appliesFrom: 'reviewed',
  },
  ssh_setup_key: {
    area: 'ssh',
    title: "Fleet's key for the setup is gone",
    severity: 'critical',
    fix: 'remove_setup_key',
    appliesFrom: 'always',
  },
  firewall_on: {
    area: 'firewall',
    title: 'The firewall is on and starts with the machine',
    severity: 'critical',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
    isQuick: true,
  },
  firewall_defaults: {
    area: 'firewall',
    title: 'The firewall refuses what no rule allows, over IPv4 and IPv6',
    severity: 'critical',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
  firewall_rules: {
    area: 'firewall',
    title: 'The rules of the firewall are unchanged',
    severity: 'critical',
    fix: 'run_firewall_rules_role',
    appliesFrom: 'reviewed',
  },
  firewall_docker_rules: {
    area: 'firewall',
    title: 'The rules for Docker are in place',
    severity: 'critical',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
  exposure_from_outside: {
    area: 'exposure',
    title: 'No unexpected port answers from outside',
    severity: 'critical',
    fix: null,
    appliesFrom: 'reviewed',
  },
  exposure_programs: {
    area: 'exposure',
    title: 'No new program listens on a public address',
    severity: 'critical',
    fix: null,
    appliesFrom: 'reviewed',
  },
  exposure_containers: {
    area: 'exposure',
    title: 'No new port of a container is public',
    severity: 'critical',
    fix: 'stop_container',
    appliesFrom: 'reviewed',
  },
  accounts_logins: {
    area: 'accounts',
    title: 'No new users who can log in',
    severity: 'critical',
    fix: 'lock_user',
    appliesFrom: 'reviewed',
  },
  accounts_sudo: {
    area: 'accounts',
    title: 'No new rights to become root',
    severity: 'critical',
    fix: 'lock_user',
    appliesFrom: 'reviewed',
  },
  tailscale_connected: {
    area: 'tailscale',
    title: 'Tailscale is connected',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  tailscale_ssh: {
    area: 'tailscale',
    title: 'Tailscale SSH is on',
    severity: 'warning',
    fix: 'run_tailscale_role',
    appliesFrom: 'always',
  },
  tailscale_tag: {
    area: 'tailscale',
    title: 'The machine has the right tag',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  tailscale_key: {
    area: 'tailscale',
    title: 'The Tailscale key does not expire soon',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  updates_security: {
    area: 'updates',
    title: 'Security updates are installed in time',
    severity: 'warning',
    fix: 'install_updates',
    appliesFrom: 'always',
  },
  updates_automatic: {
    area: 'updates',
    title: 'Automatic updates run and work',
    severity: 'warning',
    fix: 'run_automatic_updates_role',
    appliesFrom: 'always',
  },
  updates_restart: {
    area: 'updates',
    title: 'No restart is needed for long',
    severity: 'warning',
    fix: 'restart_machine',
    appliesFrom: 'always',
  },
  updates_support: {
    area: 'updates',
    title: 'The system is supported',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  services_fail2ban: {
    area: 'services',
    title: 'fail2ban runs',
    severity: 'warning',
    fix: 'run_sshd_role',
    appliesFrom: 'always',
  },
  services_docker: {
    area: 'services',
    title: 'Docker runs',
    severity: 'warning',
    fix: 'run_docker_role',
    appliesFrom: 'always',
  },
  services_pulse_agent: {
    area: 'services',
    title: 'The Pulse agent runs',
    severity: 'warning',
    fix: 'run_pulse_agent_role',
    appliesFrom: 'reviewed',
  },
  services_journal: {
    area: 'services',
    title: 'The journal is saved to disk',
    severity: 'warning',
    fix: null,
    appliesFrom: 'always',
  },
  services_clock: {
    area: 'services',
    title: 'The clock is right',
    severity: 'warning',
    fix: 'start_time_sync',
    appliesFrom: 'always',
  },
  hostname: {
    area: 'hostname',
    title: 'The hostname is the name in Fleet',
    severity: 'warning',
    fix: 'set_hostname',
    appliesFrom: 'always',
  },
  dns_names: {
    area: 'dns',
    title: 'The names in DNS point at the machine',
    severity: 'warning',
    fix: 'update_names',
    appliesFrom: 'always',
  },
  recovery_restore_ssh: {
    area: 'recovery',
    title: 'fleet-restore-ssh is there and unchanged',
    severity: 'notice',
    fix: 'run_firewall_role',
    appliesFrom: 'always',
  },
} as const satisfies Record<string, CheckDefinition>;

export type CheckKey = keyof typeof checkDefinitions;
export const checkKeys = Object.keys(checkDefinitions) as [CheckKey, ...CheckKey[]];
export const checkKeySchema = z.enum(checkKeys);
export const isCheckKey = (key: string): key is CheckKey => checkKeySchema.safeParse(key).success;

/** One thing that is not as expected. A check can find several, such as two new users. */
export const checkDifferenceSchema = z.object({
  /** The same thing keeps its ID from one check to the next, such as `user:sam`. It decides whether a finding is new. */
  id: z.string(),
  severity: checkSeveritySchema,
  /** As the owner reads it. Null when nothing was expected there. */
  expected: z.string().nullable(),
  /** Null when what was expected is missing. */
  actual: z.string().nullable(),
  firstSeenAt: z.iso.datetime(),
  /** What it means, in plain words. */
  meaning: z.string(),
});
export type CheckDifference = z.infer<typeof checkDifferenceSchema>;
