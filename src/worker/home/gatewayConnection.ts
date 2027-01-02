import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import { shellQuote } from '../../shared/shellQuote';
import type { Gateway } from '../../server/home/homeGateway';
import { runCommand, type CommandResult } from '../runCommand';
import type { PortAnswer, SshFiles } from '../ssh';

const connectSeconds = 10;
const sshFailed = 255;
/** Longer than the connection to the gateway may take, so that the two failures do not look the same. */
const probeMilliseconds = 20_000;

/** The name of a machine in the file with the known host keys. One for all its addresses and ports. */
export const hostKeyNameOf = (machineId: string) => `fleet-${machineId}`;

/** What ssh says when it refused the host key, before any login. */
export const changedHostKey = /HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key is known/i;

interface Running {
  environment: Record<string, string>;
  signal: AbortSignal;
}

/**
 * The options and the address of a login on the gateway, as the user that its setup created and with Fleet's key. The gateway only passes
 * the connection on: the login behind it is encrypted from the worker to the other machine, and no key or agent goes to the gateway.
 */
const gatewayLogin = (
  { machineId, host, port, username }: Gateway,
  { keyFiles, knownHostsFile }: Pick<SshFiles, 'keyFiles' | 'knownHostsFile'>,
  options: string[] = [],
) => [
  '-F',
  '/dev/null',
  '-T',
  ...[
    ['IdentitiesOnly', 'yes'],
    ['IdentityAgent', 'none'],
    ['ForwardAgent', 'no'],
    ['UserKnownHostsFile', knownHostsFile],
    ['GlobalKnownHostsFile', '/dev/null'],
    ['HostKeyAlias', hostKeyNameOf(machineId)],
    ['StrictHostKeyChecking', 'yes'],
    ['UpdateHostKeys', 'no'],
    ['BatchMode', 'yes'],
    ['PreferredAuthentications', 'publickey'],
    ['ConnectTimeout', String(connectSeconds)],
    ['ServerAliveInterval', '15'],
  ].flatMap(([name = '', value = '']) => ['-o', `${name}=${value}`]),
  '-i',
  keyFiles.ed25519,
  '-p',
  String(port),
  '-l',
  username,
  ...options,
  '--',
  host,
];

interface Target {
  host: string;
  port: number;
}
/** The brackets are for IPv6, and allowed around IPv4 too. */
const forwardTo = ({ host, port }: Target) => ['-W', `[${host}]:${port}`];

/**
 * For the option `ProxyCommand`, which a shell runs after ssh has replaced what begins with a percent sign. Quiet, because its messages
 * would be taken for those of the login behind it, and the gateway decides what is in some of them. `findGatewayFault` asks for the reason.
 */
export const proxyCommandOf = (gateway: Gateway, target: Target, files: SshFiles): string =>
  ['ssh', ...gatewayLogin(gateway, files, ['-o', 'LogLevel=QUIET', ...forwardTo(target)])]
    .map(shellQuote)
    .join(' ')
    .replaceAll('%', '%%');

function describeFailure({ name }: Gateway, problems: string): string {
  if (changedHostKey.test(problems)) {
    return (
      `The home gateway ${name} shows a different fingerprint than the one you confirmed, so Fleet did not connect through it. If it ` +
      `was reinstalled, set it up again. If not, someone may be intercepting the connection between Fleet and ${name}`
    );
  }
  if (/Permission denied|Too many authentication failures/i.test(problems)) {
    return `The home gateway ${name} refused Fleet's key, so Fleet cannot reach the devices behind it. Set ${name} up again`;
  }
  return (
    `The home gateway ${name} does not respond over Tailscale, so Fleet cannot reach the devices behind it. Check that ${name} is on, and in ` +
    "Tailscale's list of machines that its key has not expired"
  );
}

/** Runs one fixed command on the gateway itself. Values go in through `input`, never into the command. */
export async function runOnGateway(
  gateway: Gateway,
  { command, input, timeoutMilliseconds }: { command: string; input?: string; timeoutMilliseconds: number },
  files: SshFiles,
  running: Running,
): Promise<({ output: string } | { problem: string }) & Pick<CommandResult, 'firstOutputAfter'>> {
  const { code, output, problems, hasTimedOut, firstOutputAfter }: CommandResult = await runCommand(
    'ssh',
    [...gatewayLogin(gateway, files), command],
    { ...running, timeoutMilliseconds, ...(input !== undefined && { input }) },
  );
  if (code === sshFailed || hasTimedOut) return { problem: describeFailure(gateway, problems), firstOutputAfter };
  return { output, firstOutputAfter };
}

export interface GatewayProbe {
  /** `no_route` when the gateway is what fails. */
  answer: PortAnswer;
  /** What is wrong with the gateway, or null. */
  problem: string | null;
}

/** What the gateway said about a connection that it could not pass on. Null when it said nothing about one. */
function readRefusal({ name }: Gateway, problems: string): GatewayProbe | null {
  const refusal = /open failed: (.*)/.exec(problems)?.[1];
  if (refusal?.startsWith('administratively prohibited')) {
    const problem = `The home gateway ${name} does not forward connections. Its SSH server needs "AllowTcpForwarding yes"`;
    return { answer: 'no_route', problem };
  }
  return refusal ? { answer: /refused/i.test(refusal) ? 'refused' : 'silent', problem: null } : null;
}

/** A connection to a port behind the gateway, for a program that speaks something other than SSH. */
export interface GatewayStream {
  stream: Duplex;
  /** After the stream has failed: what is wrong with the gateway, or null when it did its part. */
  findFault: () => Promise<string | null>;
  close: () => void;
}

const longestProblems = 10_000;

export function openThroughGateway(
  gateway: Gateway,
  target: Target,
  files: SshFiles,
  { environment, signal }: Running,
): GatewayStream {
  const child = spawn('ssh', gatewayLogin(gateway, files, forwardTo(target)), {
    env: environment,
    signal,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let problems = '';
  child.stderr.on('data', (part: Buffer) => {
    if (problems.length < longestProblems) problems += part.toString();
  });
  const ended = new Promise<number | null>((resolve) => {
    child.once('close', resolve);
    // An `AbortError` is Fleet's own time limit, and no failure of the gateway.
    child.on('error', ({ name }) => resolve(name === 'AbortError' ? null : sshFailed));
  });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  // Whoever uses the stream hears of the end of it. Without this, an error after that would stop the worker.
  stream.on('error', () => undefined);
  return {
    stream,
    findFault: async () => {
      // Still running: the gateway has passed the connection on, or is the one that says nothing.
      if (child.exitCode === null && child.signalCode === null) child.kill();
      const code = await ended;
      const refusal = readRefusal(gateway, problems);
      if (refusal) return refusal.problem;
      return code === sshFailed ? describeFailure(gateway, problems) : null;
    },
    close: () => {
      stream.destroy();
      child.kill();
    },
  };
}

/** Asks a port of an SSH server behind the gateway, without a login there. */
export async function probeThroughGateway(
  gateway: Gateway,
  target: Target,
  files: SshFiles,
  running: Running,
): Promise<GatewayProbe> {
  const { code, output, problems, hasTimedOut } = await runCommand(
    'ssh',
    gatewayLogin(gateway, files, forwardTo(target)),
    { ...running, timeoutMilliseconds: probeMilliseconds },
  );
  // An SSH server speaks first, and the connection can stay open after that.
  if (code === 0 || output) return { answer: 'open', problem: null };
  const refusal = readRefusal(gateway, problems);
  if (refusal) return refusal;
  if (hasTimedOut) {
    // Either of the two can be the one that says nothing.
    const login = { command: 'true', timeoutMilliseconds: probeMilliseconds };
    const answer = await runOnGateway(gateway, login, files, running);
    return 'problem' in answer ? { answer: 'no_route', problem: answer.problem } : { answer: 'silent', problem: null };
  }
  return { answer: 'no_route', problem: describeFailure(gateway, problems) };
}

/** After a failure behind the gateway: whether the gateway is the reason. Null when it is not. */
export const findGatewayFault = async (...probe: Parameters<typeof probeThroughGateway>): Promise<string | null> =>
  (await probeThroughGateway(...probe)).problem;
