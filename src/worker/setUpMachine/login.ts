import { readQueuedLogin, queueLogin } from '../../server/secrets/queuedLogins';
import {
  fleetSshPort,
  findAccess,
  findWayIn,
  rootUser,
  saveAccess,
  setAccessStatus,
  type Access,
} from '../../server/ssh/access';
import { readFleetPublicKeys } from '../../server/ssh/fleetKeys';
import { StepFailure, type JobContext } from '../jobContext';
import { readJobAccess } from '../readHostKey';
import { runOnMachine, waitForPort, writeSshFiles, type LoginWith, type SshFiles } from '../ssh';

const loginWithFleetKey: LoginWith = { keyType: 'ed25519' };

/** Adds the key from the input, also when the last line of the file has no end. */
const addKeyCommand =
  `sh -c 'umask 077; IFS= read -r key; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && ` +
  `{ grep -qxF -- "$key" ~/.ssh/authorized_keys || ` +
  `{ [ -z "$(tail -c 1 ~/.ssh/authorized_keys)" ] || echo >> ~/.ssh/authorized_keys; ` +
  `printf "%s\\n" "$key" >> ~/.ssh/authorized_keys; }; }'`;
const sudoCommand = 'sudo -n true';

export interface WayIn {
  access: Access;
  files: SshFiles;
  /** Null when the user becomes root without one. */
  sudoPassword: string | null;
}

function readLogin({ settings, job, protectSecret }: JobContext) {
  const login = readQueuedLogin(settings, job.id);
  if (login?.sudoPassword) protectSecret(login.sudoPassword);
  if (login?.method === 'password') protectSecret(login.password);
  return login;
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
  const login = readLogin(context);
  if (!login) {
    const wayIn = openWayIn(context);
    await waitForPort(context, wayIn.access);
    await runOnMachine(context, wayIn.access, wayIn.files, { command: 'true', loginWith: loginWithFleetKey });
    setAccessStatus(database, wayIn.access.id, 'working');
    return wayIn;
  }
  const access = readJobAccess(context);
  const files = writeSshFiles(context, access);
  await waitForPort(context, access);
  if (login.method === 'password' || login.keyType !== 'ed25519') {
    const publicKey = readFleetPublicKeys(database)?.ed25519;
    if (!publicKey) throw new StepFailure("Fleet's SSH keys are missing. The log of the worker has the reason");
    const loginWith = login.method === 'password' ? { password: login.password } : { keyType: login.keyType };
    log(`Logging in as ${access.username} with ${login.method === 'password' ? 'the password' : "Fleet's RSA key"}`);
    const { code, problems } = await runOnMachine(context, access, files, {
      command: addKeyCommand,
      input: `${publicKey}\n`,
      loginWith,
    });
    if (code !== 0) throw new StepFailure(`Fleet's key could not be added for ${access.username}: ${problems}`);
    // The password is not needed any more.
    queueLogin(settings, job.id, { method: 'fleet_key', keyType: 'ed25519', sudoPassword: login.sudoPassword });
    log("Added Fleet's public key and erased the password");
  }
  await runOnMachine(context, access, files, { command: 'true', loginWith: loginWithFleetKey });
  log(`Logged in as ${access.username} with Fleet's key`);
  const working = saveAccess(database, access, { method: 'fleet_key', status: 'working', hostKey: access.hostKey });
  return { access: working, files, sudoPassword: login.sudoPassword };
}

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
