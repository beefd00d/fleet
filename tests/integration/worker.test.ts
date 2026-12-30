import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import { fleetKey, job } from '../../src/server/database/schema';
import { startFleet, startProcess } from '../startFleet';

const startWorker = (dataDirectory: string) =>
  startProcess(
    'dist/worker/main.js',
    { NODE_ENV: 'production', FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: 'a1'.repeat(32) },
    'The worker is ready',
  );

describe('the worker', () => {
  it('makes its keys, takes no job it does not know, and stops cleanly', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      database.insert(job).values({ type: 'unknown' }).run();
      const worker = await startWorker(fleet.dataDirectory);
      await vi.waitFor(() => expect(database.select().from(fleetKey).all()).toHaveLength(2), { timeout: 20_000 });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await worker.stop()).toBe(0);
      expect(worker.output()).toContain('The worker stopped');
      expect(database.select().from(job).all()).toMatchObject([{ status: 'queued' }]);
      database.$client.close();
    } finally {
      expect(await fleet.stop()).toBe(0);
    }
  }, 40_000);
});
