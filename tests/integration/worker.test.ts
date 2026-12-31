import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import { fleetKey, job, jobStep, schedule, scheduleRun } from '../../src/server/database/schema';
import { queuedLoginsDirectoryIn } from '../../src/server/settings';
import { startFleet, startProcess } from '../startFleet';

const startWorker = (dataDirectory: string, environment: Record<string, string> = {}) =>
  startProcess(
    'dist/worker/main.js',
    { NODE_ENV: 'production', FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: 'a1'.repeat(32), ...environment },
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

  it('starts no job and no task while a backup does not fit, and both when there is space', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      // A login that does not exist, so that this job ends without asking any machine.
      const { id: jobId } = database
        .insert(job)
        .values({ type: 'read_host_key', parameters: { accessId: crypto.randomUUID() } })
        .returning()
        .get();
      database.insert(jobStep).values({ jobId, key: 'read_host_key', order: 0 }).run();
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      database
        .insert(schedule)
        .values({ taskKey: 'fleet_backup', cronExpression: '0 3 * * *', createdAt: twoDaysAgo, updatedAt: twoDaysAgo })
        .run();
      const freeSpaceFile = join(fleet.dataDirectory, 'free-space');
      writeFileSync(freeSpaceFile, '10000000');
      const worker = await startWorker(fleet.dataDirectory, {
        NODE_OPTIONS: '--import=./tests/fakeFreeSpace.mjs',
        FAKE_FREE_SPACE_FILE: freeSpaceFile,
      });
      await vi.waitFor(() => expect(worker.output()).toContain('no work starts'), 10_000);
      const directory = queuedLoginsDirectoryIn(fleet.dataDirectory);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'left.1'), 'x');
      await vi.waitFor(() => expect(readdirSync(directory)).toEqual([]), 10_000);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(database.select().from(job).all()).toMatchObject([{ status: 'queued' }]);
      expect(database.select().from(scheduleRun).all()).toEqual([]);

      writeFileSync(freeSpaceFile, '1000000000');
      await vi.waitFor(() => expect(database.select().from(job).all()).toMatchObject([{ status: 'failed' }]), 10_000);
      expect(database.select().from(scheduleRun).where(eq(scheduleRun.result, 'succeeded')).all()).toHaveLength(1);
      expect(worker.output()).toContain('work starts again');
      expect(worker.output().split('no work starts')).toHaveLength(2);
      expect(await worker.stop()).toBe(0);
      database.$client.close();
    } finally {
      expect(await fleet.stop()).toBe(0);
    }
  }, 40_000);
});
