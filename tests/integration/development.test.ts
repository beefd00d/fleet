import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { webSocketFileIn } from '../../src/server/settings';
import { askWebApp } from '../../src/worker/uptime/askWebApp';
import { findFreePort, startProcessGroup, type RunningProcess } from '../startFleet';

// With 96 busy programs on 32 processors, it was ready after 14 seconds and had the first page after 36 more. Without them, 2 and 6.
const startLimitMilliseconds = 60_000;
const testLimitMilliseconds = 180_000;

// `pnpm dev` loads packages in another way than the build does, so it can break by itself.
it(
  'pnpm dev shows the sample machines without any setting, and answers the worker',
  async () => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'fleet-dev-'));
    const port = await findFreePort();
    let development: RunningProcess | undefined;
    try {
      development = await startProcessGroup(
        ['tsx', 'scripts/dev.ts'],
        { FLEET_DATA_DIRECTORY: dataDirectory, FLEET_PORT: String(port) },
        { readyText: 'ready in', limitMilliseconds: startLimitMilliseconds },
      );
      const response = await fetch(`http://localhost:${port}/`);
      expect(response.status).toBe(200);
      // The row itself, because the name alone is also in the data for the browser when the server failed to render.
      expect(await response.text()).toMatch(/<tr[^>]*ant-table-row.*atlas/s);
      expect(await askWebApp(webSocketFileIn(dataDirectory), new AbortController().signal)).toBeNull();
    } finally {
      await development?.stop();
      // A program that was killed can still be writing.
      rmSync(dataDirectory, { recursive: true, force: true, maxRetries: 10 });
    }
  },
  testLimitMilliseconds,
);
