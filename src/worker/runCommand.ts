import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable, type Writable } from 'node:stream';

/** Less than the 10 seconds after which Docker kills the worker. Ansible needs some of it to end its own processes. */
export const killAfterMilliseconds = 7000;
const closeAfterMilliseconds = 1000;
const mostLines = 10_000;
/** A machine that sends a line without an end would otherwise fill the memory of the worker. */
const mostAnswerBytes = 16 * 1024 * 1024;
const secretDescriptor = 3;

export interface CommandOptions {
  /** Everything that the command gets. Never the environment of the worker, which has secrets. */
  environment: Record<string, string>;
  signal: AbortSignal;
  directory?: string;
  /** A stream for a program that gets more while it runs. */
  input?: string | Readable;
  /** Comes in on file descriptor 3, so that it is in no list of processes and no environment. */
  secret?: string;
  onLine?: (line: string) => void;
  /** With `onLine`, for a command whose output another machine decides. */
  mostOutputBytes?: number;
  timeoutMilliseconds?: number;
}

export interface CommandResult {
  code: number | null;
  output: string;
  problems: string;
  hasTimedOut: boolean;
  /** Milliseconds from the start to the first output. Null without any. */
  firstOutputAfter: number | null;
}

/** Runs a program with a list of arguments, never through a shell. Throws when it cannot start or the job must stop. */
export function runCommand(command: string, parameters: string[], options: CommandOptions): Promise<CommandResult> {
  const { environment, signal, directory, input, secret, onLine, mostOutputBytes, timeoutMilliseconds } = options;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // A process group of its own, so that everything that it started ends with it.
    const child = spawn(command, parameters, {
      cwd: directory,
      env: environment,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), killAfterMilliseconds);
    };
    const startedAt = performance.now();
    let firstOutputAfter: number | null = null;
    child.stdout.once('data', () => (firstOutputAfter = performance.now() - startedAt));
    let hasTimedOut = false;
    const limit =
      timeoutMilliseconds &&
      setTimeout(() => {
        hasTimedOut = true;
        stop();
      }, timeoutMilliseconds);
    signal.addEventListener('abort', stop, { once: true });
    const finish = () => {
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      if (limit) clearTimeout(limit);
      signal.removeEventListener('abort', stop);
    };

    const secretInput = child.stdio[secretDescriptor] as Writable;
    const output: string[] = [];
    const problems: string[] = [];
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (onLine) onLine(line);
      else if (output.length < mostLines) output.push(line);
    });
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (problems.length < mostLines) problems.push(line);
    });
    let isTooLong = false;
    const stopAtLimit = (stream: Readable, mostBytes = mostAnswerBytes) => {
      let bytes = 0;
      stream.on('data', (part: Buffer) => {
        bytes += part.length;
        if (bytes <= mostBytes || stream.destroyed) return;
        isTooLong = true;
        stream.destroy();
        stop();
      });
    };
    // With `onLine` nothing is collected, and the output of a long setup may be longer.
    if (!onLine || mostOutputBytes !== undefined) stopAtLimit(child.stdout, mostOutputBytes);
    stopAtLimit(child.stderr);
    // What it started can live on and hold these open.
    child.once('exit', () => {
      closeTimer = setTimeout(
        () => [child.stdout, child.stderr, secretInput].forEach((stream) => stream.destroy()),
        closeAfterMilliseconds,
      );
    });
    child.once('error', (error) => {
      finish();
      reject(error);
    });
    child.once('close', (code) => {
      if (signal.aborted || hasTimedOut) killGroup(child.pid, 'SIGKILL');
      finish();
      // After what the program itself said, because the last line is the reason that the owner reads.
      if (isTooLong) problems.push('The answer is too long');
      if (signal.aborted) reject(signal.reason as Error);
      else resolve({ code, output: output.join('\n'), problems: problems.join('\n'), hasTimedOut, firstOutputAfter });
    });

    // A program that ends without reading closes its side, which is no failure of ours.
    [child.stdin, secretInput].forEach((stream) => stream.on('error', () => undefined));
    if (input instanceof Readable) input.pipe(child.stdin);
    else child.stdin.end(input);
    secretInput.end(secret);
  });
}

export function killGroup(processId: number | undefined, signal: NodeJS.Signals) {
  if (processId === undefined) return;
  try {
    process.kill(-processId, signal);
  } catch {
    // It has ended already.
  }
}
