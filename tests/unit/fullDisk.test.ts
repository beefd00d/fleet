import { inArray } from 'drizzle-orm';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { restoreBackup, listBackups, copyDamagedDatabase } from '../../src/server/backups/backups';
import { openDatabase, openDatabaseOrCopy, type Database } from '../../src/server/database/connection';
import { backUpDatabase, migrateDatabase } from '../../src/server/database/migrate';
import { machine, schedule, scheduleRun } from '../../src/server/database/schema';
import { installTriggers } from '../../src/server/database/triggers';
import { getDatabase, isReadingFromCopy } from '../../src/server/database';
import { hasRoomForWork, isDiskFull, readDiskState } from '../../src/server/disk';
import { writeSavedSetting } from '../../src/server/savedSettings';
import { saveWhenPossible } from '../../src/server/saveWhenPossible';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { backupDirectoryIn, databaseFileIn, parseWorkerSettings } from '../../src/server/settings';
import { saveSchedule } from '../../src/server/schedules/changeSchedules';
import { keepSchedulesInUtc, keepSchedulesInUtcWhenPossible } from '../../src/server/schedules/convertSchedules';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { followSavedTimezone } from '../../src/server/timezone';
import { runDueTasks } from '../../src/worker/scheduledTasks';
import { saveUntilItWorks } from '../../src/worker/saveUntilItWorks';
import {
  createDatabase,
  createTemporaryDirectory,
  exampleSeedDirectory,
  migrationsDirectory,
  prepareMachines,
} from '../testDatabase';

// A disk that is really full needs a machine for it: see "A full disk" in docs/testing.md.
const files = vi.hoisted(() => ({ refuseCopyTo: null as string | null, freeBytes: 0, freeFiles: 1 }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const copyFileSync: typeof real.copyFileSync = (from, to, mode) => {
    if (files.refuseCopyTo && String(to).includes(files.refuseCopyTo)) {
      // As much as fits is written before Linux refuses the rest.
      real.writeFileSync(to, 'half');
      throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' });
    }
    real.copyFileSync(from, to, mode);
  };
  return {
    ...real,
    copyFileSync,
    statfsSync: () => ({ bavail: files.freeBytes, bsize: 1, files: 1, ffree: files.freeFiles }),
  };
});
afterEach(() => {
  files.refuseCopyTo = null;
  files.freeFiles = 1;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** SQLite's own limit gives the error of a full disk. */
function fillDatabase(database: Database) {
  const pages = database.$client.pragma('page_count', { simple: true }) as number;
  database.$client.pragma(`max_page_count = ${pages}`);
}

/** What the next opening does without room for the index of the WAL. */
const refuseNextOpening = () =>
  vi.spyOn(DatabaseDriver.prototype, 'pragma').mockImplementationOnce(() => {
    throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_SHMSIZE' });
  });

it('recognizes a full disk, also below an error of Drizzle, and nothing else', async () => {
  const database = await createDatabase();
  const { addMachine } = prepareMachines(database);
  fillDatabase(database);
  let error: unknown;
  try {
    for (let count = 0; count < 1000; count += 1) addMachine({ purpose: 'x'.repeat(500) });
  } catch (caught) {
    error = caught;
  }
  expect(isDiskFull(error)).toBe(true);
  expect(isDiskFull(Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_READ' }))).toBe(false);
  expect(isDiskFull('full')).toBe(false);
});

it.each([
  [0, 'full'],
  [9_999_999, 'full'],
  [10_000_000, 'nearly_full'],
  [2_999_999_999, 'nearly_full'],
  [3_000_000_000, 'enough'],
])('calls a disk with %i free bytes %s', (freeBytes, state) => {
  files.freeBytes = freeBytes;
  expect(readDiskState('/data')).toBe(state);
});

it('starts without writing when nothing has changed, from a copy that has the latest changes', async () => {
  const directory = createTemporaryDirectory();
  const databaseFile = databaseFileIn(directory);
  const database = await createDatabase(directory);
  // Still in the WAL file, because this connection stays open.
  prepareMachines(database).addMachine({ name: 'atlas' });
  seedDatabase(database, exampleSeedDirectory);
  keepSchedulesInUtc(database);
  expect(statSync(`${databaseFile}-wal`).size).toBeGreaterThan(0);
  refuseNextOpening();

  const { database: copy, isCopy } = openDatabaseOrCopy(databaseFile);
  expect(isCopy).toBe(true);
  const options = { migrationsDirectory, backupDirectory: backupDirectoryIn(directory) };
  expect(await migrateDatabase(copy, options)).toEqual({ applied: 0, backupFile: null, losses: [] });
  expect(() => keepSchedulesInUtc(copy)).not.toThrow();
  expect(seedDatabase(copy, exampleSeedDirectory)).toBe(false);
  expect(copy.select({ name: machine.name }).from(machine).all()).toEqual([{ name: 'atlas' }]);
  expect(() => {
    copy.insert(machine).values({ kind: 'vps' }).run();
  }).toThrow(/readonly/);
  copy.$client.close();
});

it('starts with schedules that cannot be converted yet, and converts them when there is room', async () => {
  const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const database = await createDatabase();
  writeSavedSetting(database, 'timezone', { timezone: 'Asia/Tokyo' });
  followSavedTimezone(database);
  database.insert(schedule).values({ taskKey: 'specs_refresh', cronExpression: '0 3 * * 0' }).run();
  const readExpressions = () => database.select({ expression: schedule.cronExpression }).from(schedule).all();
  const refuse = vi.spyOn(database, 'transaction').mockImplementation(() => {
    throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  });
  keepSchedulesInUtcWhenPossible(database);
  expect(readExpressions()).toEqual([{ expression: '0 3 * * 0' }]);
  expect(log.mock.calls.join()).toContain('not in UTC yet');
  // The worker waits with all tasks until this works: see `cleanUp`.
  expect(() => keepSchedulesInUtc(database)).toThrow('full');
  const timing = { intervalSeconds: null, cronExpression: '0 10 * * *', windowStart: null, windowEnd: null };
  const save = () =>
    saveSchedule(database, { taskKey: 'fleet_backup', machineId: null, enabled: true, timing }, 'owner@example.dev');
  expect(save).toThrow('full');
  refuse.mockRestore();
  // What the owner saves before the worker is there is in UTC, and stays as it is.
  expect(save()).toEqual({ ok: true });
  keepSchedulesInUtc(database);
  expect(readExpressions()).toEqual([{ expression: '0 18 * * 6' }, { expression: '0 10 * * *' }]);
});

it('opens a copy when no new file can be made, and the real database again when there is room', async () => {
  const directory = createTemporaryDirectory();
  (await createDatabase(directory)).$client.close();
  vi.stubEnv('FLEET_DATA_DIRECTORY', directory);
  const refuse = () =>
    vi.spyOn(DatabaseDriver.prototype, 'pragma').mockImplementationOnce(() => {
      throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
    });
  files.freeBytes = 5_000_000_000;
  refuse();
  expect(() => getDatabase()).toThrow('unable to open');
  files.freeFiles = 0;
  refuse();
  const copy = getDatabase();
  expect(isReadingFromCopy()).toBe(true);
  refuse();
  expect(getDatabase()).toBe(copy);
  const database = getDatabase();
  expect(database).not.toBe(copy);
  expect(isReadingFromCopy()).toBe(false);
  prepareMachines(database).addMachine({ name: 'atlas' });
  expect(getDatabase()).toBe(database);
});

it('starts work only when a backup fits', () => {
  const databaseFile = databaseFileIn(createTemporaryDirectory());
  writeFileSync(databaseFile, 'x'.repeat(1000));
  writeFileSync(`${databaseFile}-wal`, 'x'.repeat(500));
  files.freeBytes = 10_001_499;
  expect(hasRoomForWork(databaseFile)).toBe(false);
  files.freeBytes += 1;
  expect(hasRoomForWork(databaseFile)).toBe(true);
});

it('does not hide other reasons why the database cannot be decrypted', () => {
  const directory = createTemporaryDirectory();
  writeFileSync(databaseFileIn(directory), 'not a database');
  expect(() => openDatabaseOrCopy(databaseFileIn(directory))).toThrow('not a database');
});

it('installs a trigger again that is missing or different', async () => {
  const { $client: connection } = await createDatabase();
  const list = () =>
    connection.prepare(`select name, sql from sqlite_master where type = 'trigger' order by name`).all();
  const before = list();
  connection.exec('drop trigger fleet_rule_event_on_delete');
  installTriggers(connection);
  expect(list()).toEqual(before);
  connection.exec('drop trigger fleet_rule_event_on_delete');
  connection.exec('create trigger fleet_rule_event_on_delete before delete on event begin select 1; end');
  installTriggers(connection);
  expect(list()).toEqual(before);
});

it('restores into the space of the database when there is no room for a second file', async () => {
  const directory = createTemporaryDirectory();
  const databaseFile = databaseFileIn(directory);
  const database = await createDatabase(directory);
  const { addMachine } = prepareMachines(database);
  addMachine({ name: 'atlas' });
  await backUpDatabase(database.$client, backupDirectoryIn(directory), 'before-update');
  for (let count = 0; count < 200; count += 1) addMachine({ purpose: 'x'.repeat(500) });
  database.$client.close();
  const [backup] = listBackups(directory);
  files.refuseCopyTo = '.restored';

  restoreBackup(directory, backup?.name ?? '');

  const restored = openDatabase(databaseFile);
  expect(restored.select({ name: machine.name }).from(machine).all()).toEqual([{ name: 'atlas' }]);
  expect(restored.$client.pragma('integrity_check', { simple: true })).toBe('ok');
  restored.$client.close();
  expect(listBackups(directory)).toHaveLength(1);
  expect(readdirSync(directory).sort()).toEqual(['backups', 'fleet.sqlite']);
});

it('leaves the database alone when the backup does not fit into it', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  await backUpDatabase(database.$client, backupDirectoryIn(directory), 'manual');
  database.$client.close();
  writeFileSync(databaseFileIn(directory), 'small');
  files.refuseCopyTo = '.restored';
  let error: unknown;
  try {
    restoreBackup(directory, listBackups(directory)[0]?.name ?? '');
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ message: expect.stringContaining('not enough space for the backup') as string });
  expect(isDiskFull(error)).toBe(true);
  expect(statSync(databaseFileIn(directory)).size).toBe('small'.length);
});

it('leaves no half copy of a damaged database', () => {
  const directory = createTemporaryDirectory();
  writeFileSync(databaseFileIn(directory), 'not a database');
  files.refuseCopyTo = join('backups', 'damaged-');
  expect(() => copyDamagedDatabase(directory)).toThrow('ENOSPC');
  expect(listBackups(directory)).toEqual([]);
});

it('lets the worker wait until there is space, and end when it is asked to', async () => {
  const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
  const save = vi.fn<() => string>().mockReturnValue('saved');
  save.mockImplementationOnce(() => {
    throw full;
  });
  const waiting = saveWhenPossible(save, new AbortController().signal, 1);
  expect(save).toHaveBeenCalledTimes(1);
  expect(await waiting).toBe('saved');

  const stopping = new AbortController();
  const ended = saveWhenPossible(() => {
    throw full;
  }, stopping.signal);
  stopping.abort();
  await expect(ended).resolves.toBeUndefined();
  await expect(
    saveWhenPossible(() => {
      throw new Error('other');
    }, stopping.signal),
  ).rejects.toThrow('other');
});

it('lets the worker repeat what takes time, such as making keys', async () => {
  const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const make = vi.fn<() => Promise<string>>().mockRejectedValueOnce(full).mockResolvedValue('made');
  expect(await saveWhenPossible(make, new AbortController().signal, 1)).toBe('made');
});

it('writes one line about what cannot be saved, however often it is tried', async () => {
  const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stopping = new AbortController();
  const save = vi.fn<() => string>(() => {
    throw new Error('database or disk is full');
  });
  const saving = saveUntilItWorks(save, { signal: stopping.signal, problem: 'It could not be saved' });
  await vi.waitFor(() => expect(save.mock.calls.length).toBeGreaterThan(1), 5000);
  stopping.abort();
  expect(await saving).toBeUndefined();
  expect(log.mock.calls.filter(([line]) => String(line).includes('It could not be saved'))).toHaveLength(1);
});

it('tries once to save the end of a job when the worker is already stopping', async () => {
  const options = { signal: AbortSignal.abort(), problem: 'It could not be saved' };
  expect(await saveUntilItWorks(() => 'saved', options)).toBe('saved');
});

it('starts no other task after one that used the space, or when the worker stops', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: directory, NODE_ENV: 'test' });
  const createdAt = new Date(Date.now() - 1000 * 60 * 60 * 48);
  addMissingSchedules(database);
  database.update(schedule).set({ createdAt, updatedAt: createdAt }).run();
  // They run beside the backup.
  database
    .update(schedule)
    .set({ enabled: false })
    .where(inArray(schedule.taskKey, ['domains_read', 'daily_summary', 'notifications_send']))
    .run();
  const countRuns = () => database.select().from(scheduleRun).all().length;
  files.freeBytes = 5_000_000_000;
  await runDueTasks(database, settings, { signal: AbortSignal.abort(), besideLoop: new Map() });
  expect(countRuns()).toBe(0);
  const backUp = vi.spyOn(DatabaseDriver.prototype, 'backup').mockImplementation(() => {
    files.freeBytes = 0;
    return Promise.reject(new Error('The test makes no backup'));
  });
  await runDueTasks(database, settings, { signal: new AbortController().signal, besideLoop: new Map() });
  expect(backUp).toHaveBeenCalledOnce();
  expect(countRuns()).toBe(1);
});
