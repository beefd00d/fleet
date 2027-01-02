import { isProxmoxNode, taskDefinitions, type HostingKind, type JobType, type TaskKey } from '../../shared';
import { headingId, type GuidePlace } from './readGuide';

/** Every place in the guides that a screen opens. A test checks that each one exists. */
export const guideLinks = {
  buying: { guide: 'choosing-what-to-buy' },
  gettingStarted: { guide: 'first-run-setup' },
  tailscaleClient: { guide: 'first-run-setup', heading: 'tailscale' },
  porkbunKeys: { guide: 'first-run-setup', heading: 'porkbun' },
  dokployKeys: { guide: 'first-run-setup', heading: 'dokploy' },
  iplocateKey: { guide: 'first-run-setup', heading: 'iplocateio' },
  maxmindKeys: { guide: 'first-run-setup', heading: 'maxmind-geolite2' },
  heartbeat: { guide: 'uptime-monitoring', heading: 'the-heartbeat' },
  uptime: { guide: 'uptime-monitoring' },
  uptimeProblems: { guide: 'uptime-monitoring', heading: 'if-something-looks-wrong' },
  addVps: { guide: 'adding-a-new-vps' },
  connectVps: { guide: 'adding-a-new-vps', heading: 'connect-it' },
  compareVps: { guide: 'adding-a-new-vps', heading: 'compare-the-fingerprint' },
  startVps: { guide: 'adding-a-new-vps', heading: 'start-it' },
  vpsProblems: { guide: 'adding-a-new-vps', heading: 'if-something-goes-wrong' },
  addNode: { guide: 'adding-a-proxmox-node' },
  connectNode: { guide: 'adding-a-proxmox-node', heading: 'steps' },
  nodeProblems: { guide: 'adding-a-proxmox-node', heading: 'if-something-goes-wrong' },
  withoutSsh: { guide: 'machine-without-ssh', heading: 'steps' },
  behindGateway: { guide: 'machines-at-home', heading: 'the-others' },
  openHomePorts: { guide: 'network-devices', heading: 'open-ports-at-home' },
  trueNasTemporaryKey: { guide: 'truenas', heading: 'make-a-temporary-key' },
  trueNasSetupProblems: { guide: 'truenas', heading: 'if-the-setup-stops' },
  trueNasTailscale: { guide: 'truenas', heading: 'install-tailscale-manually' },
  trueNasLogs: { guide: 'truenas', heading: 'send-the-logs-manually' },
  trueNasInPulse: { guide: 'truenas', heading: 'connect-it-in-pulse' },
  trueNasKey: { guide: 'truenas', heading: 'extra-a-key-in-fleet' },
  trueNasCertificate: { guide: 'truenas', heading: 'compare-the-certificate' },
  closeSsh: { guide: 'closing-public-ssh', heading: 'a-machine-that-fleet-set-up' },
  closeCentralSsh: { guide: 'closing-public-ssh', heading: 'the-fleet-host' },
  closeSshProblems: { guide: 'closing-public-ssh', heading: 'if-it-fails' },
  firstLogin: { guide: 'closing-public-ssh', heading: 'turn-off-the-initial-user' },
  lockedOut: { guide: 'locked-out' },
  updating: { guide: 'updating-fleet' },
  goingBack: { guide: 'updating-fleet', heading: 'going-back' },
  restore: { guide: 'updating-fleet', heading: 'restoring-a-backup' },
  movingService: { guide: 'moving-a-service' },
  movingProblems: { guide: 'moving-a-service', heading: 'if-something-goes-wrong' },
  changeProblems: { guide: 'fixing-findings-and-the-firewall', heading: 'if-something-goes-wrong' },
  failingHardware: { guide: 'failing-hardware' },
  sftpStorage: { guide: 'sftp-storage' },
  logServers: { guide: 'log-servers' },
  logProblems: { guide: 'log-servers', heading: 'if-something-goes-wrong' },
  timezone: { guide: 'scheduled-tasks', heading: 'the-timezone' },
  machineSetup: { guide: 'updating-fleet', heading: 'when-the-machines-setup-changes-too' },
} as const satisfies Record<string, GuidePlace>;

/** What a scheduled task does. The guide has a part for each one, under its title. */
export const scheduleLinkOf = (taskKey: TaskKey): GuidePlace => ({
  guide: 'scheduled-tasks',
  heading: headingId(taskDefinitions[taskKey].title),
});

/** The screens before a setup, in their order. */
export const setupScreens = ['connection', 'fingerprint', 'login', 'review'] as const;
export type SetupScreen = (typeof setupScreens)[number];

const vpsLinks: Readonly<Record<SetupScreen, GuidePlace>> = {
  connection: guideLinks.connectVps,
  fingerprint: guideLinks.compareVps,
  login: guideLinks.compareVps,
  review: guideLinks.startVps,
};

interface ShownSetup {
  hosting: HostingKind;
  mainRoleCode: string | null | undefined;
  screen: SetupScreen;
  /** Fleet can reach a machine at this home through another one. */
  hasHomeGateway: boolean;
}

/** The other two guides describe all screens under one heading. Those of a machine at home start with joining the tailnet. */
export const setupLinkOf = ({ hosting, mainRoleCode, screen, hasHomeGateway }: ShownSetup): GuidePlace => {
  if (hosting === 'home') return hasHomeGateway ? guideLinks.behindGateway : guideLinks.withoutSsh;
  return isProxmoxNode(mainRoleCode) ? guideLinks.connectNode : vpsLinks[screen];
};

/** What to read when a job has failed. Null where the job itself says all there is. */
export const failedJobLinks: Readonly<Record<JobType, GuidePlace | null>> = {
  read_host_key: null,
  test_login: null,
  set_up_machine: guideLinks.vpsProblems,
  set_up_proxmox_node: guideLinks.nodeProblems,
  lock_down_machine: guideLinks.closeSshProblems,
  turn_off_first_login: null,
  update_names: null,
  read_domains: null,
  check_service: null,
  change_records: null,
  point_name: guideLinks.movingProblems,
  preview_change: null,
  fix_check: guideLinks.changeProblems,
  change_firewall: guideLinks.changeProblems,
  install_updates: null,
  apply_update_schedule: null,
  install_pulse_agent: null,
  restart_machine: null,
  update_machines: null,
  look_at_truenas: null,
  set_up_truenas: guideLinks.trueNasSetupProblems,
  try_monitor: null,
  read_sftp_host_key: null,
  test_sftp_login: null,
  run_benchmark: null,
  register_in_dokploy: null,
  test_dokploy_keys: null,
  send_logs: guideLinks.logProblems,
  deploy_log_server: guideLinks.logProblems,
  test_log_servers: guideLinks.logProblems,
  read_log_errors: null,
  issue_certificate: null,
  deliver_certificate: null,
  protect_private_name: null,
};
