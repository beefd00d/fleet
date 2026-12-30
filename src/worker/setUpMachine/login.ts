import { readQueuedLogin, queueLogin } from '../../server/secrets/queuedLogins';
import {
  canLogInAlone,
  findAccess,
  findWayIn,
  isTailscaleSsh,
  rootUser,
  saveAccess,
  setAccessStatus,
  type Access,
} from '../../server/ssh/access';
import { readFleetPublicKeys } from '../../server/ssh/fleetKeys';
import { fleetSshPort, type Login } from '../../shared';
import { StepFailure, type JobContext } from '../jobContext';
import { readJobAccess } from '../readHostKey';
import { runOnMachine, waitForPort, writeSshFiles, type LoginWith, type SshFiles } from '../ssh';

export const loginWithFleetKey: LoginWith = { keyType: 'ed25519' };

/** Adds the key from the input, also when the last line of the file has no end. */
const addKeyCommand =
  `sh -c 'umask 077; IFS= read -r key; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && ` +
  `{ grep -qxF -- "$key" ~/.ssh/authorized_keys || ` +
  `{ [ -z "$(tail -c 1 ~/.ssh/authorized_keys)" ] || echo >> ~/.ssh/authorized_keys; ` +
  `printf "%s\\n" "$key" >> ~/.ssh/authorized_keys; }; }'`;
const sudoCommand = 'sudo -n true';
/**
 * Without an SSH server on the machine, Tailscale makes host keys of its own. The SSH server that the setup installs keeps
 * a key that is there, so the fingerprint that the owner confirmed stays the right one.
 */
const keepHostKeysScript = `
set -e
for key in /var/lib/tailscale/ssh/ssh_host_*_key; do
  target=/etc/ssh/$(basename "$key")
  if [ ! -e "$key" ] || [ -e "$target" ]; then continue; fi
  mkdir -p /etc/ssh
  install -m 600 "$key" "$target.fleet"
  # It ends with 255 when it fails, which would look like a failed connection.
  if command -v ssh-keygen > /dev/null; then ssh-keygen -y -f "$target.fleet" > "$target.pub" || exit 1; fi
  mv "$target.fleet" "$target"
  echo "kept=$target"
done
echo done
`;

/**
 * Runs what follows the first line of the input as root. The first line is the sudo password, or empty. sudo gets it
 * from a pipe and remembers the login for the shell that asked, so the second sudo needs none.
 */
export const asRoot = [
  `sh -c 'IFS= read -r password`,
  `if [ "$(id -u)" = 0 ]; then sh -s`,
  `elif ! command -v sudo > /dev/null; then echo sudo=missing`,
  `elif sudo -n true 2> /dev/null; then sudo -n sh -s`,
  `elif [ -z "$password" ]; then echo sudo=password`,
  `elif printf "%s\\n" "$password" | sudo -S -p "" -v 2> /dev/null; then sudo -n sh -s`,
  `else echo sudo=refused; fi`,
  `exit $?'`,
].join('; ');

export interface WayIn {
  access: Access;
  files: SshFiles;
  /** Null when the user becomes root without one. */
  sudoPassword: string | null;
}

export function readLogin({ settings, job, protectSecret }: JobContext) {
  const login = readQueuedLogin(settings, job.id);
  if (login?.sudoPassword) protectSecret(login.sudoPassword);
  if (login?.method === 'password') protectSecret(login.password);
  return login;
}

/** The login of a job, also when it runs again and the owner had nothing to enter, because Tailscale lets Fleet in. */
export function readFirstLogin(context: JobContext, access: Access): Login | null {
  const login = readLogin(context);
  if (login || !isTailscaleSsh(context.database, access)) return login;
  return { method: 'tailscale_ssh', sudoPassword: null };
}

/** What sudo gets when it asks. For most users it is the password of the login, so that one is tried when no other was entered. */
export const sudoPasswordOf = (login: Login, { username }: Pick<Access, 'username'>): string | null =>
  login.sudoPassword ?? (login.method === 'password' && username !== rootUser ? login.password : null);

export function loginWithOf(login: Login): LoginWith {
  if (login.method === 'tailscale_ssh') return login.method;
  return login.method === 'password' ? { password: login.password } : { keyType: login.keyType };
}

/** The best way in that Fleet knows. For every step after the first. */
export function openWayIn(context: JobContext): WayIn {
  const { database, settings, job } = context;
  const adminUser = settings.FLEET_ADMIN_USER;
  const access = job.machineId ? findWayIn(database, job.machineId, adminUser) : undefined;
  if (!access) throw new StepFailure('Fleet has no login that works on this machine. Run it again and enter one');
  const isFree = access.username === rootUser || (access.username === adminUser && access.port === fleetSshPort);
  return {
    access,
    files: writeSshFiles(context, access),
    sudoPassword: isFree ? null : (readLogin(context)?.sudoPassword ?? null),
  };
}

/** Logs in for the first time and makes sure that Fleet's own key works from then on. */
export async function logInFirst(context: JobContext): Promise<WayIn> {
  const { database, settings, job, log } = context;
  const access = readJobAccess(context);
  const canLogIn = canLogInAlone(database, access.machineId, settings.FLEET_ADMIN_USER);
  const login = canLogIn ? readLogin(context) : readFirstLogin(context, access);
  if (!login) {
    const wayIn = openWayIn(context);
    await waitForPort(context, wayIn.access);
    await runOnMachine(context, wayIn.access, wayIn.files, { command: 'true', loginWith: loginWithFleetKey });
    setAccessStatus(database, wayIn.access.id, 'working');
    return wayIn;
  }
  const files = writeSshFiles(context, access);
  await waitForPort(context, access);
  if (login.method === 'tailscale_ssh') {
    await runOnMachine(context, access, files, { command: 'true', loginWith: login.method });
    log(`Logged in as ${access.username} through Tailscale SSH`);
    return { access: rememberWorking(database, access), files, sudoPassword: null };
  }
  let sudoPassword = sudoPasswordOf(login, access);
  if (login.method === 'password' || login.keyType !== 'ed25519') {
    const publicKey = readFleetPublicKeys(database)?.ed25519;
    if (!publicKey) throw new StepFailure("Fleet's SSH keys are missing. The log of the worker has the reason");
    log(`Logging in as ${access.username} with ${login.method === 'password' ? 'the password' : "Fleet's RSA key"}`);
    const { code, problems } = await runOnMachine(context, access, files, {
      command: addKeyCommand,
      input: `${publicKey}\n`,
      loginWith: loginWithOf(login),
    });
    if (code !== 0) throw new StepFailure(`Fleet's key could not be added for ${access.username}: ${problems}`);
    if (login.sudoPassword === null && sudoPassword !== null) {
      const sudo = await runOnMachine(context, access, files, { command: sudoCommand, loginWith: loginWithFleetKey });
      if (sudo.code === 0) sudoPassword = null;
    }
    queueLogin(settings, job.id, { method: 'fleet_key', keyType: 'ed25519', sudoPassword });
    log(
      sudoPassword === null
        ? "Added Fleet's public key and erased the password"
        : "Added Fleet's public key. The password for sudo is kept until this job ends",
    );
  }
  await runOnMachine(context, access, files, { command: 'true', loginWith: loginWithFleetKey });
  log(`Logged in as ${access.username} with Fleet's key`);
  return { access: rememberWorking(database, access), files, sudoPassword };
}

/** For a machine that Fleet may change. Does nothing after another login than Tailscale SSH. */
export async function keepHostKeys(context: JobContext, wayIn: WayIn) {
  if (!isTailscaleSsh(context.database, wayIn.access)) return;
  const { output, problems } = await runAsRoot(context, wayIn, { script: keepHostKeysScript });
  if (!output.trimEnd().endsWith('done')) {
    throw new StepFailure(`The host keys of ${wayIn.access.host} could not be kept: ${problems}`);
  }
  if (output.includes('kept=')) {
    context.log('This machine has no SSH server yet. It will keep the fingerprint that you confirmed');
  }
}

const rememberWorking = (database: JobContext['database'], access: Access) =>
  saveAccess(database, access, { method: 'fleet_key', status: 'working', hostKey: access.hostKey });

/**
 * Proves with a new connection that the admin user can log in on another address or port and use sudo, and remembers
 * that way.
 */
export async function proveAdminLogin(context: JobContext, from: WayIn, { host, port }: Pick<Access, 'host' | 'port'>) {
  const username = context.settings.FLEET_ADMIN_USER;
  if (!username) throw new StepFailure('FLEET_ADMIN_USER is not set');
  const { machineId, hostKey } = from.access;
  const way = { machineId, host, port, username };
  // A row of its own, so that a failure here says nothing about the way in that works.
  const access =
    findAccess(context.database, way) ??
    saveAccess(context.database, way, { method: 'fleet_key', status: 'untested', hostKey });
  const { code, problems } = await runOnMachine(context, access, from.files, {
    command: sudoCommand,
    loginWith: loginWithFleetKey,
  });
  if (code !== 0) throw new StepFailure(`${username} logged in to ${host}, but cannot use sudo: ${problems}`);
  saveAccess(context.database, way, { method: 'fleet_key', status: 'working', hostKey });
  context.log(`Logged in as ${username} on port ${port} of ${host}, and sudo works`);
}

/** Runs a fixed command with Fleet's key over a new connection and gives its output. Values go in through `input`. */
export async function readFromMachine(
  context: JobContext,
  { access, files }: Pick<WayIn, 'access' | 'files'>,
  command: string,
  input?: string,
) {
  return runOnMachine(context, access, files, {
    command,
    loginWith: loginWithFleetKey,
    ...(input !== undefined && { input }),
  });
}

interface RootScript {
  /** Fixed. Never put a value from outside into it. */
  script: string;
  loginWith?: LoginWith;
  timeoutMilliseconds?: number;
}

/** Runs a shell script as root. When the user cannot become root, the output is only `sudo=` and why. */
export const runAsRoot = (
  context: JobContext,
  { access, files, sudoPassword }: WayIn,
  { script, loginWith = loginWithFleetKey, ...limit }: RootScript,
) =>
  runOnMachine(context, access, files, {
    command: asRoot,
    input: `${sudoPassword ?? ''}\n${script}`,
    loginWith,
    ...limit,
  });
