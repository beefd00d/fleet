import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import { countPendingMigrations, migrateDatabase } from '../../src/server/database/migrate';
import { machine, machineTag, tag } from '../../src/server/database/schema';
import { createDatabase, createTemporaryDirectory, migrationsDirectory, prepareMachines } from '../testDatabase';

interface Journal {
  entries: { idx: number; when: number; tag: string; version: string; breakpoints: boolean }[];
}

const readJournal = (directory: string) =>
  JSON.parse(readFileSync(join(directory, 'meta/_journal.json'), 'utf8')) as Journal;

/** A copy of the migrations with one more, as a later release would have. */
function addMigration(directory: string, statements: string, when?: number) {
  const copy = join(directory, 'migrations');
  cpSync(migrationsDirectory, copy, { recursive: true });
  const journal = readJournal(copy);
  const last = journal.entries.at(-1);
  if (!last) throw new Error('There are no migrations');
  const next = { ...last, idx: last.idx + 1, when: when ?? last.when + 1, tag: '9999_test' };
  writeFileSync(join(copy, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: [...journal.entries, next] }));
  writeFileSync(join(copy, `${next.tag}.sql`), statements);
  return copy;
}

const rebuildMachine = `
CREATE TABLE __new_machine AS SELECT * FROM machine;
--> statement-breakpoint
DROP TABLE machine;
--> statement-breakpoint
ALTER TABLE __new_machine RENAME TO machine;
--> statement-breakpoint
CREATE UNIQUE INDEX machine_id_unique ON machine (id);`;

describe('migrateDatabase', () => {
  it('makes no backup of a database that was just created', async () => {
    const directory = createTemporaryDirectory();
    await createDatabase(directory);
    expect(existsSync(join(directory, 'backups'))).toBe(false);
  });

  it('changes nothing the second time', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    const backupDirectory = join(directory, 'backups');
    expect(await migrateDatabase(database, { migrationsDirectory, backupDirectory })).toEqual({
      applied: 0,
      backupFile: null,
    });
    expect(existsSync(backupDirectory)).toBe(false);
  });

  it('copies the database first, including what is only in the WAL file', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    prepareMachines(database).addMachine({ name: 'atlas' });
    const { applied, backupFile } = await migrateDatabase(database, {
      migrationsDirectory: addMigration(directory, 'DELETE FROM machine'),
      backupDirectory: join(directory, 'backups'),
    });
    expect(applied).toBe(1);
    expect(database.select().from(machine).all()).toEqual([]);

    if (!backupFile) throw new Error('There is no backup');
    expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    const copy = new DatabaseDriver(backupFile, { readonly: true });
    expect(copy.prepare('select name from machine').all()).toEqual([{ name: 'atlas' }]);
    copy.close();
  });

  it('keeps the rows that refer to a table when the table is made again', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    const { id } = prepareMachines(database).addMachine({ name: 'atlas' });
    const label = database.insert(tag).values({ name: 'photos' }).returning().get();
    database.insert(machineTag).values({ machineId: id, tagId: label.id }).run();

    await migrateDatabase(database, {
      migrationsDirectory: addMigration(directory, rebuildMachine),
      backupDirectory: join(directory, 'backups'),
    });
    expect(database.select().from(machineTag).all()).toHaveLength(1);
    expect(database.$client.pragma('foreign_keys', { simple: true })).toBe(1);
    // SQLite dropped the triggers together with the old table.
    expect(() => database.$client.exec(`update machine set parent_id = id`)).toThrow();
  });

  it('refuses a migration that leaves rows pointing nowhere, also at the next start', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    prepareMachines(database).addMachine({ name: 'atlas' });
    const options = {
      migrationsDirectory: addMigration(directory, 'DELETE FROM role'),
      backupDirectory: join(directory, 'backups'),
    };
    await expect(migrateDatabase(database, options)).rejects.toThrow(/refer to missing rows.*before-migration/);
    await expect(migrateDatabase(database, options)).rejects.toThrow(/refer to missing rows/);
  });

  it('leaves the database as it was when a migration fails', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    prepareMachines(database).addMachine({ name: 'atlas' });
    const failing = addMigration(directory, 'DELETE FROM machine;\n--> statement-breakpoint\nSELECT nonsense');
    const backupDirectory = join(directory, 'backups');
    await expect(migrateDatabase(database, { migrationsDirectory: failing, backupDirectory })).rejects.toThrow();
    expect(database.select().from(machine).all()).toHaveLength(1);
    // The earlier version of Fleet still starts with it.
    await expect(migrateDatabase(database, { migrationsDirectory, backupDirectory })).resolves.toMatchObject({
      applied: 0,
    });
  });

  it('leaves no copy behind when a migration fails, however often it is tried', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    const backupDirectory = join(directory, 'backups');
    const broken = addMigration(directory, 'create table (;');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(migrateDatabase(database, { migrationsDirectory: broken, backupDirectory })).rejects.toThrow();
    }
    expect(readdirSync(backupDirectory)).toEqual([]);
  });

  it('refuses a migration that Drizzle would skip because of its date', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    await expect(
      migrateDatabase(database, {
        migrationsDirectory: addMigration(directory, 'DELETE FROM machine', 1),
        backupDirectory: join(directory, 'backups'),
      }),
    ).rejects.toThrow(/were skipped/);
  });

  it('refuses a database from a newer version', async () => {
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    const backupDirectory = join(directory, 'backups');
    await migrateDatabase(database, {
      migrationsDirectory: addMigration(directory, 'DELETE FROM machine'),
      backupDirectory,
    });
    await expect(migrateDatabase(database, { migrationsDirectory, backupDirectory })).rejects.toThrow(/newer/);
  });
});

describe('the migrations in the repository', () => {
  it('make the tables that the schema describes', () => {
    const directory = createTemporaryDirectory();
    const copy = join(directory, 'migrations');
    cpSync(migrationsDirectory, copy, { recursive: true });
    const files = readdirSync(copy).length;
    execFileSync('node_modules/.bin/drizzle-kit', [
      'generate',
      '--dialect=sqlite',
      '--casing=snake_case',
      '--schema=./src/server/database/schema/index.ts',
      `--out=${relative('.', copy)}`,
    ]);
    // A new file means that someone changed the schema without running "pnpm db:generate".
    expect(readdirSync(copy)).toHaveLength(files);
  });

  it('are in the order of their dates, without a gap', () => {
    const { entries } = readJournal(migrationsDirectory);
    expect(entries.map(({ idx }) => idx)).toEqual(entries.map((_, index) => index));
    const dates = entries.map(({ when }) => when);
    expect(dates).toEqual([...new Set(dates)].sort((first, second) => first - second));
  });
});

describe('countPendingMigrations', () => {
  it('counts all for an empty database and none for a current one', async () => {
    const directory = createTemporaryDirectory();
    const empty = openDatabase(join(directory, 'empty.sqlite'));
    expect(countPendingMigrations(empty.$client, migrationsDirectory)).toBe(
      readJournal(migrationsDirectory).entries.length,
    );
    empty.$client.close();
    const current = await createDatabase();
    expect(countPendingMigrations(current.$client, migrationsDirectory)).toBe(0);
  });
});
