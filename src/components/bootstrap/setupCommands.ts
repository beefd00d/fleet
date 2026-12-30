import type { Connection, FleetKeyType } from '../../shared';

// Every value in these commands has passed its schema or was made by Fleet, and none has a character that a shell reads.

const installTailscale = 'curl -fsSL https://tailscale.com/install.sh | sh';
/** Nothing for root on a machine without sudo, which is usual on Debian. */
const sudo = '$(command -v sudo)';
const joinTailnet = (name: string, hasTailscaleSsh: boolean) =>
  `tailscale up ${hasTailscaleSsh ? '--ssh ' : ''}--hostname=${name}`;

export interface JoiningMachine {
  name: string;
  /** From `canUseTailscaleSsh`. */
  hasTailscaleSsh: boolean;
}

/** For the console of a provider, or for a machine at home. */
export const joinCommand = ({ name, hasTailscaleSsh }: JoiningMachine, authKey: string) =>
  `${installTailscale} && ${sudo} ${joinTailnet(name, hasTailscaleSsh)} --auth-key=${authKey}`;

/** For a console that cannot paste. The second command prints a link to sign in with. */
export const joinCommandsToType = ({ name, hasTailscaleSsh }: JoiningMachine) => [
  installTailscale,
  `sudo ${joinTailnet(name, hasTailscaleSsh)}`,
];

export const turnOnTailscaleSshCommand = `${sudo} tailscale set --ssh`;

type Endpoint = Pick<Connection, 'port' | 'username'> & { host: string };

/** One for each kind, because a browser gives a second file with the same name another one. */
export const publicKeyFileOf = (keyType: FleetKeyType) => `fleet-${keyType}.pub`;

/** `-f` because the owner has only the public key, and `ssh-copy-id` otherwise asks for the private one. */
export const copyKeyCommand = ({ host, port, username }: Endpoint, keyType: FleetKeyType) =>
  `ssh-copy-id -f -i ./${publicKeyFileOf(keyType)} -p ${port} ${username}@${host}`;

export const readFingerprintCommand = 'for F in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $F; done';

/** For the machine, when it may have banned Fleet after refused logins. The owner replaces a missing address. */
export const banCommands = (fleetAddress: string | null) =>
  `${sudo} fail2ban-client status sshd\n${sudo} fail2ban-client set sshd unbanip ${fleetAddress ?? 'FLEET_ADDRESS'}`;
