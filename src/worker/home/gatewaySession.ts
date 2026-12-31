import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directRoute, type Gateway } from '../../server/home/homeGateway';
import type { WorkerSettings } from '../../server/settings';
import type { MachineRead } from '../../shared';
import { commandEnvironment, writeKnownSshFiles } from '../ssh';
import { runOnGateway } from './gatewayConnection';

type GatewayCommand = Parameters<typeof runOnGateway>[1];
export type AskGateway = (command: GatewayCommand) => Promise<{ output: string } | { problem: string }>;

export interface GatewayRunning {
  settings: WorkerSettings;
  signal: AbortSignal;
  /** Gets one entry for each login, for the diagnostics. */
  reads: MachineRead[];
}

/** For a scheduled task, which has no folder of a job. The keys are gone when `work` ends. */
export async function withGateway<Result>(
  gateway: Gateway,
  { settings, signal, reads }: GatewayRunning,
  work: (ask: AskGateway) => Promise<Result>,
): Promise<Result> {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-home-'));
  try {
    const { machineId, hostKey } = gateway;
    // Nothing here writes what the gateway prints.
    const files = writeKnownSshFiles(
      { directory, settings, protectSecret: () => undefined },
      { machineId, hostKey, route: directRoute },
    );
    const running = { environment: commandEnvironment({ directory }), signal };
    return await work(async ({ command, ...rest }) => {
      const startedAt = performance.now();
      // The empty line marks the end of the login.
      const { firstOutputAfter, ...answer } = await runOnGateway(
        gateway,
        { ...rest, command: `echo; ${command}` },
        files,
        running,
      );
      const total = performance.now() - startedAt;
      reads.push({
        machineId,
        login: Math.round(firstOutputAfter ?? total),
        program: firstOutputAfter === null ? null : Math.round(total - firstOutputAfter),
        save: null,
        answerBytes: 'output' in answer ? Buffer.byteLength(answer.output.trim()) : 0,
      });
      return answer;
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
