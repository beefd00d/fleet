import type { Connection, MachineAccess } from '../../shared';

// Every value in these commands has passed its schema, and none of the schemas allows a character that a shell reads.

const installTailscale = 'curl -fsSL https://tailscale.com/install.sh | sh';
const joinTailnet = (name: string) => `sudo tailscale up --ssh --hostname=${name}`;

/** For the console of a provider, or for a machine at home. */
export const joinCommand = (name: string, authKey: string) =>
  `${installTailscale} && ${joinTailnet(name)} --auth-key=${authKey}`;

/** For a console that cannot paste. The second command prints a link to sign in with. */
export const joinCommandsToType = (name: string) => [installTailscale, joinTailnet(name)];

type Endpoint = Pick<Connection, 'port' | 'username'> & { host: string };

export const publicKeyFile = 'fleet.pub';

/** `-f` because the owner has only the public key, and `ssh-copy-id` otherwise asks for the private one. */
export const copyKeyCommand = ({ host, port, username }: Endpoint) =>
  `ssh-copy-id -f -i ./${publicKeyFile} -p ${port} ${username}@${host}`;

export const readFingerprintCommand = 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub';

/** What Fleet knows about the SSH server at an address. A fingerprint belongs to the server and not to one user. */
export function findWay(access: MachineAccess | null, { host, port, username }: Endpoint) {
  const ways = access?.ways.filter((way) => way.host === host && way.port === port && way.fingerprint !== null) ?? [];
  // The one that was just read has this user. Another one of the same server may be older.
  return ways.find((way) => way.username === username) ?? ways[0];
}

/** For the machine, when it may have banned Fleet after refused logins. The owner fills in the address. */
export const banCommands = "sudo fail2ban-client status sshd\nsudo fail2ban-client set sshd unbanip <Fleet's address>";
