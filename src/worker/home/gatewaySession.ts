import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directRoute, type Gateway } from '../../server/home/homeGateway';
import type { WorkerSettings } from '../../server/settings';
import { commandEnvironment, writeKnownSshFiles } from '../ssh';
import { runOnGateway } from './gatewayConnection';

type GatewayCommand = Parameters<typeof runOnGateway>[1];
export type AskGateway = (command: GatewayCommand) => ReturnType<typeof runOnGateway>;

/** For a scheduled task, which has no folder of a job. The keys are gone when `work` ends. */
export async function withGateway<Result>(
  gateway: Gateway,
  { settings, signal }: { settings: WorkerSettings; signal: AbortSignal },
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
    return await work((command) => runOnGateway(gateway, command, files, running));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
