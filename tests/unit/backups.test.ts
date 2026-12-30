import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { listBackups, removeOldBackups, restoreBackup } from '../../src/server/backups/backups';
import { openDatabase } from '../../src/server/database/connection';
import { backUpDatabase } from '../../src/server/database/migrate';
import { machine } from '../../src/server/database/schema';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const millisecondsPerDay = 86_400_000;

it('brings back the database, without the changes that were only in the WAL file', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  const { addMachine } = prepareMachines(database);
  addMachine({ name: 'atlas' });
  const backup = basename(await backUpDatabase(database.$client, join(directory, 'backups'), 'manual'));
  addMachine({ name: 'copper' });
  // Closing would empty the WAL file, which is what a machine without power does not do.
  expect(statSync(join(directory, 'fleet.sqlite-wal')).size).toBeGreaterThan(0);

  restoreBackup(directory, backup);

  const restored = openDatabase(join(directory, 'fleet.sqlite'));
  expect(restored.select({ name: machine.name }).from(machine).all()).toEqual([{ name: 'atlas' }]);
  restored.$client.close();
  expect(statSync(join(directory, 'fleet.sqlite')).mode & 0o777).toBe(0o600);
});

it('refuses a damaged backup and any other file, and leaves the database alone', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  prepareMachines(database).addMachine({ name: 'atlas' });
  mkdirSync(join(directory, 'backups'));
  const damaged = 'manual-2026-12-29T10-00-00.000Z.sqlite';
  writeFileSync(join(directory, 'backups', damaged), 'not a database');
  expect(() => restoreBackup(directory, damaged)).toThrow();
  expect(() => restoreBackup(directory, '../fleet.sqlite')).toThrow(/not the name of a backup/);
  expect(database.select().from(machine).all()).toHaveLength(1);
});

it.each([
  ['an empty file', '', 'manual', /not a database of Fleet/],
  ['a file that is no database', 'not a database', 'manual', /not a database/],
  ['a copy of a damaged database', '', 'damaged', /damaged/],
])('refuses %s, and leaves nothing behind', async (_, content, reason, problem) => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  prepareMachines(database).addMachine({ name: 'atlas' });
  const name = `${reason}-2026-12-29T10-00-00.000Z.sqlite`;
  mkdirSync(join(directory, 'backups'));
  writeFileSync(join(directory, 'backups', name), content);
  const files = readdirSync(directory);
  expect(() => restoreBackup(directory, name)).toThrow(problem);
  expect(readdirSync(directory)).toEqual(files);
  expect(database.select().from(machine).all()).toHaveLength(1);
});

it('keeps backups for 14 days, and never touches other files', () => {
  const directory = createTemporaryDirectory();
  const now = Date.parse('2026-12-29T10:00:00.000Z');
  const nameAt = (days: number, reason = 'scheduled') =>
    `${reason}-${new Date(now - days * millisecondsPerDay).toISOString().replaceAll(':', '-')}.sqlite`;
  mkdirSync(join(directory, 'backups'));
  const kept = [nameAt(1), nameAt(14, 'before-update'), 'my-own-copy.sqlite'];
  const old = [nameAt(15), nameAt(400, 'before-migration')];
  [...kept, ...old].forEach((name) => writeFileSync(join(directory, 'backups', name), ''));

  expect(removeOldBackups(directory, now).sort()).toEqual(old.sort());
  expect(readdirSync(join(directory, 'backups')).sort()).toEqual(kept.sort());
  expect(listBackups(directory).map(({ reason }) => reason)).toEqual(['scheduled', 'before-update']);
});

it('gives a copy of a damaged database no name of a backup', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  const { addMachine } = prepareMachines(database);
  Array.from({ length: 200 }, (_, index) => addMachine({ name: `machine-${index}` }));
  database.$client.pragma('wal_checkpoint(TRUNCATE)');
  const damagedFile = join(directory, 'damaged.sqlite');
  copyFileSync(join(directory, 'fleet.sqlite'), damagedFile);
  // Only the end, so that the file can still be opened and copied.
  const damagedBytes = 40_960;
  const descriptor = openSync(damagedFile, 'r+');
  writeSync(descriptor, Buffer.alloc(damagedBytes, 0xff), 0, null, statSync(damagedFile).size - damagedBytes);
  closeSync(descriptor);
  const damaged = openDatabase(damagedFile);
  onTestFinished(() => {
    damaged.$client.close();
  });
  await expect(backUpDatabase(damaged.$client, join(directory, 'backups'), 'scheduled')).rejects.toThrow(
    /damaged|malformed/,
  );
  expect(readdirSync(join(directory, 'backups'))).toEqual([]);
});

it('does not list a backup that was cut off, and removes it after a day', () => {
  const directory = createTemporaryDirectory();
  const name = 'scheduled-2026-12-29T08-30-00.000Z.sqlite.unfinished';
  mkdirSync(join(directory, 'backups'));
  [name, `${name}-journal`].forEach((file) => writeFileSync(join(directory, 'backups', file), ''));
  expect(listBackups(directory)).toEqual([]);
  removeOldBackups(directory);
  expect(readdirSync(join(directory, 'backups'))).toHaveLength(2);
  removeOldBackups(directory, Date.now() + 2 * millisecondsPerDay);
  expect(readdirSync(join(directory, 'backups'))).toEqual([]);
});

it('leaves out a folder and a dead link with the name of a backup, and still removes the old copies', () => {
  const directory = createTemporaryDirectory();
  const backups = join(directory, 'backups');
  const oldName = (reason: string) => `${reason}-2020-01-01T00-00-00.000Z.sqlite`;
  mkdirSync(join(backups, oldName('folder')), { recursive: true });
  symlinkSync('/nowhere', join(backups, oldName('link')));
  writeFileSync(join(backups, oldName('scheduled')), '');
  expect(listBackups(directory).map(({ name }) => name)).toEqual([oldName('scheduled')]);
  expect(removeOldBackups(directory)).toEqual([oldName('scheduled')]);
  expect(readdirSync(backups).sort()).toEqual([oldName('folder'), oldName('link')]);
});

it('has no backups before the first one', () => {
  const directory = createTemporaryDirectory();
  expect(listBackups(directory)).toEqual([]);
  expect(existsSync(join(directory, 'backups'))).toBe(false);
});
