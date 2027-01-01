import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import { readContainerEnvironment } from './containerEnvironment';

/**
 * Before every file of unit tests. A test is the process `web`, with exactly the variables of that container, and what
 * the code of the worker calls gets those of the container `worker`. A test sets only what it is about, never a variable
 * to make other code work.
 */
const machineVariables: readonly string[] = ['PATH', 'NODE_ENV'];

for (const name of Object.keys(process.env)) if (name.startsWith('FLEET_')) delete process.env[name];
for (const [name, value] of Object.entries(readContainerEnvironment('web'))) {
  if (!machineVariables.includes(name)) process.env[name] = value;
}

// A folder for this file alone, because some tests look at what the worker leaves there, and other files and other runs use the usual one.
const temporaryFolder = mkdtempSync(join(tmpdir(), 'fleet-file-'));
process.env.TMPDIR = temporaryFolder;
afterAll(() => rmSync(temporaryFolder, { recursive: true, force: true }));

const workerFolder = '/src/worker/';

function isCalledByWorker(): boolean {
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = Infinity;
  const { stack = '' } = new Error();
  Error.stackTraceLimit = stackTraceLimit;
  return stack.includes(workerFolder);
}

vi.mock('../src/server/settings', async (load) => {
  const settings = await load<typeof import('../src/server/settings')>();
  return {
    ...settings,
    getWebSettings: () =>
      isCalledByWorker() ? settings.parseWebSettings(readContainerEnvironment('worker')) : settings.getWebSettings(),
  };
});
