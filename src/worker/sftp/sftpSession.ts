import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
/** Also when the server asks for the password a second time. */
const sshpassWrongPassword = 5;
/** The words of ssh itself. A greeting of the server can have the same ones in the middle of a line. */
const refusal =
  /^(Permission denied, please try again|debug1: No more authentication methods|(Received disconnect|Disconnected) from .*Too many authentication failures)/;
const closeMilliseconds = 3000;
/** Of a line of ssh. The server can send a greeting without an end. */
const longestLine = 2000;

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

/** What ssh says while it connects. It is read line by line and not kept, because the server decides about a part of it. */
class LoginWatcher {
  #line = '';
  #seen = {
    changedHostKey: false,
    refused: false,
    /** The last words of ssh after a refusal, which count at any time. The others can also come from a program on the server. */
    refusedAtEnd: false,
    expired: false,
    triedToLogIn: false,
    loggedIn: false,
    closed: false,
    noSuchHost: false,
    nothingInCommon: false,
    connectionRefused: false,
  };

  read(part: string) {
    const lines = (this.#line + part).split('\n');
    this.#line = (lines.pop() ?? '').slice(0, longestLine);
    lines.forEach((line) => this.#readLine(line.slice(0, longestLine)));
  }

  end() {
    this.#readLine(this.#line);
    this.#line = '';
  }

  #readLine(line: string) {
    const seen = this.#seen;
    seen.changedHostKey ||= changedHostKey.test(line);
    seen.refused ||= refusal.test(line);
    seen.refusedAtEnd ||= /^\S+@\S+: Permission denied \(/.test(line);
    seen.expired ||= /password change required|password has expired/i.test(line);
    seen.triedToLogIn ||= /^debug1: Next authentication method: (password|publickey)/.test(line);
    seen.loggedIn ||= line.startsWith('Authenticated to ');
    seen.closed ||= /^(Connection (closed|reset) by|Received disconnect|kex_exchange_identification)/.test(line);
    seen.noSuchHost ||= /Could not resolve hostname/i.test(line);
    seen.nothingInCommon ||= /no matching (host key type|key exchange method|cipher|MAC) found/i.test(line);
    seen.connectionRefused ||= /Connection refused/i.test(line);
  }

  /** The first that fits. A refusal comes before all that would let Fleet try again. */
  explain(
    login: SftpLogin,
    { hasTimedOut, code, error }: { hasTimedOut: boolean; code: number | null; error: unknown },
  ): SftpFailure {
    const { host, port } = login;
    const seen = this.#seen;
    const isWrongPassword = 'password' in login.proof && code === sshpassWrongPassword;
    const isLoggedIn = seen.loggedIn && !seen.refusedAtEnd && !isWrongPassword;
    if (!isLoggedIn && seen.changedHostKey) {
      return new SftpFailure(
        'host_key_changed',
        `The fingerprint of ${host} is not the one that you confirmed, so Fleet stopped before the login`,
      );
    }
    // OpenSSH says it after the login, and then starts no SFTP.
    if (seen.expired && (isLoggedIn ? !this.hasBegun : seen.triedToLogIn)) {
      return new SftpFailure('refused', `${host} wants a new password for this user. Set one at the provider`);
    }
    const what = 'password' in login.proof ? 'password' : "user with Fleet's key";
    if (!isLoggedIn && (seen.refused || seen.refusedAtEnd || isWrongPassword)) {
      return new SftpFailure('refused', `${host} refused the ${what}`);
    }
    // It got the password or key and did not say yes. To try again by itself could be one refused login after the other.
    if (!isLoggedIn && seen.triedToLogIn) {
      return new SftpFailure('refused', `${host} ended or never answered the login of the ${what}`);
    }
    if (isLoggedIn) {
      if (hasTimedOut) return new SftpFailure('unreachable', `${host} did not answer in time after the login`, true);
      if (!(error instanceof SftpError)) throw error;
      if (error.kind === 'closed' && this.hasBegun) {
        return new SftpFailure('unreachable', `${host} ended the connection while Fleet was reading`, true);
      }
      if (error.kind === 'closed') {
        const reasons = 'The password may have expired, or this user may not use SFTP';
        return new SftpFailure('folder', `The login works, but ${host} starts no SFTP. ${reasons}`, true);
      }
      if (error.kind === 'answer') {
        return new SftpFailure('folder', `The login works, but ${host} does not answer as an SFTP server does`, true);
      }
      return new SftpFailure('folder', `The login works, but the folder ${error.message}`, true);
    }
    if (seen.noSuchHost) return new SftpFailure('unreachable', `There is no address for the name ${host}`);
    if (seen.connectionRefused) return new SftpFailure('unreachable', `Nothing answers on port ${port} of ${host}`);
    if (seen.nothingInCommon) {
      return new SftpFailure('unreachable', `${host} offers only old encryption that Fleet does not use`);
    }
    if (seen.closed) {
      return new SftpFailure(
        'unreachable',
        `${host} ended the connection before the login. Some servers do so for a while after many connections`,
      );
    }
    return new SftpFailure('unreachable', `${host} does not answer on port ${port}`);
  }

  /** The server has greeted as an SFTP server. */
  hasBegun = false;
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
    ...proofOptions,
  ].flatMap(([name = '', value = '']) => ['-o', `${name}=${value}`]);
  // `-v` says which step of the login failed. `-s` asks for SFTP, so no command runs there.
  return ['-F', '/dev/null', '-T', '-v', ...options, '-p', String(port), '-l', username, '-s', '--', host, 'sftp'];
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
  const watcher = new LoginWatcher();
  messages.setEncoding('utf8').on('data', (part: string) => watcher.read(part));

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
      watcher.hasBegun = true;
      return await work(client, Math.round(performance.now() - startedAt));
    } catch (error) {
      await end();
      signal.throwIfAborted();
      if (start.problem) throw start.problem;
      watcher.end();
      throw watcher.explain(login, { hasTimedOut, code: child.exitCode, error });
    }
  } finally {
    await end();
    clearTimeout(limit);
    clearTimeout(killTimer);
    signal.removeEventListener('abort', stop);
  }
}
