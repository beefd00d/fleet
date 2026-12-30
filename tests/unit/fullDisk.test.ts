import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { restoreBackup, listBackups, copyDamagedDatabase } from '../../src/server/backups/backups';
import { openDatabase, openDatabaseOrCopy, type Database } from '../../src/server/database/connection';
import { backUpDatabase, migrateDatabase } from '../../src/server/database/migrate';
import { machine } from '../../src/server/database/schema';
import { installTriggers } from '../../src/server/database/triggers';
import { isDiskFull, readDiskState } from '../../src/server/disk';
import { saveWhenPossible } from '../../src/server/saveWhenPossible';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { backupDirectoryIn, databaseFileIn } from '../../src/server/settings';
import {
  createDatabase,
  createTemporaryDirectory,
  exampleSeedDirectory,
  migrationsDirectory,
  prepareMachines,
} from '../testDatabase';

// A disk that is really full needs a machine for it: see "A full disk" in docs/testing.md.
const files = vi.hoisted(() => ({ refuseCopyTo: null as string | null, freeBytes: 0 }));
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
  return { ...real, copyFileSync, statfsSync: () => ({ bavail: files.freeBytes, bsize: 1 }) };
});
afterEach(() => {
  files.refuseCopyTo = null;
  vi.restoreAllMocks();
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
  expect(statSync(`${databaseFile}-wal`).size).toBeGreaterThan(0);
  refuseNextOpening();

  const { database: copy, isCopy } = openDatabaseOrCopy(databaseFile);
  expect(isCopy).toBe(true);
  const options = { migrationsDirectory, backupDirectory: backupDirectoryIn(directory) };
  expect(await migrateDatabase(copy, options)).toEqual({ applied: 0, backupFile: null });
  expect(seedDatabase(copy, exampleSeedDirectory)).toBe(false);
  expect(copy.select({ name: machine.name }).from(machine).all()).toEqual([{ name: 'atlas' }]);
  expect(() => {
    copy.insert(machine).values({ kind: 'vps' }).run();
  }).toThrow(/readonly/);
  copy.$client.close();
});

it('does not hide other reasons why the database cannot be opened', () => {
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
  expect(() => {
    restoreBackup(directory, listBackups(directory)[0]?.name ?? '');
  }).toThrow('no room for the backup');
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
