import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import {
  fleetKey,
  integrationState,
  job,
  jobStep,
  pollHour,
  schedule,
  scheduleRun,
  setting,
  taskRequest,
} from '../../src/server/database/schema';
import { saveHeartbeat } from '../../src/server/integrations/heartbeatAccess';
import { requestTask } from '../../src/server/schedules/schedules';
import { queuedLoginsDirectoryIn, type WorkerSettings } from '../../src/server/settings';
import { saveTimezone } from '../../src/server/timezone';
import { signedHeaders, startFleet, startProcess } from '../startFleet';
import { createTemporaryDirectory } from '../testDatabase';

const startWorker = (dataDirectory: string, environment: Record<string, string> = {}) =>
  startProcess(
    'dist/worker/main.js',
    {
      NODE_ENV: 'production',
      FLEET_DATA_DIRECTORY: dataDirectory,
      FLEET_SOCKET_DIRECTORY: dataDirectory,
      FLEET_SECRET_KEY: 'a1'.repeat(32),
      ...environment,
    },
    'The worker is ready',
  );

it('converts the schedules of an older Fleet before the first page, once', async () => {
  const environment = { FLEET_DATA_DIRECTORY: createTemporaryDirectory(), FLEET_TIMEZONE: 'Asia/Tokyo' };
  const file = join(environment.FLEET_DATA_DIRECTORY, 'fleet.sqlite');
  await (await startFleet(environment)).stop();
  const database = openDatabase(file);
  database.delete(setting).where(eq(setting.key, 'schedules_in_utc')).run();
  database.insert(schedule).values({ taskKey: 'specs_refresh', cronExpression: '0 3 * * 0' }).run();
  for (let count = 0; count < 2; count += 1) {
    const fleet = await startFleet(environment);
    expect(database.select().from(schedule).all()).toMatchObject([{ cronExpression: '0 18 * * 6' }]);
    await fleet.stop();
  }
  database.$client.close();
}, 40_000);

/**
 * A disk without room for a new file, after a clean stop. The link leads nowhere, so SQLite cannot make its `-shm` file and
 * refuses to open the database, as on a disk that is really full. A Fleet that was killed has left that file, and starts without this.
 */
function fillDisk(dataDirectory: string) {
  const sideFile = join(dataDirectory, 'fleet.sqlite-shm');
  expect(existsSync(sideFile)).toBe(false);
  symlinkSync(join(dataDirectory, 'no-such-folder', 'file'), sideFile);
  const freeSpaceFile = join(createTemporaryDirectory(), 'free-space');
  writeFileSync(freeSpaceFile, '0');
  return {
    environment: { NODE_OPTIONS: '--import=./tests/fakeFreeSpace.mjs', FAKE_FREE_SPACE_FILE: freeSpaceFile },
    makeRoom: () => {
      rmSync(sideFile);
      writeFileSync(freeSpaceFile, '5000000000');
    },
  };
}

describe('a start on a full disk after a clean stop', () => {
  const readPage = async (address: string, path: string) =>
    (await fetch(`${address}${path}`, { headers: signedHeaders })).status;

  it('shows the pages and lets the worker wait, and both go on when there is space', async () => {
    const FLEET_DATA_DIRECTORY = createTemporaryDirectory();
    await (await startFleet({ FLEET_DATA_DIRECTORY })).stop();
    await (await startWorker(FLEET_DATA_DIRECTORY)).stop();
    const disk = fillDisk(FLEET_DATA_DIRECTORY);
    const fleet = await startFleet({ FLEET_DATA_DIRECTORY, ...disk.environment });
    const worker = await startProcess(
      'dist/worker/main.js',
      { NODE_ENV: 'production', FLEET_DATA_DIRECTORY, FLEET_SECRET_KEY: 'a1'.repeat(32), ...disk.environment },
      'The worker waits for space',
    );
    try {
      for (const path of ['/healthz', '/', '/settings/schedules']) {
        expect(await readPage(fleet.address, path)).toBe(200);
      }
      expect(fleet.output()).toContain('shows a copy of its database');
      expect(worker.output()).not.toContain('The worker is ready');
      disk.makeRoom();
      await vi.waitFor(() => expect(worker.output()).toContain('The worker is ready'), 15_000);
      expect(await readPage(fleet.address, '/')).toBe(200);
      expect(fleet.output()).toContain('saves changes again');
    } finally {
      await worker.stop();
      await fleet.stop();
    }
  }, 60_000);

  it('leaves schedules from before for later, and converts them once when there is space', async () => {
    const environment = { FLEET_DATA_DIRECTORY: createTemporaryDirectory(), FLEET_TIMEZONE: 'Asia/Tokyo' };
    const file = join(environment.FLEET_DATA_DIRECTORY, 'fleet.sqlite');
    await (await startFleet(environment)).stop();
    const database = openDatabase(file);
    database.delete(setting).where(eq(setting.key, 'schedules_in_utc')).run();
    database.insert(schedule).values({ taskKey: 'specs_refresh', cronExpression: '0 3 * * 0' }).run();
    database.$client.close();
    const disk = fillDisk(environment.FLEET_DATA_DIRECTORY);
    const fleet = await startFleet({ ...environment, ...disk.environment });
    try {
      expect(await readPage(fleet.address, '/settings/schedules')).toBe(200);
      disk.makeRoom();
      // The first answer from the real database comes after the conversion.
      for (let count = 0; count < 2; count += 1) expect(await readPage(fleet.address, '/healthz')).toBe(200);
      const converted = openDatabase(file);
      expect(converted.select().from(schedule).all()).toMatchObject([{ cronExpression: '0 18 * * 6' }]);
      converted.$client.close();
    } finally {
      await fleet.stop();
    }
  }, 40_000);
});

describe('the worker', () => {
  it('saves how long its polls took when it stops', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      // A poll of a new Fleet is due only after its first interval.
      requestTask(database, { taskKey: 'pulse_read', machineId: null, actor: 'test' });
      const worker = await startWorker(fleet.dataDirectory);
      const listPolls = () => database.select().from(integrationState).all();
      await vi.waitFor(() => expect(listPolls()).toMatchObject([{ problem: expect.any(String) as string }]), {
        timeout: 20_000,
      });
      expect(database.select().from(pollHour).all()).toEqual([]);
      expect(await worker.stop()).toBe(0);
      expect(database.select().from(pollHour).all()).toMatchObject([{ taskKey: 'pulse_read', runs: 1 }]);
      database.$client.close();
    } finally {
      expect(await fleet.stop()).toBe(0);
    }
  }, 40_000);

  it('saves how long its polls took each minute', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      requestTask(database, { taskKey: 'pulse_read', machineId: null, actor: 'test' });
      const worker = await startWorker(fleet.dataDirectory, { NODE_OPTIONS: '--import=./tests/shortMinutes.mjs' });
      await vi.waitFor(
        () => expect(database.select().from(pollHour).all()).toMatchObject([{ taskKey: 'pulse_read', runs: 1 }]),
        { timeout: 20_000 },
      );
      expect(await worker.stop()).toBe(0);
      expect(database.select().from(pollHour).all()).toMatchObject([{ runs: 1 }]);
      database.$client.close();
    } finally {
      expect(await fleet.stop()).toBe(0);
    }
  }, 40_000);

  it('stops in good order when it cannot save how long its polls took', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      requestTask(database, { taskKey: 'pulse_read', machineId: null, actor: 'test' });
      database.$client.exec(
        "create trigger refuse before insert on poll_hour begin select raise(abort, 'database or disk is full'); end",
      );
      const worker = await startWorker(fleet.dataDirectory);
      await vi.waitFor(() => expect(database.select().from(integrationState).all()).toHaveLength(1), {
        timeout: 20_000,
      });
      expect(await worker.stop()).toBe(0);
      expect(worker.output()).toContain('The times of the polls could not be saved yet');
      expect(worker.output()).toContain('The worker stopped');
      expect(database.select().from(pollHour).all()).toEqual([]);
      database.$client.close();
    } finally {
      expect(await fleet.stop()).toBe(0);
    }
  }, 40_000);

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

  it('sends the heartbeat while the web app answers, and none after it has stopped', async () => {
    let signals = 0;
    const service = createServer((_request, response) => {
      signals += 1;
      response.end('OK');
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void service.close());
    const actor = 'owner@example.dev';
    const dataDirectory = createTemporaryDirectory();
    const fleet = await startFleet({ FLEET_DATA_DIRECTORY: dataDirectory });
    const database = openDatabase(join(dataDirectory, 'fleet.sqlite'));
    const settings = { FLEET_DATA_DIRECTORY: dataDirectory, FLEET_SECRET_KEY: 'a1'.repeat(32) } as WorkerSettings;
    const address = `http://127.0.0.1:${(service.address() as AddressInfo).port}/example`;
    expect(await saveHeartbeat(database, settings, address, actor)).toEqual({ ok: true });
    const worker = await startWorker(dataDirectory);
    const runNow = () =>
      database.insert(taskRequest).values({ taskKey: 'heartbeat_send', requestedAt: new Date(), actor }).run();
    const readProblem = () =>
      database.select().from(integrationState).where(eq(integrationState.integration, 'heartbeat')).get()?.problem;
    try {
      runNow();
      await vi.waitFor(() => expect(signals).toBeGreaterThan(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(readProblem()).toBeNull(), { timeout: 5_000 });
      expect(await fleet.stop()).toBe(0);
      const sent = signals;
      runNow();
      await vi.waitFor(() => expect(readProblem()).toBe('The web app did not respond, so no heartbeat was sent'), {
        timeout: 10_000,
      });
      expect(signals).toBe(sent);
    } finally {
      await worker.stop();
      await fleet.stop();
      database.$client.close();
    }
  }, 40_000);

  it('runs a schedule by UTC, and neither by its own timezone nor by the one that the owner chose', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(join(fleet.dataDirectory, 'fleet.sqlite'));
      const worker = await startWorker(fleet.dataDirectory, { TZ: 'Asia/Tokyo', FLEET_TIMEZONE: 'America/Chicago' });
      const chosen = 'Pacific/Kiritimati';
      saveTimezone(database, chosen, 'owner@example.dev');
      const taskKey = 'fleet_release_check';
      const anHourAgo = new Date(Date.now() - 3_600_000);
      const setToAMinuteAgoIn = (timeZone: string) => {
        const [hour, minute] = new Intl.DateTimeFormat('en-GB', { timeZone, timeStyle: 'short' })
          .format(Date.now() - 60_000)
          .split(':')
          .map(Number);
        const timing = { intervalSeconds: null, cronExpression: `${minute} ${hour} * * *` };
        database
          .update(schedule)
          .set({ ...timing, createdAt: anHourAgo, updatedAt: anHourAgo })
          .where(eq(schedule.taskKey, taskKey))
          .run();
      };
      const runs = () => database.select().from(scheduleRun).where(eq(scheduleRun.taskKey, taskKey)).all();
      for (const timeZone of [chosen, 'Asia/Tokyo', 'America/Chicago']) {
        setToAMinuteAgoIn(timeZone);
        await new Promise((resolve) => setTimeout(resolve, 2500));
        expect(runs()).toEqual([]);
      }
      setToAMinuteAgoIn('UTC');
      await vi.waitFor(() => expect(runs()).toMatchObject([{ result: 'succeeded' }]), { timeout: 10_000 });
      expect(await worker.stop()).toBe(0);
      database.$client.close();
    } finally {
      await fleet.stop();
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
