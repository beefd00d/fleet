import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { SftpProblem } from '../../shared';
import { changedHostKey, hostKeyNameOf } from '../home/gatewayConnection';
import { killAfterMilliseconds, killGroup } from '../runCommand';
import { commandEnvironment } from '../ssh';
import { SftpClient, SftpError } from './sftpClient';

const connectSeconds = 15;
const privateFileMode = 0o600;
const secretDescriptor = 3;
/** Of what ssh says and of what the server shows to people. Both are a few lines, and a server can send them without an end. */
const mostMessageBytes = 256 * 1024;
const messageCheckMilliseconds = 250;
const logFile = 'log';
/** ssh makes it after the login. */
const loggedInFile = 'logged-in';
const closeMilliseconds = 3000;

export interface SftpLogin {
  machineId: string;
  host: string;
  port: number;
  username: string;
  /** The one that the owner confirmed. ssh sends nothing secret to a server with another. */
  hostKey: string;
  proof: { password: string } | { privateKey: string };
}

/** Why Fleet could not look, in a sentence of its own. What the server said is in none of them. */
export class SftpFailure extends Error {
  constructor(
    readonly kind: SftpProblem['kind'],
    message: string,
    /** Then it says nothing about the login, only about what Fleet looked at after it. */
    readonly hasLoggedIn = false,
  ) {
    super(message);
  }
}

interface SessionEnd {
  /** What ssh itself wrote, without what the server shows to people. The server can still put words into it. */
  log: string;
  /** From `LocalCommand`, which ssh starts only after the server said yes. No server can pretend it. */
  hasLoggedIn: boolean;
  /** The server has greeted as an SFTP server. */
  hasBegun: boolean;
  hasTimedOut: boolean;
  isFlooded: boolean;
  error: unknown;
}

const triedToLogIn = /^debug1: Next authentication method: (password|publickey)/m;
/** ssh found no way to log in that both sides want, and sent nothing. */
const methodNotOffered = /^(debug1: No more authentication methods to try|\S+@\S+: Permission denied \()/m;
const connectionClosed = /^(Connection (closed|reset) by|Received disconnect|kex_exchange_identification)/m;

/** Only the two facts that no server can pretend decide whether Fleet may try again by itself. The log chooses the words for the rest. */
function explainEnd(login: SftpLogin, end: SessionEnd): SftpFailure {
  const { host, port } = login;
  const { log, hasLoggedIn, hasBegun, hasTimedOut, isFlooded, error } = end;
  if (!hasLoggedIn) {
    const isWithPassword = 'password' in login.proof;
    // Without a clear yes it counts as refused, whatever ended it.
    if (triedToLogIn.test(log)) {
      return new SftpFailure(
        'refused',
        isWithPassword
          ? `${host} did not accept the password. It may be wrong or expired`
          : `${host} did not accept Fleet's key for this user`,
      );
    }
    // That can hide the line which says that the login was tried.
    if (isFlooded) return new SftpFailure('refused', `${host} sent far more data than a login needs, so Fleet stopped`);
    if (changedHostKey.test(log)) {
      return new SftpFailure(
        'host_key_changed',
        `The fingerprint of ${host} is not the one you confirmed, so Fleet stopped before the login`,
      );
    }
    if (methodNotOffered.test(log)) {
      return new SftpFailure(
        'refused',
        `${host} offers this user no login with ${isWithPassword ? 'only a password' : "only Fleet's key"}`,
      );
    }
    if (/Could not resolve hostname/i.test(log)) {
      return new SftpFailure('unreachable', `The name ${host} has no address in DNS`);
    }
    if (/Connection refused/i.test(log)) {
      return new SftpFailure('unreachable', `Nothing responds on port ${port} of ${host}`);
    }
    if (/no matching (host key type|key exchange method|cipher|MAC) found/i.test(log)) {
      return new SftpFailure('unreachable', `${host} offers only outdated encryption that Fleet does not use`);
    }
    if (connectionClosed.test(log)) {
      return new SftpFailure(
        'unreachable',
        `${host} ended the connection before the login. Some servers do this for a while after many connections`,
      );
    }
    return new SftpFailure('unreachable', `${host} does not respond on port ${port}`);
  }
  if (hasTimedOut) return new SftpFailure('unreachable', `${host} did not respond in time after the login`, true);
  if (!isFlooded && !(error instanceof SftpError)) throw error;
  const kind = error instanceof SftpError && !isFlooded ? error.kind : 'answer';
  if (kind === 'closed' && hasBegun) {
    return new SftpFailure('unreachable', `${host} ended the connection while Fleet was reading`, true);
  }
  if (kind === 'closed') {
    const reasons = 'The password may have expired, or this user may not be allowed to use SFTP';
    return new SftpFailure('folder', `The login works, but ${host} does not start SFTP. ${reasons}`, true);
  }
  if (kind === 'answer') {
    return new SftpFailure('folder', `The login works, but ${host} does not respond like an SFTP server`, true);
  }
  return new SftpFailure('folder', `The login works, but the folder ${(error as SftpError).message}`, true);
}

/** The start of a file, or nothing when ssh has not made it. */
function readStart(file: string, mostBytes: number): string {
  if (!existsSync(file)) return '';
  const descriptor = openSync(file, 'r');
  try {
    const start = Buffer.alloc(mostBytes);
    return start.toString('latin1', 0, readSync(descriptor, start, 0, mostBytes, 0));
  } finally {
    closeSync(descriptor);
  }
}

/** As in `src/worker/ssh.ts`: never the settings or keys of somebody else, and only the host key that the owner confirmed. */
function sshParameters({ machineId, host, port, username, proof }: SftpLogin, directory: string): string[] {
  const proofOptions =
    'password' in proof
      ? [
          ['PubkeyAuthentication', 'no'],
          ['PreferredAuthentications', 'password'],
          ['NumberOfPasswordPrompts', '1'],
        ]
      : [
          ['BatchMode', 'yes'],
          ['PreferredAuthentications', 'publickey'],
          ['IdentityFile', join(directory, 'key')],
        ];
  const options = [
    ['IdentitiesOnly', 'yes'],
    ['IdentityAgent', 'none'],
    ['ForwardAgent', 'no'],
    ['UserKnownHostsFile', join(directory, 'known-hosts')],
    ['GlobalKnownHostsFile', '/dev/null'],
    ['HostKeyAlias', hostKeyNameOf(machineId)],
    ['StrictHostKeyChecking', 'yes'],
    ['UpdateHostKeys', 'no'],
    ['ConnectTimeout', String(connectSeconds)],
    ['ServerAliveInterval', '15'],
    ['PermitLocalCommand', 'yes'],
    ['LocalCommand', `: > '${join(directory, loggedInFile).replaceAll('%', '%%')}'`],
    ...proofOptions,
  ].flatMap(([name = '', value = '']) => ['-o', `${name}=${value}`]);
  // `-v` says which step of the login failed, and `-E` keeps that apart from the greeting of the server. `-s` asks for SFTP, so no
  // command runs there.
  return [
    '-F',
    '/dev/null',
    '-E',
    join(directory, logFile),
    '-T',
    '-v',
    ...options,
    '-p',
    String(port),
    '-l',
    username,
    '-s',
    '--',
    host,
    'sftp',
  ];
}

interface SessionLimits {
  signal: AbortSignal;
  limitMilliseconds: number;
}

/**
 * Logs in once, does the work and logs out. Throws an `SftpFailure` for everything that the storage or the way to it can do wrong. It never
 * tries twice, because a server can count each login that it refuses.
 */
export async function withSftp<Result>(
  login: SftpLogin,
  { signal, limitMilliseconds }: SessionLimits,
  work: (client: SftpClient, connectMilliseconds: number) => Promise<Result>,
): Promise<Result> {
  signal.throwIfAborted();
  const directory = mkdtempSync(join(tmpdir(), 'fleet-sftp-'));
  try {
    writeFileSync(join(directory, 'known-hosts'), `${hostKeyNameOf(login.machineId)} ${login.hostKey}\n`);
    const { proof } = login;
    if ('privateKey' in proof) writeFileSync(join(directory, 'key'), proof.privateKey, { mode: privateFileMode });
    return await runSession(login, directory, { signal, limitMilliseconds }, work);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function runSession<Result>(
  login: SftpLogin,
  directory: string,
  { signal, limitMilliseconds }: SessionLimits,
  work: (client: SftpClient, connectMilliseconds: number) => Promise<Result>,
) {
  const { proof } = login;
  const parameters = sshParameters(login, directory);
  const withPassword = 'password' in proof;
  // The password comes in on its own descriptor, so that it is in no list of processes and no environment.
  const child = spawn(
    withPassword ? 'sshpass' : 'ssh',
    withPassword ? ['-d', String(secretDescriptor), 'ssh', ...parameters] : parameters,
    { env: commandEnvironment({ directory }), detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  const input = child.stdin;
  const output = child.stdout;
  const messages = child.stderr;
  const secretInput = child.stdio[secretDescriptor] as Writable;
  // A program that ends without reading closes its side, which is no failure of ours.
  [input, secretInput].forEach((stream) => stream.on('error', () => undefined));

  const start: { problem: Error | null } = { problem: null };
  const closed = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      start.problem = error;
      output.destroy();
      resolve();
    });
    child.once('close', () => resolve());
  });
  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    output.destroy();
    killGroup(child.pid, 'SIGTERM');
    killTimer ??= setTimeout(() => {
      killGroup(child.pid, 'SIGKILL');
      [messages, secretInput].forEach((stream) => stream.destroy());
    }, killAfterMilliseconds);
  };
  const flood = { isSeen: false };
  const stopFlood = () => {
    flood.isSeen = true;
    stop();
  };
  let messageBytes = 0;
  messages.on('data', (part: Buffer) => {
    messageBytes += part.length;
    if (messageBytes > mostMessageBytes) stopFlood();
  });
  const log = join(directory, logFile);
  const isLogTooLong = () => (statSync(log, { throwIfNoEntry: false })?.size ?? 0) > mostMessageBytes;
  const logCheck = setInterval(() => {
    if (isLogTooLong()) stopFlood();
  }, messageCheckMilliseconds);
  let hasBegun = false;
  let hasTimedOut = false;
  const limit = setTimeout(() => {
    hasTimedOut = true;
    stop();
  }, limitMilliseconds);
  signal.addEventListener('abort', stop, { once: true });
  const end = async () => {
    input.end();
    const endTimer = setTimeout(stop, closeMilliseconds);
    await closed;
    clearTimeout(endTimer);
  };

  try {
    secretInput.end(withPassword ? `${proof.password}\n` : undefined);
    const startedAt = performance.now();
    const client = new SftpClient(input, output);
    try {
      await client.begin();
      hasBegun = true;
      return await work(client, Math.round(performance.now() - startedAt));
    } catch (error) {
      await end();
      signal.throwIfAborted();
      if (start.problem) throw start.problem;
      throw explainEnd(login, {
        log: readStart(log, mostMessageBytes),
        hasLoggedIn: hasBegun || existsSync(join(directory, loggedInFile)),
        hasBegun,
        hasTimedOut,
        isFlooded: flood.isSeen || isLogTooLong(),
        error,
      });
    }
  } finally {
    await end();
    clearTimeout(limit);
    clearInterval(logCheck);
    clearTimeout(killTimer);
    signal.removeEventListener('abort', stop);
  }
}
