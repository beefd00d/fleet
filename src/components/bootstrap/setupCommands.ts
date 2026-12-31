import { serverTag, type Connection, type FleetKeyType } from '../../shared';

// Every value in these commands has passed its schema or was made by Fleet, and none has a character that a shell reads.

const installTailscale = 'curl -fsSL https://tailscale.com/install.sh | sh';
/** Nothing for root on a machine without sudo, which is usual on Debian. */
const sudo = '$(command -v sudo)';
/**
 * Tailscale's script stops on a node without a subscription, because Proxmox's paid package sources refuse it. By then it
 * has added its own source, and apt has read that one, so only the package is missing.
 */
const installPackage = 'apt-get install -y tailscale';
const joinTailnet = ({ name, isProxmoxNode }: JoiningMachine) =>
  `tailscale up ${isProxmoxNode ? '' : '--ssh '}--hostname=${name}`;

export interface JoiningMachine {
  name: string;
  /** It keeps its own SSH server on port 22, so Tailscale SSH stays off. */
  isProxmoxNode: boolean;
}

/** For the console of a provider, or for a machine at home. */
export const joinCommand = (machine: JoiningMachine, authKey: string) =>
  `${installTailscale}${machine.isProxmoxNode ? ` || ${sudo} ${installPackage}` : ''} && ${sudo} ${joinTailnet(machine)} --auth-key=${authKey}`;

/** For a console that cannot paste. The second command prints a link to sign in with. */
export const joinCommandsToType = (machine: JoiningMachine) => {
  // The key in the other command brings the tag. Without it, the policy does not let Fleet in.
  const join = `${joinTailnet(machine)} --advertise-tags=${serverTag}`;
  // Proxmox comes without sudo, and its owner logs in as root.
  return machine.isProxmoxNode
    ? [`${installTailscale} || ${installPackage}`, join]
    : [installTailscale, `sudo ${join}`];
};

export const turnOnTailscaleSshCommand = `${sudo} tailscale set --ssh`;

type Endpoint = Pick<Connection, 'port' | 'username'> & { host: string };

/** One for each kind, because a browser gives a second file with the same name another one. */
export const publicKeyFileOf = (keyType: FleetKeyType) => `fleet-${keyType}.pub`;

/** `-f` because the owner has only the public key, and `ssh-copy-id` otherwise asks for the private one. */
export const copyKeyCommand = ({ host, port, username }: Endpoint, keyType: FleetKeyType) =>
  `ssh-copy-id -f -i ./${publicKeyFileOf(keyType)} -p ${port} ${username}@${host}`;

/** Without an SSH server on the machine, the keys are the ones that Tailscale made. */
export const readFingerprintCommand =
  `${sudo} sh -c 'for F in /etc/ssh/ssh_host_*_key.pub /var/lib/tailscale/ssh/ssh_host_*_key; do ` +
  `[ ! -e $F ] || ssh-keygen -lf $F; done'`;

/**
 * For the machine, when it may have banned Fleet after refused logins. The owner replaces a missing address. One command,
 * because sudo can throw away a second line that was pasted with the first.
 */
export const endBanCommand = (fleetAddress: string | null) =>
  `${sudo} sh -c 'fail2ban-client status sshd && fail2ban-client set sshd unbanip ${fleetAddress ?? 'FLEET_ADDRESS'}'`;
