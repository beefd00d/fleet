import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import { job } from '../../src/server/database/schema';
import { startFleet, startProcess } from '../startFleet';

const startWorker = (dataDirectory: string) =>
  startProcess(
    'dist/worker/main.js',
    { NODE_ENV: 'production', FLEET_DATA_DIRECTORY: dataDirectory },
    'The worker is ready',
  );

describe('the worker', () => {
  it('takes no job it does not know, and stops cleanly', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      database.insert(job).values({ type: 'unknown' }).run();
      const worker = await startWorker(fleet.dataDirectory);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await worker.stop()).toBe(0);
      expect(worker.output()).toContain('The worker stopped');
      expect(database.select().from(job).all()).toMatchObject([{ status: 'queued' }]);
      database.$client.close();
    } finally {
      expect(await fleet.stop()).toBe(0);
    }
  });
});
