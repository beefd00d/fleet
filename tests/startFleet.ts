import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ownerLogin = 'owner@example.dev';
export const signedHeaders = { 'Tailscale-User-Login': ownerLogin };

const startLimitMilliseconds = 15_000;
const groupStopMilliseconds = 10_000;
const mostPortTries = 5;

export interface RunningProcess {
  output: () => string;
  stop: () => Promise<number | null>;
}

export interface RunningFleet extends RunningProcess {
  address: string;
  dataDirectory: string;
}

/** `directory` has the folders of another build. */
export async function startFleet(
  environment: Record<string, string> = {},
  directory = process.cwd(),
): Promise<RunningFleet> {
  const dataDirectory = environment.FLEET_DATA_DIRECTORY ?? mkdtempSync(join(tmpdir(), 'fleet-test-'));
  const { port, running } = await startOnPort(environment.FLEET_PORT, (chosen) =>
    startProcess(
      'dist/web/main.js',
      {
        NODE_ENV: 'production',
        FLEET_DATA_DIRECTORY: dataDirectory,
        FLEET_SOCKET_DIRECTORY: dataDirectory,
        FLEET_OWNER_LOGINS: ownerLogin,
        ...environment,
        FLEET_PORT: chosen,
      },
      'Fleet is ready',
      directory,
    ),
  );
  return {
    ...running,
    address: `http://127.0.0.1:${port}`,
    dataDirectory,
    stop: async () => {
      const code = await running.stop();
      if (!environment.FLEET_DATA_DIRECTORY) {
        rmSync(dataDirectory, { recursive: true });
      }
      return code;
    },
  };
}

/** A free port can be taken by something else before Fleet has it, so without a fixed one this tries another. */
export async function startOnPort(
  fixedPort: string | undefined,
  start: (port: string) => Promise<RunningProcess>,
  findPort = findFreePort,
): Promise<{ port: string; running: RunningProcess }> {
  for (let tries = 1; ; tries += 1) {
    const port = fixedPort ?? String(await findPort());
    try {
      return { port, running: await start(port) };
    } catch (error) {
      const isTaken = error instanceof Error && error.message.includes('EADDRINUSE');
      if (!isTaken || fixedPort !== undefined || tries === mostPortTries) throw error;
    }
  }
}

/** Starts a process and waits until its log contains `readyText`. Rejects with the log when it ends first. */
export function startProcess(
  file: string,
  environment: Record<string, string>,
  readyText: string,
  directory = process.cwd(),
): Promise<RunningProcess> {
  // Not the environment of the test, which could hold settings of the person who runs it.
  const child = spawn(process.execPath, ['--import', 'tsx', file], {
    cwd: directory,
    env: environmentOf(environment),
  });
  return waitUntilReady(child, {
    readyText,
    limitMilliseconds: startLimitMilliseconds,
    kill: () => child.kill('SIGKILL'),
    stop: () => stop(child),
  });
}

const environmentOf = (environment: Record<string, string>) => ({
  PATH: `node_modules/.bin:${process.env.PATH ?? ''}`,
  ...environment,
});

/**
 * Runs "$@" and ends its whole process group when the other end of the input closes. That also happens when the test run is killed, which
 * no code in the test can see.
 */
const groupScript = `
exec 3<&0 </dev/null
"$@" 3<&- &
child=$!
{ cat <&3 >/dev/null; kill -s KILL 0; } &
exec 3<&-
trap : TERM
wait "$child"
code=$?
# Stopped while it waited. The programs of the group got the signal too, and end in order.
if [ "$code" -gt 128 ]; then wait "$child"; code=$?; fi
exit "$code"
`;

/**
 * As `startProcess`, for a command that starts programs of its own, such as `pnpm dev`. They form a group that ends as a whole: when it is
 * stopped, when it is not ready in time, when its first program ends, and when the test run itself ends in any way.
 */
export function startProcessGroup(
  command: readonly string[],
  environment: Record<string, string>,
  { readyText, limitMilliseconds }: { readyText: string; limitMilliseconds: number },
): Promise<RunningProcess> {
  const child = spawn('sh', ['-c', groupScript, 'sh', ...command], {
    detached: true,
    env: environmentOf(environment),
  });
  const signal = (name: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, name);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  };
  const kill = () => signal('SIGKILL');
  // What is left of the group when the first program has ended.
  child.once('exit', kill);
  const stopGroup = () => {
    const limit = setTimeout(kill, groupStopMilliseconds);
    return stop(child, () => signal('SIGTERM')).finally(() => clearTimeout(limit));
  };
  return waitUntilReady(child, { readyText, limitMilliseconds, kill, stop: stopGroup });
}

interface WaitOptions {
  readyText: string;
  limitMilliseconds: number;
  kill: () => void;
  stop: RunningProcess['stop'];
}

function waitUntilReady(
  child: ChildProcessWithoutNullStreams,
  { readyText, limitMilliseconds, kill, stop: stopProcess }: WaitOptions,
): Promise<RunningProcess> {
  let output = '';
  const running: RunningProcess = { output: () => output, stop: stopProcess };
  return new Promise((resolve, reject) => {
    const limit = setTimeout(() => {
      kill();
      reject(new Error(`"${readyText}" did not appear. ${output}`));
    }, limitMilliseconds);
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(readyText)) {
        clearTimeout(limit);
        resolve(running);
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('exit', (code) => {
      clearTimeout(limit);
      reject(new Error(`Ended with code ${String(code)}. ${output}`));
    });
  });
}

function stop(child: ChildProcess, end: () => void = () => child.kill('SIGTERM')): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once('exit', resolve);
    end();
  });
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('No port'));
      });
    });
  });
}
