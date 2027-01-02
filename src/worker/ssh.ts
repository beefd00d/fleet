import { mkdirSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { job as jobTable } from '../server/database/schema';
import {
  isTailscaleSsh,
  markUnreachable,
  readAccess,
  recordRefusedLogin,
  rootUser,
  setAccessStatus,
  type Access,
} from '../server/ssh/access';
import { jobParametersSchema, saveJobParameters } from '../server/jobs/jobParameters';
import { fingerprintOf } from '../server/ssh/fingerprint';
import { openFleetKeys } from '../server/ssh/fleetKeys';
import type { Gateway } from '../server/home/homeGateway';
import { centralTag, fleetSshPort, serverTag, type FleetKeyType } from '../shared';
import {
  changedHostKey,
  findGatewayFault,
  hostKeyNameOf,
  probeThroughGateway,
  proxyCommandOf,
} from './home/gatewayConnection';
import { StepFailure, type JobContext } from './jobContext';
import { runCommand, type CommandOptions, type CommandResult } from './runCommand';
import { saveFinding } from './saveFinding';

const portWaitMilliseconds = 30_000;
const portAnswerMilliseconds = 10_000;
const longestPortWaitMilliseconds = 10 * 60_000;
/** A machine that has joined the tailnet is no longer being installed. It may only be starting again. */
const longestTailscaleWaitMilliseconds = 2 * 60_000;
const longestGatewayWaitMilliseconds = 2 * 60_000;
const connectSeconds = 15;
const commandMilliseconds = 60_000;
const privateFolderMode = 0o700;
const privateFileMode = 0o600;
const sshFailed = 255;
const sshpassWrongPassword = 5;
const refusedConnection = 'refused the connection';
const tailscaleRefusal = /tailnet policy does not permit/i;
/** Tailscale then waits until somebody approves the login in a browser. */
const tailscaleCheck = /requires an additional check/i;
const refusedLogin = /Permission denied|Too many authentication failures/i;
const expiredPassword = /password change required|password has expired/i;

/** Waits until something accepts connections, without trying to log in. A new server may still be starting. */
export async function waitForPort(context: JobContext, access: Access) {
  const { database, log, signal } = context;
  const { id, host, port, route } = access;
  if (route.kind === 'blocked') throw new StepFailure(route.problem, 'gateway_unavailable');
  if (route.kind === 'gateway') {
    await waitBehindGateway(context, access, route.gateway);
    return;
  }
  const isTailscale = isTailscaleSsh(database, access);
  const until = Date.now() + (isTailscale ? longestTailscaleWaitMilliseconds : longestPortWaitMilliseconds);
  let problem = await tryPort(host, port, signal);
  while (problem) {
    if (isTailscale) await stopWithoutTailscaleSsh(host, problem, signal);
    if (Date.now() + portWaitMilliseconds > until) {
      markUnreachable(database, id);
      if (isTailscale) {
        throw new StepFailure(
          `${host} does not respond over Tailscale. Check that the machine is on, and that "tailscale status" on it shows ` +
            `it as connected. The Tailscale policy must also let ${centralTag} reach ${serverTag}`,
          'not_on_tailnet',
        );
      }
      const advice =
        problem === refusedConnection
          ? 'Its SSH server is not running, or uses another port'
          : 'Check the address, that the machine is on, and that no firewall at the provider blocks the port';
      const reason = problem === refusedConnection ? 'connection_refused' : 'no_answer';
      throw new StepFailure(`Port ${port} of ${host} ${problem}. ${advice}`, reason);
    }
    log(
      `Port ${port} of ${host} ${problem}. Fleet tries again in 30 seconds, for up to ${isTailscale ? 2 : 10} minutes`,
    );
    await wait(portWaitMilliseconds, undefined, { signal });
    problem = await tryPort(host, port, signal);
  }
}

/** The machine at home is on the owner's desk and not being installed at a provider, so Fleet does not wait as long for it. */
async function waitBehindGateway(context: JobContext, access: Access, gateway: Gateway) {
  const { database, log, signal } = context;
  const { id, host, port } = access;
  const files = writeKnownSshFiles(context, access);
  const until = Date.now() + longestGatewayWaitMilliseconds;
  for (;;) {
    const running = { environment: commandEnvironment(context), signal };
    const { answer, problem } = await probeThroughGateway(gateway, access, files, running);
    if (answer === 'open') return;
    const isRefused = answer === 'refused';
    const fault = problem ?? `Port ${port} of ${host} ${isRefused ? refusedConnection : 'does not respond'}`;
    if (Date.now() + portWaitMilliseconds > until) {
      if (problem) throw new StepFailure(problem, 'gateway_unavailable');
      markUnreachable(database, id);
      throw new StepFailure(
        `${fault}. Fleet tried through the home gateway ${gateway.name}. ` +
          (isRefused
            ? 'The SSH server of the machine is not running, or uses another port'
            : `Check the address, that the machine is on, and that it is in the same network as ${gateway.name}`),
        isRefused ? 'connection_refused' : 'no_answer',
      );
    }
    log(`${fault}. Fleet tries again in 30 seconds, for up to 2 minutes`);
    await wait(portWaitMilliseconds, undefined, { signal });
  }
}

/** Throws when waiting cannot help. A port that nothing listens on is refused at once, and a firewall says nothing. */
async function stopWithoutTailscaleSsh(host: string, problem: string, signal: AbortSignal) {
  if (problem === refusedConnection) throw tailscaleSshIsOff(host);
  const otherProblem = await tryPort(host, fleetSshPort, signal);
  if (otherProblem !== null && otherProblem !== refusedConnection) return;
  throw new StepFailure(
    `${host} is on the tailnet, but does not respond on port 22. Either the firewall of the Fleet host blocks Fleet: ` +
      'run install.sh for the Fleet host again, which opens it for Fleet only. Or your Tailscale policy does not let ' +
      `${centralTag} reach port 22 of ${serverTag}`,
    'tailscale_ssh_blocked',
  );
}

const tailscaleSshIsOff = (host: string) =>
  new StepFailure(
    `Tailscale SSH is off on ${host}. Run "sudo tailscale set --ssh" on the machine, and try again`,
    'tailscale_ssh_off',
  );

/** Null when it answers. */
async function tryPort(host: string, port: number, signal: AbortSignal): Promise<string | null> {
  const answer = await probePort(host, port, signal);
  if (answer === 'open') return null;
  return answer === 'refused' ? refusedConnection : 'does not respond';
}

/** `no_route` when this machine cannot even try, such as an IPv6 address without IPv6 here. Only a timeout is silence. */
export type PortAnswer = 'open' | 'refused' | 'silent' | 'no_route';

/** A refusal shows as well that the connections of Fleet get there. */
export const hasAnswered = (answer: PortAnswer) => answer === 'open' || answer === 'refused';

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
      else finish(code === 'ETIMEDOUT' ? 'silent' : 'no_route');
    });
  });
}

/** What every SSH server says first, without being asked. */
const sshBanner = 'SSH-';

/** Whether an SSH server answers on a port where another program may be the one that is meant to. */
export function probeSshBanner(host: string, port: number, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: portAnswerMilliseconds });
    let received = '';
    const finish = (isSsh: boolean) => {
      socket.destroy();
      resolve(isSsh);
    };
    socket.on('data', (part) => {
      received += part.toString('latin1');
      if (received.length >= sshBanner.length) finish(received.startsWith(sshBanner));
    });
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

/** Everything that ssh and Ansible need to log in, as files that go away with the job. */
export interface SshFiles {
  keyFiles: Record<FleetKeyType, string>;
  knownHostsFile: string;
  controlDirectory: string;
}

export function writeSshFiles(context: JobContext, access: Access): SshFiles {
  if (!access.hostKey) throw new StepFailure('The fingerprint of this machine is unknown. Read it first');
  const confirmed = jobParametersSchema.parse(context.job.parameters).fingerprint;
  if (fingerprintOf(access.hostKey) !== confirmed) {
    throw new StepFailure(
      `You confirmed a different fingerprint after this job was started. Start with "Set up" on the machine's page`,
    );
  }
  return writeKnownSshFiles(context, access);
}

/** For a login that has worked before. The host key in its row is the one that the owner confirmed then. */
export function writeKnownSshFiles(
  { directory, settings, protectSecret }: Pick<JobContext, 'directory' | 'settings' | 'protectSecret'>,
  access: Pick<Access, 'machineId' | 'hostKey' | 'route'>,
): SshFiles {
  let keys: Record<FleetKeyType, string>;
  try {
    keys = openFleetKeys(settings);
  } catch {
    throw new StepFailure("Fleet's own SSH key cannot be decrypted. FLEET_SECRET_KEY is missing or has changed");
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
    knownHostsFile: save('known-hosts', describeKnownHosts(access)),
    controlDirectory,
  };
}

/** Each machine under a name of its own, so that the gateway cannot pass for the machine behind it, nor the other way round. */
function describeKnownHosts({ machineId, hostKey, route }: Pick<Access, 'machineId' | 'hostKey' | 'route'>): string {
  const known = [{ machineId, hostKey }, ...(route.kind === 'gateway' ? [route.gateway] : [])];
  return known.flatMap((one) => (one.hostKey ? [`${hostKeyNameOf(one.machineId)} ${one.hostKey}\n`] : [])).join('');
}

function routeOptions(access: Access, files: SshFiles): [name: string, value: string][] {
  const { route } = access;
  if (route.kind === 'direct') return [];
  // Whoever asks has been told why before. This only makes sure that nothing connects.
  return [['ProxyCommand', route.kind === 'blocked' ? 'false' : proxyCommandOf(route.gateway, access, files)]];
}

/** Never the owner's settings, never another key, and only the host key that the owner confirmed. */
export const sshOptions = (access: Access, files: SshFiles): string[] =>
  [
    ...routeOptions(access, files),
    ['IdentitiesOnly', 'yes'],
    ['IdentityAgent', 'none'],
    ['UserKnownHostsFile', files.knownHostsFile],
    ['GlobalKnownHostsFile', '/dev/null'],
    ['HostKeyAlias', hostKeyNameOf(access.machineId)],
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

/** Tailscale knows who connects, so nothing is offered and the login succeeds or fails at once. */
const tailscaleOptions = [
  '-o',
  'BatchMode=yes',
  '-o',
  'PubkeyAuthentication=no',
  '-o',
  'PreferredAuthentications=none',
];

const sharedConnectionSeconds = 120;
const shareConnection = (controlPath: string) => [
  '-o',
  'ControlMaster=auto',
  '-o',
  `ControlPath=${controlPath}`,
  '-o',
  `ControlPersist=${sharedConnectionSeconds}`,
];

export type LoginWith = { keyType: FleetKeyType } | { password: string } | 'tailscale_ssh';

function optionsFor(loginWith: LoginWith, { keyFiles }: SshFiles): string[] {
  if (loginWith === 'tailscale_ssh') return tailscaleOptions;
  return 'password' in loginWith ? passwordOptions : keyOptions(keyFiles[loginWith.keyType]);
}

interface MachineCommand {
  command: string;
  input?: CommandOptions['input'];
  loginWith: LoginWith;
  timeoutMilliseconds?: number;
  /** A file for a connection that stays open for the next commands. Only for what is asked every minute and changes nothing. */
  sharedConnection?: string;
  /** Gets each line at once. The output of the result is empty then. */
  onLine?: (line: string) => void;
  /** With `onLine`, which has no limit otherwise. */
  mostOutputBytes?: number;
}

/** Runs one fixed command on the machine over a new connection. Values go in through `input`, never into the command. */
export async function runOnMachine(
  context: JobContext,
  access: Access,
  files: SshFiles,
  command: MachineCommand,
): Promise<CommandResult> {
  // Without this, an SSH server that answers there after Tailscale SSH was turned off would be asked for Fleet's key.
  const loginWith = isTailscaleSsh(context.database, access) ? 'tailscale_ssh' : command.loginWith;
  const isWithPassword = loginWith !== 'tailscale_ssh' && 'password' in loginWith;
  const result = await runSsh(context, access, files, { ...command, loginWith });
  if (result.gatewayProblem) {
    context.log(result.problems);
    throw new StepFailure(result.gatewayProblem, 'gateway_unavailable');
  }
  if (result.hasTimedOut && !tailscaleCheck.test(result.problems)) {
    throw new StepFailure(`${access.host} did not respond in time`, 'no_answer');
  }
  const mustChangePassword = expiredPassword.test(result.problems);
  if (
    result.hasTimedOut ||
    mustChangePassword ||
    result.code === sshFailed ||
    (isWithPassword && result.code === sshpassWrongPassword)
  ) {
    const isRefused = result.code === sshpassWrongPassword || /Permission denied/i.test(result.problems);
    throw await explainLoginFailure(context, access, { problems: result.problems, loginWith, isRefused });
  }
  if (result.code === 0) await rememberLogin(context);
  return result;
}

/**
 * Right after the login, because what follows can fail and the fingerprint is proven all the same. Only once for a job:
 * saving waits when the disk is full, and nothing may wait while a machine is about to undo a change.
 */
async function rememberLogin(context: JobContext) {
  const { database, job } = context;
  const row = database.select({ parameters: jobTable.parameters }).from(jobTable).where(eq(jobTable.id, job.id)).get();
  if (jobParametersSchema.safeParse(row?.parameters).data?.hasLoggedIn) return;
  await saveFinding(context, (transaction) => saveJobParameters(transaction, job.id, { hasLoggedIn: true }));
}

export interface SshResult extends CommandResult {
  /** The home gateway is the reason of the failure, so it says nothing about the machine behind it. Also the last of the problems. */
  gatewayProblem: string | null;
}

const describeChangedHostKey = ({ host, route }: Pick<Access, 'host' | 'route'>) =>
  `The fingerprint of ${host} is not the one you confirmed, so Fleet stopped before the login. If the ` +
  'machine was reinstalled, read its fingerprint again. If not, ' +
  (route.kind === 'gateway'
    ? `another device at home may now have this address, or someone is intercepting the connection between ${route.gateway.name} and it`
    : 'someone may be intercepting the connection between Fleet and the machine');

/** The same without a look at the result. A failure changes nothing that Fleet knows about the login. */
export async function runSsh(
  { directory, signal }: Pick<JobContext, 'directory' | 'signal'>,
  access: Access,
  files: SshFiles,
  {
    command,
    input,
    loginWith,
    timeoutMilliseconds = commandMilliseconds,
    sharedConnection,
    onLine,
    mostOutputBytes,
  }: MachineCommand,
): Promise<SshResult> {
  const { route } = access;
  if (route.kind === 'blocked') {
    const { problem } = route;
    const nothing = { code: sshFailed, output: '', hasTimedOut: false, firstOutputAfter: null };
    return { ...nothing, problems: problem, gatewayProblem: problem };
  }
  const isWithPassword = loginWith !== 'tailscale_ssh' && 'password' in loginWith;
  const parameters = [
    '-F',
    '/dev/null',
    '-T',
    ...sshOptions(access, files),
    ...optionsFor(loginWith, files),
    ...(sharedConnection ? shareConnection(sharedConnection) : []),
    '-p',
    String(access.port),
    '-l',
    access.username,
    '--',
    access.host,
    command,
  ];
  const environment = commandEnvironment({ directory });
  const result = await runCommand(
    isWithPassword ? 'sshpass' : 'ssh',
    isWithPassword ? ['-d', '3', 'ssh', ...parameters] : parameters,
    {
      environment,
      signal,
      timeoutMilliseconds,
      ...(input !== undefined && { input }),
      ...(onLine && { onLine }),
      ...(mostOutputBytes !== undefined && { mostOutputBytes }),
      ...(isWithPassword && { secret: `${loginWith.password}\n` }),
    },
  );
  const hasFailed = result.code === sshFailed || result.hasTimedOut;
  const gatewayProblem =
    hasFailed && route.kind === 'gateway'
      ? await findGatewayFault(route.gateway, access, files, { environment, signal })
      : null;
  const hasOtherHostKey = hasFailed && route.kind === 'gateway' && changedHostKey.test(result.problems);
  // The last line is what a scheduled check shows.
  const reason = gatewayProblem ?? (hasOtherHostKey ? describeChangedHostKey(access) : null);
  return { ...result, problems: [result.problems, reason].filter(Boolean).join('\n'), gatewayProblem };
}

/** What a program that Fleet starts may see. The worker's own environment has secrets. */
export const commandEnvironment = ({ directory }: Pick<JobContext, 'directory'>): Record<string, string> => ({
  PATH: process.env.PATH ?? '',
  HOME: directory,
  // Ansible leaves folders behind when it is stopped.
  TMPDIR: directory,
  LC_ALL: 'C.UTF-8',
});

type FindingContext = Pick<JobContext, 'database' | 'signal' | 'log'>;

/**
 * For a login outside of a job that is tried again and again: remembers a refusal as a job does, so that nothing logs in there until the owner has
 * repaired it. Gives what is wrong. Null, with nothing remembered, when the machine refused nothing and may only be away for a moment.
 */
export async function rememberRefusal(
  context: FindingContext,
  access: Access,
  problems: string,
  loginWith: LoginWith,
): Promise<string | null> {
  const refusals = [refusedLogin, changedHostKey, expiredPassword, tailscaleRefusal, tailscaleCheck];
  if (!refusals.some((refusal) => refusal.test(problems))) return null;
  return (await explainLoginFailure(context, access, { problems, loginWith, isRefused: true })).message;
}

/** Finds out why a login failed, remembers it, and counts a refused one. */
async function explainLoginFailure(
  context: FindingContext,
  access: Access,
  { problems, loginWith, isRefused }: { problems: string; loginWith: LoginWith; isRefused: boolean },
): Promise<StepFailure> {
  const { host, port, username } = access;
  context.log(problems);
  const save = (status: Access['status'], { isCounted = false } = {}) =>
    saveFinding(context, (transaction) => {
      // The step before may have found a better way in and removed this one.
      if (readAccess(transaction, access.id)) setAccessStatus(transaction, access.id, status);
      if (isCounted) recordRefusedLogin(transaction, access);
    });
  if (changedHostKey.test(problems)) {
    await save('host_key_changed');
    return new StepFailure(describeChangedHostKey(access), 'host_key_changed');
  }
  if (tailscaleRefusal.test(problems) || tailscaleCheck.test(problems)) {
    await save('refused');
    if (username !== rootUser) {
      return new StepFailure(
        `Port ${port} of ${host} belongs to Tailscale SSH, which Fleet uses only as root. Choose Tailscale SSH as the login ` +
          `method, or use the port of the machine's SSH server for ${username}`,
      );
    }
    const fault = tailscaleCheck.test(problems)
      ? `requires each of Fleet's logins to ${host} to be approved in a browser`
      : `does not let Fleet log in to ${host} as root`;
    return new StepFailure(
      `Your Tailscale policy ${fault}. It needs the SSH rule from ${centralTag} to ${serverTag} with the user root and ` +
        `the action accept. The Fleet host needs the tag ${centralTag}, and this machine ${serverTag}`,
      'tailscale_ssh_refused',
    );
  }
  if (loginWith === 'tailscale_ssh' && isRefused) {
    await save('refused');
    return tailscaleSshIsOff(host);
  }
  if (expiredPassword.test(problems)) {
    await save('refused');
    return new StepFailure(
      `${host} requires a new password for ${username} at the first login. Log in once yourself, set one, and enter it here`,
      'password_expired',
    );
  }
  if (typeof loginWith === 'object' && 'password' in loginWith && isRefused) {
    await save('refused', { isCounted: true });
    if (/Permission denied \((?![^)]{0,200}password)/.test(problems)) {
      return new StepFailure(
        `${host} does not accept passwords for ${username}. Add Fleet's public key to the machine and use that to log in`,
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
