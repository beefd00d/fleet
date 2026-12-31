import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directRoute, type Gateway } from '../../server/home/homeGateway';
import type { WorkerSettings } from '../../server/settings';
import type { MachineRead } from '../../shared';
import { commandEnvironment, writeKnownSshFiles, type SshFiles } from '../ssh';
import { openThroughGateway, runOnGateway, type GatewayStream } from './gatewayConnection';

type GatewayCommand = Parameters<typeof runOnGateway>[1];
export type AskGateway = (command: GatewayCommand) => Promise<{ output: string } | { problem: string }>;

export interface GatewayRunning {
  settings: WorkerSettings;
  signal: AbortSignal;
  /** Gets one entry for each login, for the diagnostics. */
  reads: MachineRead[];
}

/** For a scheduled task, which has no folder of a job. The keys are gone when `work` ends. */
async function withLogin<Result>(
  { machineId, hostKey }: Gateway,
  { settings, signal }: Pick<GatewayRunning, 'settings' | 'signal'>,
  work: (files: SshFiles, running: { environment: Record<string, string>; signal: AbortSignal }) => Promise<Result>,
): Promise<Result> {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-home-'));
  try {
    // Nothing here writes what the gateway prints.
    const files = writeKnownSshFiles(
      { directory, settings, protectSecret: () => undefined },
      { machineId, hostKey, route: directRoute },
    );
    return await work(files, { environment: commandEnvironment({ directory }), signal });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Runs commands on the gateway itself. */
export const withGateway = <Result>(
  gateway: Gateway,
  { reads, ...rest }: GatewayRunning,
  work: (ask: AskGateway) => Promise<Result>,
): Promise<Result> =>
  withLogin(gateway, rest, (files, running) =>
    work(async ({ command, ...options }) => {
      const startedAt = performance.now();
      // The empty line marks the end of the login.
      const { firstOutputAfter, ...answer } = await runOnGateway(
        gateway,
        { ...options, command: `echo; ${command}` },
        files,
        running,
      );
      const total = performance.now() - startedAt;
      reads.push({
        machineId: gateway.machineId,
        login: Math.round(firstOutputAfter ?? total),
        program: firstOutputAfter === null ? null : Math.round(total - firstOutputAfter),
        save: null,
        answerBytes: 'output' in answer ? Buffer.byteLength(answer.output.trim()) : 0,
      });
      return answer;
    }),
  );

/** Gives a connection to a port behind the gateway. */
export const withStreamThroughGateway = <Result>(
  gateway: Gateway,
  target: { host: string; port: number },
  options: Pick<GatewayRunning, 'settings' | 'signal'>,
  work: (connection: GatewayStream) => Promise<Result>,
): Promise<Result> =>
  withLogin(gateway, options, async (files, running) => {
    const connection = openThroughGateway(gateway, target, files, running);
    try {
      return await work(connection);
    } finally {
      connection.close();
    }
  });
