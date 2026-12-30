import { isProxmoxNode, type HostingKind, type JobType } from '../../shared';
import type { GuidePlace } from './readGuide';

/** Every place in the guides that a screen opens. A test checks that each one exists. */
export const guideLinks = {
  buying: { guide: 'choosing-what-to-buy' },
  firstRun: { guide: 'first-run-setup' },
  tailscaleClient: { guide: 'first-run-setup', heading: 'tailscale' },
  porkbunKeys: { guide: 'first-run-setup', heading: 'porkbun' },
  addVps: { guide: 'adding-a-new-vps' },
  connectVps: { guide: 'adding-a-new-vps', heading: 'connect-it' },
  vpsProblems: { guide: 'adding-a-new-vps', heading: 'if-something-goes-wrong' },
  addNode: { guide: 'adding-a-proxmox-node' },
  connectNode: { guide: 'adding-a-proxmox-node', heading: 'steps' },
  nodeProblems: { guide: 'adding-a-proxmox-node', heading: 'if-something-goes-wrong' },
  withoutSsh: { guide: 'machine-without-ssh', heading: 'steps' },
  closeSsh: { guide: 'closing-public-ssh', heading: 'a-machine-that-fleet-set-up' },
  closeCentralSsh: { guide: 'closing-public-ssh', heading: 'the-central-machine' },
  closeSshProblems: { guide: 'closing-public-ssh', heading: 'if-it-fails' },
  firstLogin: { guide: 'closing-public-ssh', heading: 'turn-off-the-first-login' },
  lockedOut: { guide: 'locked-out' },
  updating: { guide: 'updating-fleet' },
  goingBack: { guide: 'updating-fleet', heading: 'going-back' },
  restore: { guide: 'updating-fleet', heading: 'restoring-a-backup' },
  machineSetup: { guide: 'updating-fleet', heading: 'when-the-machines-setup-changes-too' },
} as const satisfies Record<string, GuidePlace>;

/** For the screens before a setup. Those of a machine at home start with joining the tailnet. */
export const connectionLinkOf = (hosting: HostingKind, mainRoleCode: string | null | undefined): GuidePlace => {
  if (hosting === 'home') return guideLinks.withoutSsh;
  return isProxmoxNode(mainRoleCode) ? guideLinks.connectNode : guideLinks.connectVps;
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
};
