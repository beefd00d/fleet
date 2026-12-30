import { StepFailure, type JobContext } from '../jobContext';
import { askMachine } from '../setUpMachine/checkMachine';
import { loginWithFleetKey, type WayIn } from '../setUpMachine/login';

/** The same as `proxmox_node_supported_version` in `bootstrap/`. */
const supportedVersion = '9';

/** Changes nothing. The folder with Proxmox's settings is empty while its service is down. */
const checks = `
PATH=$PATH:/usr/sbin:/sbin
echo "sudo=works"
if command -v pveversion > /dev/null; then echo "version=$(pveversion)"; fi
if mountpoint -q /etc/pve; then echo settings=mounted; fi
if [ -e /etc/pve/corosync.conf ]; then echo cluster=yes; fi
`;

/** Finds out whether this is a Proxmox node that Fleet can set up, before anything on it is changed. */
export async function checkNode(context: JobContext, wayIn: WayIn, loginWith = loginWithFleetKey) {
  const { read } = await askMachine(context, wayIn, { script: checks, loginWith });
  const text = read('version') ?? '';
  const version = /^pve-manager\/([\d.]+)/.exec(text)?.[1];
  const problem = findProblem(version, read('settings') === 'mounted');
  if (problem) throw new StepFailure(`${problem}. Nothing on it was changed`, 'machine_not_supported');
  context.log(`System: ${text}`);
  if (read('cluster')) context.log('The node is part of a cluster');
}

function findProblem(version: string | undefined, hasSettings: boolean): string | null {
  if (!version) {
    return 'This machine does not run Proxmox VE, but the inventory says that it is a Proxmox node. Change its kind, or install Proxmox first';
  }
  if (version.split('.')[0] !== supportedVersion) {
    return `This is Proxmox VE ${version}, and Fleet can only set up version ${supportedVersion}`;
  }
  return hasSettings
    ? null
    : "Proxmox's settings in /etc/pve cannot be read, because its service pve-cluster does not run";
}
