import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { job, machine } from '../../src/server/database/schema';
import { openDatabase } from '../../src/server/database/connection';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const runCommand = (dataDirectory: string, ...values: string[]) =>
  promisify(execFile)(process.execPath, ['dist/web/database.js', ...values], {
    env: { FLEET_DATA_DIRECTORY: dataDirectory },
  });

// bootstrap/roles/fleet_app/files/fleet reads the name from the last line, and checks it with this pattern.
const backupName = /^[a-z-]{1,40}-[0-9TZ.-]{10,40}\.sqlite$/;

it('backs up and restores for the updater on the machine', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  const { addMachine } = prepareMachines(database);
  addMachine({ name: 'atlas' });
  const { stdout } = await runCommand(directory, 'backup', 'before-update');
  const name = stdout.trim().split('\n').at(-1) ?? '';
  expect(name).toMatch(backupName);
  addMachine({ name: 'copper' });
  database.$client.close();

  await runCommand(directory, 'restore', name);

  const restored = openDatabase(join(directory, 'fleet.sqlite'));
  expect(restored.select({ name: machine.name }).from(machine).all()).toEqual([{ name: 'atlas' }]);
  restored.$client.close();
});

it('copies a database that cannot be read, which a restore then refuses', async () => {
  const directory = createTemporaryDirectory();
  writeFileSync(join(directory, 'fleet.sqlite'), 'not a database');
  await expect(runCommand(directory, 'backup', 'manual')).rejects.toMatchObject({ code: 1 });
  const { stdout } = await runCommand(directory, 'copy-damaged');
  const name = stdout.trim();
  expect(readFileSync(join(directory, 'backups', name), 'utf8')).toBe('not a database');
  await expect(runCommand(directory, 'restore', name)).rejects.toMatchObject({ code: 1 });
});

it('does not make up a database that is missing', async () => {
  const directory = createTemporaryDirectory();
  await expect(runCommand(directory, 'backup', 'manual')).rejects.toMatchObject({ code: 1 });
  await expect(runCommand(directory, 'check-idle')).rejects.toMatchObject({ code: 1 });
  expect(readdirSync(directory)).toEqual([]);
  const { stdout } = await runCommand(directory, 'copy-damaged');
  expect(readFileSync(join(directory, 'backups', stdout.trim()), 'utf8')).toBe('');
});

it('says whether a job is running', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  expect(await runCommand(directory, 'check-idle')).toMatchObject({ stdout: 'idle\n' });
  database.insert(job).values({ type: 'example', status: 'running' }).run();
  database.$client.close();
  expect(await runCommand(directory, 'check-idle')).toMatchObject({ stdout: 'busy\n' });
});

it.each([[], ['backup'], ['restore', '../fleet.sqlite'], ['other', 'value']])(
  'ends with an error for %s',
  async (...values) => {
    const directory = createTemporaryDirectory();
    (await createDatabase(directory)).$client.close();
    await expect(runCommand(directory, ...values)).rejects.toMatchObject({ code: 1 });
  },
);

it('ends with an error for a backup that is a link to another file', async () => {
  const directory = createTemporaryDirectory();
  (await createDatabase(directory)).$client.close();
  mkdirSync(join(directory, 'backups'), { recursive: true });
  writeFileSync(join(directory, 'other'), 'something else');
  const name = 'manual-2026-12-29T10-00-00.000Z.sqlite';
  symlinkSync(join(directory, 'other'), join(directory, 'backups', name));
  await expect(runCommand(directory, 'restore', name)).rejects.toMatchObject({ code: 1 });
});
