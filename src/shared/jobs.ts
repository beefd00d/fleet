import type { UpdateRun } from './machineUpdates';
import { z } from 'zod';
import { idSchema } from './formats';
import { fleetKeyTypeSchema, type AddressFamily, type SshAccessStatus } from './values';

// The contract between the pages, the server functions and the worker. See "Jobs" in `docs/architecture.md`.

export const jobTypes = [
  'read_host_key',
  'test_login',
  'set_up_machine',
  'set_up_proxmox_node',
  'lock_down_machine',
  'turn_off_first_login',
  'update_names',
  'read_domains',
  'check_service',
  'change_records',
  'point_name',
  'preview_change',
  'fix_check',
  'change_firewall',
  'install_updates',
  'apply_update_schedule',
  'install_pulse_agent',
  'restart_machine',
  'update_machines',
  'look_at_truenas',
  'set_up_truenas',
  'try_monitor',
  'read_sftp_host_key',
  'test_sftp_login',
  'run_benchmark',
  'register_in_dokploy',
  'test_dokploy_keys',
  'send_logs',
  'deploy_log_server',
  'test_log_servers',
  'read_log_errors',
  'issue_certificate',
  'deliver_certificate',
  'protect_private_name',
] as const;
export const jobTypeSchema = z.enum(jobTypes);
export type JobType = z.infer<typeof jobTypeSchema>;

export const jobTitles: Readonly<Record<JobType, string>> = {
  read_host_key: 'Read the fingerprint',
  test_login: 'Test the login',
  set_up_machine: 'Set up the machine',
  set_up_proxmox_node: 'Set up the Proxmox node',
  lock_down_machine: 'Close public SSH',
  turn_off_first_login: 'Turn off the initial user',
  update_names: 'Update the DNS names',
  read_domains: 'Read the domains',
  check_service: 'Check a service before pointing its name at a machine',
  change_records: 'Change DNS records',
  point_name: 'Point a name at a machine',
  preview_change: 'Preview a change',
  fix_check: 'Fix a finding',
  change_firewall: 'Change the firewall',
  install_updates: 'Install updates',
  apply_update_schedule: 'Change the schedule of automatic updates',
  install_pulse_agent: 'Install the Pulse agent',
  restart_machine: 'Restart the machine',
  update_machines: 'Install updates on several machines',
  look_at_truenas: 'Check TrueNAS before its setup',
  set_up_truenas: 'Set up TrueNAS',
  try_monitor: 'Test a monitor',
  read_sftp_host_key: 'Read the storage fingerprint',
  test_sftp_login: 'Test the storage login',
  run_benchmark: 'Run a benchmark',
  register_in_dokploy: 'Prepare the machine for Dokploy',
  test_dokploy_keys: 'Test the Dokploy API keys',
  send_logs: 'Send logs to the log servers',
  deploy_log_server: 'Install the log server',
  test_log_servers: 'Test a log server',
  read_log_errors: 'Read the latest errors',
  issue_certificate: 'Get a certificate',
  deliver_certificate: 'Deliver a certificate to the machine',
  protect_private_name: 'Close a private name to the internet',
};

/** The steps of each job, in the order in which they run. */
export const jobStepKeys = {
  read_host_key: ['read_host_key'],
  test_login: ['test_login'],
  set_up_machine: [
    'preflight',
    'dns',
    'base',
    'users',
    'tailscale',
    'verify_tailnet',
    'firewall',
    'docker',
    'logs',
    'facts',
    'lockdown',
    // Neither Dokploy nor Pulse may ever keep public SSH open.
    'dokploy',
    'pulse',
    'finalize',
  ],
  // Nothing that closes a way in comes before `verify_tailnet`.
  set_up_proxmox_node: [
    'preflight',
    'proxmox_repositories',
    'proxmox_clock',
    'proxmox_users',
    'tailscale',
    'verify_tailnet',
    'proxmox_ssh',
    'proxmox_firewall',
    'proxmox_api',
    'dns',
    'pulse',
    'logs',
    'facts',
    'finalize',
  ],
  lock_down_machine: ['lockdown'],
  turn_off_first_login: ['turn_off_first_login'],
  update_names: ['dns'],
  read_domains: ['read_domains'],
  check_service: ['check_service'],
  change_records: ['change_records'],
  point_name: ['change_records', 'wait_for_dns', 'test_site'],
  preview_change: ['preview_change'],
  fix_check: ['fix_check'],
  change_firewall: ['change_firewall'],
  install_updates: ['install_updates'],
  apply_update_schedule: ['apply_update_schedule'],
  install_pulse_agent: ['pulse'],
  restart_machine: ['restart_machine'],
  update_machines: ['update_machines'],
  look_at_truenas: ['look_at_truenas'],
  // The temporary key is deleted last, because everything before needs it.
  set_up_truenas: [
    'truenas_check',
    'truenas_tailscale',
    'truenas_user',
    'truenas_pulse',
    'truenas_logs',
    'truenas_temporary_key',
  ],
  try_monitor: ['try_monitor'],
  read_sftp_host_key: ['read_sftp_host_key'],
  test_sftp_login: ['test_sftp_login'],
  run_benchmark: ['run_benchmark'],
  // The same steps as in a setup.
  register_in_dokploy: ['dokploy'],
  test_dokploy_keys: ['test_dokploy_keys'],
  send_logs: ['logs'],
  deploy_log_server: ['deploy_log_server'],
  test_log_servers: ['test_log_servers'],
  read_log_errors: ['read_log_errors'],
  issue_certificate: ['issue_certificate'],
  deliver_certificate: ['deliver_certificate'],
  protect_private_name: ['protect_private_name'],
} as const satisfies Record<JobType, readonly string[]>;

/** The jobs about domains. They belong to no machine and need no login. */
const domainJobTypes = ['read_domains', 'check_service', 'change_records', 'point_name'] as const satisfies JobType[];
/** Nothing starts these yet, so nobody can choose them. */
export const jobTypesToCome: readonly JobType[] = ['issue_certificate', 'deliver_certificate', 'protect_private_name'];

export const isDomainJob = (type: string) => (domainJobTypes as readonly string[]).includes(type);

/** The only job that changes a TrueNAS system. Every other one refuses such a machine. */
export const trueNasSetupJob = 'set_up_truenas' satisfies JobType;
/** They need the temporary key again, so they never run again as they are. */
const trueNasJobTypes: readonly string[] = ['look_at_truenas', trueNasSetupJob] satisfies JobType[];
export const isTrueNasJob = (type: string) => trueNasJobTypes.includes(type);

/** The jobs that set up a machine from the first login on. The kind of the machine decides which one. */
export const setupJobTypes = ['set_up_machine', 'set_up_proxmox_node'] as const satisfies JobType[];
export type SetupJobType = (typeof setupJobTypes)[number];
export const isSetupJob = (type: string): type is SetupJobType => (setupJobTypes as readonly string[]).includes(type);

export type JobStepKey<Type extends JobType = JobType> = (typeof jobStepKeys)[Type][number];

export const jobStepTitles: Readonly<Record<JobStepKey, string>> = {
  read_host_key: 'Read the fingerprint',
  test_login: 'Log in and check the machine',
  preflight: 'Connect and check the machine',
  dns: 'Create the DNS names',
  base: 'Update the system and install the basics',
  users: 'Create your user and secure SSH',
  tailscale: 'Join Tailscale',
  verify_tailnet: 'Log in over Tailscale',
  firewall: 'Turn on the firewall',
  docker: 'Install Docker',
  pulse: 'Install the Pulse agent',
  logs: 'Send logs to the log servers',
  dokploy: 'Prepare the machine for Dokploy',
  facts: 'Read the machine details',
  lockdown: 'Close public SSH',
  proxmox_clock: 'Set the clock to UTC',
  proxmox_repositories: 'Switch to the no-subscription repository',
  proxmox_users: 'Create your user and add your keys',
  proxmox_ssh: 'Turn off password logins',
  proxmox_firewall: 'Close the node to the internet',
  proxmox_api: 'Create the read-only account for monitoring',
  finalize: 'Finish',
  turn_off_first_login: 'Turn off the initial user',
  read_domains: 'Read the domains and their records',
  check_service: 'Request the service from the machine',
  change_records: 'Change the records',
  wait_for_dns: 'Wait for public DNS to update',
  test_site: 'Test the site',
  preview_change: 'Check what would change',
  fix_check: 'Restore the expected state',
  change_firewall: 'Change the rules',
  install_updates: 'Install the updates',
  apply_update_schedule: 'Apply the schedule on the machine',
  restart_machine: 'Restart the machine',
  update_machines: 'Update the machines one by one',
  look_at_truenas: 'Check without changing anything',
  truenas_check: 'Log in and compare with what you approved',
  truenas_tailscale: 'Install the Tailscale app',
  truenas_user: 'Create the user for Pulse',
  truenas_pulse: 'Give Pulse a key and test it',
  truenas_logs: 'Send logs to the log servers',
  truenas_temporary_key: 'Delete the temporary key and verify',
  try_monitor: 'Check it once from each location',
  read_sftp_host_key: 'Read the fingerprint from the storage',
  test_sftp_login: 'Log in and list the folder',
  run_benchmark: 'Measure, then delete the test file',
  test_dokploy_keys: 'Test both keys with Dokploy',
  deploy_log_server: 'Install VictoriaLogs and its gateway',
  test_log_servers: 'Stop it for a few minutes and compare',
  read_log_errors: 'Read from a log server',
  issue_certificate: 'Prove control of the name and get the certificate',
  deliver_certificate: 'Install the certificate and check that it is served',
  protect_private_name: 'Close the name and test it from outside',
};

/**
 * What a page shows. The database has no `interrupted`: it is a failed job or step that ended because the worker
 * stopped, and not because something went wrong.
 */
export const jobStates = ['queued', 'running', 'succeeded', 'failed', 'interrupted', 'cancelled'] as const;
export type JobState = (typeof jobStates)[number];

export const jobStepStates = ['pending', 'running', 'succeeded', 'skipped', 'failed', 'interrupted'] as const;
export type JobStepState = (typeof jobStepStates)[number];

/**
 * Why a login or the check of the machine failed, for a page that gives advice. The note of the step says the same as a
 * sentence.
 */
export const failureReasons = [
  'no_answer',
  'connection_refused',
  'host_key_changed',
  'password_refused',
  /** The SSH server takes no passwords from this user. */
  'password_not_accepted',
  /** The machine wants a new password at the first login. */
  'password_expired',
  'key_refused',
  'sudo_missing',
  'sudo_password_needed',
  'sudo_password_refused',
  /** The policy of the tailnet has no rule that lets the central machine log in as root without asking. */
  'tailscale_ssh_refused',
  /** The normal SSH server answers on the tailnet, or nothing does. */
  'tailscale_ssh_off',
  /** The firewall of the central machine does not let the worker through. */
  'tailscale_ssh_blocked',
  'not_on_tailnet',
  /** The login works, but Fleet cannot set up this system. */
  'machine_not_supported',
  /** The machine that passes the connections of Fleet on to the others at the same home. */
  'gateway_unavailable',
] as const;
export const failureReasonSchema = z.enum(failureReasons);
export type FailureReason = z.infer<typeof failureReasonSchema>;

/**
 * How a step ended. The note is a sentence for the owner. A step that fails throws a `StepFailure` instead. With `waiting` the
 * step is called again at `until`, and the job leaves its place to others in between.
 */
export type StepResult =
  | { status: 'succeeded'; note?: string }
  | { status: 'skipped'; note: string }
  | { status: 'waiting'; note: string; until: Date };

const longestUsername = 32;
const longestPassword = 1024;
const longestCursor = 400;
const largestPort = 65_535;
export const defaultSshPort = 22;
export const proxmoxPanelPort = 8006;
/** Where the normal SSH server of a machine listens after its setup: `fleet_ssh_port` in `bootstrap/`. */
export const fleetSshPort = 5822;

const oneLine = /^[^\r\n\0]*$/;
const passwordSchema = z.string().min(1).max(longestPassword).regex(oneLine, 'A password must be a single line');

const linuxUserSchema = z
  .string()
  .max(longestUsername)
  .regex(/^[a-z_][a-z0-9_-]*$/, 'Enter the name of a Linux user');

/** Where Fleet logs in for the first time. The address must be one of the machine's own. */
export const connectionSchema = z.strictObject({
  addressId: idSchema,
  port: z.number().int().min(1).max(largestPort),
  username: linuxUserSchema,
});
export type Connection = z.infer<typeof connectionSchema>;

/** Never saved in the database. Fleet erases the passwords when the job ends. */
export const loginSchema = z.discriminatedUnion('method', [
  z.strictObject({
    method: z.literal('password'),
    password: passwordSchema,
    sudoPassword: passwordSchema.nullable(),
  }),
  z.strictObject({
    method: z.literal('fleet_key'),
    // The one that the owner gave to the provider. Only one is offered, because each counts as an attempt.
    keyType: fleetKeyTypeSchema,
    sudoPassword: passwordSchema.nullable(),
  }),
  // As root on port 22 of the tailnet address. The policy of the tailnet decides, so there is nothing to enter.
  z.strictObject({ method: z.literal('tailscale_ssh'), sudoPassword: z.null() }),
]);
export type Login = z.infer<typeof loginSchema>;

/** As `ssh` shows it, such as `SHA256:` and 43 characters. */
export const fingerprintSchema = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);

export const startLockdownSchema = z.strictObject({
  machineId: idSchema,
  /** Restarts the machine once, to prove that Tailscale comes back by itself. Only the owner knows what runs there. */
  mayRestart: z.boolean(),
  /** From where SSH stays open at home, as the owner saw it. Null for a machine that is not at home. */
  homeNetwork: z.cidrv4().nullable(),
});
export type LockdownStart = z.infer<typeof startLockdownSchema>;

export const turnOffFirstLoginSchema = z.strictObject({ machineId: idSchema, username: linuxUserSchema });
export type FirstLoginRemoval = z.infer<typeof turnOffFirstLoginSchema>;

/** From this many refused logins in `refusedLoginMinutes`, the owner must confirm the next one. */
export const refusedLoginsBeforeWarning = 2;
export const refusedLoginMinutes = 30;

export const startHostKeyReadingSchema = z.strictObject({ machineId: idSchema, connection: connectionSchema });
export type HostKeyReading = z.infer<typeof startHostKeyReadingSchema>;

/** Also for `startLoginTest`, which takes the same and changes nothing on the machine. */
export const startSetupSchema = z.strictObject({
  machineId: idSchema,
  connection: connectionSchema,
  // The one that the owner saw. The job is refused when the machine has another one.
  fingerprint: fingerprintSchema,
  login: loginSchema,
  // True when the owner chose "Try anyway" after refused logins.
  tryAnyway: z.boolean(),
});
export type SetupStart = z.infer<typeof startSetupSchema>;

export const jobIdSchema = z.strictObject({ jobId: idSchema });

export const runJobAgainSchema = z.strictObject({
  jobId: idSchema,
  // Null when `JobPage.needsLogin` is false.
  login: loginSchema.nullable(),
  tryAnyway: z.boolean(),
});
export type JobRepetition = z.infer<typeof runJobAgainSchema>;

export const readJobLogSchema = z.strictObject({
  jobId: idSchema,
  // `JobLog.cursor` of the answer before. Null for everything from the beginning.
  after: z
    .string()
    .max(longestCursor)
    .regex(/^\d+(\.\d+)*$/)
    .nullable(),
});

export interface JobSummary {
  id: string;
  type: JobType;
  title: string;
  state: JobState;
  /** Ready to show, in the timezone of the settings. The same for every other moment here. */
  createdAt: string;
  finishedAt: string | null;
}

export interface JobStepView {
  key: string;
  title: string;
  state: JobStepState;
  /** Why it was skipped or failed, what it waits for, or what it found. */
  note: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Move {
  /** The whole name. */
  name: string;
  /** What **Point back** undoes. */
  saveId: string;
  /** Where the name pointed before. */
  machineName: string;
  /** Why **Point back** does not work, or null. */
  problem: string | null;
}

export interface JobPage extends JobSummary {
  machineId: string | null;
  machineName: string | null;
  steps: JobStepView[];
  /** The domains whose records it changes. */
  domainNames: string[];
  /** Only for a job that moved a name to another machine. */
  move: Move | null;
  /** Only for a job that updates several machines. */
  updateRun: UpdateRun | null;
  /** True until the worker has let go of it, also for a moment after it was cancelled. Ask again while it is true. */
  isActive: boolean;
  canCancel: boolean;
  canRunAgain: boolean;
  /** Whether running it again must send a login, because Fleet cannot log in by itself yet. */
  needsLogin: boolean;
  /** Null when the job did not fail, or failed for a reason that has no code. */
  failureReason: FailureReason | null;
  /** Refused logins to this machine in the last `refusedLoginMinutes`. */
  refusedLogins: number;
  /** The steps that a job which succeeded went on without, and why. */
  withoutSteps: { key: string; title: string; problem: string }[];
  /** Whether the temporary key of a setup of TrueNAS still exists there. Null for other jobs, and while the job is active. */
  temporaryKey: { isGone: boolean; text: string } | null;
}

export interface JobLogLine {
  stepKey: string;
  text: string;
}

export interface JobLog {
  lines: JobLogLine[];
  /** Send it back to get only what is new. Do not read anything from it. */
  cursor: string;
  /** There is more already. One answer holds only a part of a long log. */
  hasMore: boolean;
}

export interface PreviousFingerprint {
  fingerprint: string;
  /** Where it is known from, when that is not the address and port that now answer. Forgotten after a new setup. */
  elsewhere: { host: string; port: number } | 'forgotten' | null;
}

/** What the form for the first connection starts from. */
export interface MachineAccess {
  /** Why this machine cannot be set up, or null. */
  problem: string | null;
  refusedLogins: number;
  /** For the owner to add to the machine or to upload to a provider. Null until the worker has made them. */
  publicKeys: { ed25519: string; rsa4096: string } | null;
  /** From where Fleet logs in over the internet, for the command that ends a ban. Null for a family that is not known. */
  fleetAddresses: Record<AddressFamily, string | null>;
  /** Not for a Proxmox node, whose own SSH server needs port 22 of the tailnet address. */
  canUseTailscaleSsh: boolean;
  /** Added by the owner after the last try, which did not end with a working login. The setup starts with it. */
  newAddressId: string | null;
  /** The machine at the same home through which Fleet can reach a home address of this one. */
  homeGateway: { name: string } | null;
  ways: {
    host: string;
    port: number;
    username: string;
    method: Login['method'];
    /** What the machine showed when it was read last. `startSetup` must get this one back. */
    fingerprint: string | null;
    /** The one that Fleet knows, while the machine shows another with which no login has worked since. */
    previous: PreviousFingerprint | null;
    /** Whether a login to this machine has worked with this fingerprint. */
    hasWorked: boolean;
    status: SshAccessStatus;
  }[];
}

/** Where SSH stays open when it is closed to the internet. */
export interface HomeNetwork {
  /** Such as `192.168.1.0/24`. */
  network: string;
  /** The address of the machine in it. */
  address: string;
}

export const listPorts = (ports: readonly number[]) => `port${ports.length === 1 ? '' : 's'} ${ports.join(' and ')}`;

export interface FirstLogin {
  username: string;
  /** Why it must stay for now, or null. */
  problem: string | null;
  /** For the owner to run on the machine. Null while there is a problem. */
  commands: { turnOff: string; stopPrograms: string; turnOn: string; turnLingeringOn: string } | null;
}

/** Whether SSH answers the internet, and who can still log in. For the page of a machine. */
export interface PublicSsh {
  /**
   * `closed` only when Fleet has seen it from outside, over IPv4 and IPv6 where the machine has both, on ports that had answered it before. `closed_unseen` when the
   * machine has closed it and nothing on it speaks against that, but Fleet has not seen all of it from outside.
   */
  state: 'open' | 'closed' | 'closed_unseen' | 'unknown';
  /** Where it is open, as far as Fleet knows. */
  openPorts: number[];
  /** What Fleet has found that the owner has to know or do, as whole sentences, or null. */
  finding: string | null;
  /** When it was closed, ready to show. */
  closedSince: string | null;
  /** When the machine said so, ready to show. It can have changed since, such as by `fleet-restore-ssh`. */
  checkedAt: string | null;
  /** Why Fleet does not close it from here, or null when it can. */
  problem: string | null;
  /** For the machine that Fleet runs on, which only the owner's workstation can close. */
  command: string | null;
  /** The user that the setup has made. */
  adminUser: string | null;
  /** Null for a rented machine, and while Fleet does not know it. */
  homeNetwork: HomeNetwork | null;
  /** Users that a setup started with and that still exist, except root and the admin user. */
  firstLogins: FirstLogin[];
}
