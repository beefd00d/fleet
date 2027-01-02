import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ownerLogin = 'owner@example.dev';
export const signedHeaders = { 'Tailscale-User-Login': ownerLogin };

const startLimitMilliseconds = 15_000;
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
    env: { PATH: `node_modules/.bin:${process.env.PATH ?? ''}`, ...environment },
  });
  let output = '';
  const running: RunningProcess = { output: () => output, stop: () => stop(child) };
  return new Promise((resolve, reject) => {
    const limit = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`"${readyText}" did not appear. ${output}`));
    }, startLimitMilliseconds);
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

function stop(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once('exit', resolve);
    child.kill('SIGTERM');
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
