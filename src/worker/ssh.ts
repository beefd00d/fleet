import { mkdirSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { markUnreachable, readAccess, recordRefusedLogin, setAccessStatus, type Access } from '../server/ssh/access';
import { jobParametersSchema } from '../server/jobs/jobParameters';
import { fingerprintOf } from '../server/ssh/fingerprint';
import { openFleetKeys } from '../server/ssh/fleetKeys';
import type { FleetKeyType } from '../shared';
import { StepFailure, type JobContext } from './jobContext';
import { runCommand, type CommandResult } from './runCommand';
import { saveFinding } from './saveFinding';

const portWaitMilliseconds = 30_000;
const portAnswerMilliseconds = 10_000;
const longestPortWaitMilliseconds = 10 * 60_000;
const connectSeconds = 15;
const commandMilliseconds = 60_000;
const privateFolderMode = 0o700;
const privateFileMode = 0o600;
const sshFailed = 255;
const sshpassWrongPassword = 5;
const refusedConnection = 'refused the connection';
const expiredPassword = /password change required|password has expired/i;

/** Waits until something accepts connections, without trying to log in. A new server may still be starting. */
export async function waitForPort({ database, log, signal }: JobContext, { id, host, port }: Access) {
  const until = Date.now() + longestPortWaitMilliseconds;
  let problem = await tryPort(host, port, signal);
  while (problem) {
    if (Date.now() + portWaitMilliseconds > until) {
      const advice =
        problem === refusedConnection
          ? 'Its SSH server is not running, or uses another port'
          : 'Check the address, that the machine is on, and that no firewall of the provider blocks the port';
      markUnreachable(database, id);
      const reason = problem === refusedConnection ? 'connection_refused' : 'no_answer';
      throw new StepFailure(`Port ${port} of ${host} ${problem}. ${advice}`, reason);
    }
    log(`Port ${port} of ${host} ${problem}. Fleet tries again in 30 seconds, for up to 10 minutes`);
    await wait(portWaitMilliseconds, undefined, { signal });
    problem = await tryPort(host, port, signal);
  }
}

/** Null when it answers. */
async function tryPort(host: string, port: number, signal: AbortSignal): Promise<string | null> {
  const answer = await probePort(host, port, signal);
  if (answer === 'open') return null;
  return answer === 'refused' ? refusedConnection : 'does not answer';
}

/** `no_route` when this machine cannot even try, such as an IPv6 address without IPv6 here. */
export type PortAnswer = 'open' | 'refused' | 'silent' | 'no_route';
const noRouteCodes: readonly (string | undefined)[] = ['ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'];

/** Asks a port once, without a login. */
export function probePort(host: string, port: number, signal: AbortSignal): Promise<PortAnswer> {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: portAnswerMilliseconds });
    const finish = (answer: PortAnswer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.once('connect', () => finish('open'));
    socket.once('timeout', () => finish('silent'));
    socket.once('error', ({ code }: NodeJS.ErrnoException) => {
      if (code === 'ECONNREFUSED') finish('refused');
      else finish(noRouteCodes.includes(code) ? 'no_route' : 'silent');
    });
  });
}

/** Everything that ssh and Ansible need to log in, as files that go away with the job. */
export interface SshFiles {
  keyFiles: Record<FleetKeyType, string>;
  knownHostsFile: string;
  controlDirectory: string;
}

export function writeSshFiles(context: JobContext, access: Access): SshFiles {
  if (!access.hostKey) throw new StepFailure('The fingerprint of this machine is not known. Read it first');
  const confirmed = jobParametersSchema.parse(context.job.parameters).fingerprint;
  if (fingerprintOf(access.hostKey) !== confirmed) {
    throw new StepFailure(
      'You confirmed another fingerprint after this job was started. Start with "Set up" on the page of the machine',
    );
  }
  return writeKnownSshFiles(context, access);
}

/** For a login that has worked before. The host key in its row is the one that the owner confirmed then. */
export function writeKnownSshFiles(
  { directory, settings, protectSecret }: Pick<JobContext, 'directory' | 'settings' | 'protectSecret'>,
  access: Access,
): SshFiles {
  let keys: Record<FleetKeyType, string>;
  try {
    keys = openFleetKeys(settings);
  } catch {
    throw new StepFailure("Fleet's own SSH key cannot be opened. FLEET_SECRET_KEY is missing or has changed");
  }
  // Line by line, as output is.
  Object.values(keys).forEach((key) =>
    key
      .split('\n')
      .filter((line) => line && !line.startsWith('-----'))
      .forEach(protectSecret),
  );
  const save = (name: string, content: string) => {
    const file = join(directory, name);
    writeFileSync(file, content, { mode: privateFileMode });
    return file;
  };
  const controlDirectory = join(directory, 'connections');
  mkdirSync(controlDirectory, { recursive: true, mode: privateFolderMode });
  return {
    keyFiles: { ed25519: save('ed25519', keys.ed25519), rsa4096: save('rsa4096', keys.rsa4096) },
    knownHostsFile: save('known-hosts', `${hostKeyName(access)} ${access.hostKey}\n`),
    controlDirectory,
  };
}

/** One name for all addresses and ports of a machine, because its host key is the same on each of them. */
const hostKeyName = ({ machineId }: Access) => `fleet-${machineId}`;

/** Never the owner's settings, never another key, and only the host key that the owner confirmed. */
export const sshOptions = (access: Access, { knownHostsFile }: SshFiles): string[] =>
  [
    ['IdentitiesOnly', 'yes'],
    ['IdentityAgent', 'none'],
    ['UserKnownHostsFile', knownHostsFile],
    ['GlobalKnownHostsFile', '/dev/null'],
    ['HostKeyAlias', hostKeyName(access)],
    ['StrictHostKeyChecking', 'yes'],
    ['UpdateHostKeys', 'no'],
    ['ConnectTimeout', String(connectSeconds)],
    ['ServerAliveInterval', '15'],
  ].flatMap(([name = '', value = '']) => ['-o', `${name}=${value}`]);

const keyOptions = (keyFile: string) => [
  '-i',
  keyFile,
  '-o',
  'BatchMode=yes',
  '-o',
  'PreferredAuthentications=publickey',
];
const passwordOptions = [
  '-o',
  'PubkeyAuthentication=no',
  '-o',
  'PreferredAuthentications=password',
  '-o',
  'NumberOfPasswordPrompts=1',
];

export type LoginWith = { keyType: FleetKeyType } | { password: string };

interface MachineCommand {
  command: string;
  input?: string;
  loginWith: LoginWith;
  timeoutMilliseconds?: number;
}

/** Runs one fixed command on the machine over a new connection. Values go in through `input`, never into the command. */
export async function runOnMachine(
  context: JobContext,
  access: Access,
  files: SshFiles,
  command: MachineCommand,
): Promise<CommandResult> {
  const isWithPassword = 'password' in command.loginWith;
  const result = await runSsh(context, access, files, command);
  if (result.hasTimedOut) throw new StepFailure(`${access.host} did not answer in time`, 'no_answer');
  const mustChangePassword = expiredPassword.test(result.problems);
  if (mustChangePassword || result.code === sshFailed || (isWithPassword && result.code === sshpassWrongPassword)) {
    const isRefused = result.code === sshpassWrongPassword || /Permission denied/i.test(result.problems);
    throw await explainLoginFailure(context, access, { problems: result.problems, isWithPassword, isRefused });
  }
  return result;
}

/** The same without a look at the result. A failure changes nothing that Fleet knows about the login. */
export function runSsh(
  { directory, signal }: Pick<JobContext, 'directory' | 'signal'>,
  access: Access,
  files: SshFiles,
  { command, input, loginWith, timeoutMilliseconds = commandMilliseconds }: MachineCommand,
): Promise<CommandResult> {
  const isWithPassword = 'password' in loginWith;
  const parameters = [
    '-F',
    '/dev/null',
    '-T',
    ...sshOptions(access, files),
    ...(isWithPassword ? passwordOptions : keyOptions(files.keyFiles[loginWith.keyType])),
    '-p',
    String(access.port),
    '-l',
    access.username,
    '--',
    access.host,
    command,
  ];
  return runCommand(
    isWithPassword ? 'sshpass' : 'ssh',
    isWithPassword ? ['-d', '3', 'ssh', ...parameters] : parameters,
    {
      environment: commandEnvironment({ directory }),
      signal,
      timeoutMilliseconds,
      ...(input !== undefined && { input }),
      ...(isWithPassword && { secret: `${loginWith.password}\n` }),
    },
  );
}

/** What a program that Fleet starts may see. The worker's own environment has secrets. */
export const commandEnvironment = ({ directory }: Pick<JobContext, 'directory'>): Record<string, string> => ({
  PATH: process.env.PATH ?? '',
  HOME: directory,
  // Ansible leaves folders behind when it is stopped.
  TMPDIR: directory,
  LC_ALL: 'C.UTF-8',
});

/** Finds out why a login failed, remembers it, and counts a refused one. */
async function explainLoginFailure(
  context: JobContext,
  access: Access,
  { problems, isWithPassword, isRefused }: { problems: string; isWithPassword: boolean; isRefused: boolean },
): Promise<StepFailure> {
  const { host, port, username } = access;
  context.log(problems);
  const save = (status: Access['status'], { isCounted = false } = {}) =>
    saveFinding(context, (transaction) => {
      // The step before may have found a better way in and removed this one.
      if (readAccess(transaction, access.id)) setAccessStatus(transaction, access.id, status);
      if (isCounted) recordRefusedLogin(transaction, access);
    });
  if (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key is known/i.test(problems)) {
    await save('host_key_changed');
    return new StepFailure(
      `The fingerprint of ${host} is not the one that you confirmed, so Fleet stopped before the login. If the ` +
        'machine was installed again, read its fingerprint again. If not, somebody may be between Fleet and the machine',
      'host_key_changed',
    );
  }
  if (expiredPassword.test(problems)) {
    await save('refused');
    return new StepFailure(
      `${host} wants a new password for ${username} at the first login. Log in once yourself, choose one, and enter it here`,
      'password_expired',
    );
  }
  if (isWithPassword && isRefused) {
    await save('refused', { isCounted: true });
    if (/Permission denied \((?!.*password)/.test(problems)) {
      return new StepFailure(
        `${host} does not accept passwords for ${username}. Add Fleet's public key to the machine and log in with that`,
        'password_not_accepted',
      );
    }
    return new StepFailure(
      `${host} refused the password for ${username}. Check the user name and the password`,
      'password_refused',
    );
  }
  if (isRefused || /Too many authentication failures/i.test(problems)) {
    await save('refused', { isCounted: true });
    return new StepFailure(
      `${host} refused Fleet's key for ${username}. Check the user name, and that Fleet's public key is on the machine`,
      'key_refused',
    );
  }
  await saveFinding(context, (transaction) => markUnreachable(transaction, access.id));
  return new StepFailure(
    `Fleet could not connect to port ${port} of ${host}: ${problems.split('\n').at(-1) ?? ''}`,
    'no_answer',
  );
}
