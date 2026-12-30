import { defaultSshPort, fleetSshPort, type Connection } from '../../shared';

// Every value in these commands has passed its schema or was made by Fleet, and none has a character that a shell reads.

const installTailscale = 'curl -fsSL https://tailscale.com/install.sh | sh';
// Without `--ssh`: Tailscale would answer on port 22 of the tailnet address, where Fleet cannot log in.
const joinTailnet = (name: string) => `sudo tailscale up --hostname=${name}`;

/** For the console of a provider, or for a machine at home. */
export const joinCommand = (name: string, authKey: string) =>
  `${installTailscale} && ${joinTailnet(name)} --auth-key=${authKey}`;

/** For a console that cannot paste. The second command prints a link to sign in with. */
export const joinCommandsToType = (name: string) => [installTailscale, joinTailnet(name)];

/**
 * Port 22 stays open. The file has the name of the one that the setup writes, which replaces it: a second file with ports
 * would keep them open after public SSH is closed. Ubuntu starts SSH through a socket and Debian does not.
 */
export const openFleetPortCommand = [
  String.raw`printf 'Port ${defaultSshPort}\nPort ${fleetSshPort}\n' | sudo tee /etc/ssh/sshd_config.d/00-fleet.conf`,
  'sudo systemctl daemon-reload',
  'sudo systemctl try-restart ssh.socket',
  'sudo systemctl try-restart ssh.service',
].join(' && ');

/** For the user who runs it. In a subshell, so that the mask does not stay. SSH ignores the file when others can write it. */
export const addKeyCommand = (publicKey: string) =>
  `(umask 077; mkdir -p ~/.ssh; echo '${publicKey}' >> ~/.ssh/authorized_keys)`;

type Endpoint = Pick<Connection, 'port' | 'username'> & { host: string };

export const publicKeyFile = 'fleet.pub';

/** `-f` because the owner has only the public key, and `ssh-copy-id` otherwise asks for the private one. */
export const copyKeyCommand = ({ host, port, username }: Endpoint) =>
  `ssh-copy-id -f -i ./${publicKeyFile} -p ${port} ${username}@${host}`;

export const readFingerprintCommand = 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub';

/** For the machine, when it may have banned Fleet after refused logins. */
export const banCommands = (fleetAddress: string | null) =>
  `sudo fail2ban-client status sshd\nsudo fail2ban-client set sshd unbanip ${fleetAddress ?? "<Fleet's address>"}`;
