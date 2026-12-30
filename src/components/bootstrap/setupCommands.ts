import { defaultSshPort, fleetSshPort, type Connection, type FleetKeyType } from '../../shared';

// Every value in these commands has passed its schema or was made by Fleet, and none has a character that a shell reads.

const installTailscale = 'curl -fsSL https://tailscale.com/install.sh | sh';
/** Nothing for root on a machine without sudo, which is usual on Debian. */
const sudo = '$(command -v sudo)';
// Without `--ssh`: Tailscale would answer on port 22 of the tailnet address, where Fleet cannot log in.
const joinTailnet = (name: string) => `tailscale up --hostname=${name}`;

/** For the console of a provider, or for a machine at home. */
export const joinCommand = (name: string, authKey: string) =>
  `${installTailscale} && ${sudo} ${joinTailnet(name)} --auth-key=${authKey}`;

/** For a console that cannot paste. The second command prints a link to sign in with. */
export const joinCommandsToType = (name: string) => [installTailscale, `sudo ${joinTailnet(name)}`];

/**
 * Lets SSH listen on Fleet's port too. The file has the name of the one that the setup writes, which replaces it: a second
 * file with ports would keep them open after public SSH is closed. One that is there stays, because it also refuses
 * passwords. Port 22 is named only where no other file names a port, because SSH cannot open it twice. Ubuntu starts SSH
 * through a socket and Debian does not.
 */
export const openFleetPortCommand = `S=${sudo}
F=/etc/ssh/sshd_config.d/00-fleet.conf
if ! $S test -e $F; then
  $S grep -rqsiE '^[[:space:]]*Port[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d || echo 'Port ${defaultSshPort}' | $S tee $F
  echo 'Port ${fleetSshPort}' | $S tee -a $F
fi
$S mkdir -p /run/sshd && $S sshd -t && $S systemctl daemon-reload && $S systemctl try-restart ssh.socket && $S systemctl try-restart ssh.service`;

/**
 * For the user who runs it. In a subshell, so that the mask does not stay: SSH ignores the file when others can write it.
 * The last line of the file may have no end, and the key would then become a part of it.
 */
export const addKeyCommand = (publicKey: string) => `(umask 077; mkdir -p ~/.ssh; F=~/.ssh/authorized_keys; touch $F
[ -z "$(tail -c 1 $F)" ] || echo >> $F
grep -qxF '${publicKey}' $F || echo '${publicKey}' >> $F)`;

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
