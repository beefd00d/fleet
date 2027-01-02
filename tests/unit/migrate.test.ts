import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import DatabaseDriver from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { describe, expect, it, onTestFinished } from 'vitest';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { countPendingMigrations, migrateDatabase } from '../../src/server/database/migrate';
import {
  checkResult,
  diskHealth,
  event,
  firewallState,
  integrationLink,
  machine,
  machineAddress,
  machineTag,
  role,
  schedule,
  setting,
  sftpEndpoint,
  snapshot,
  tag,
  updateState,
} from '../../src/server/database/schema';
import { removeTriggers } from '../../src/server/database/triggers';
import { settleInterrupted, takeMessage } from '../../src/server/notifications/outbox';
import { firstRoles } from '../../src/server/seed/roles';
import { updateMachine } from '../../src/server/machines/changeMachine';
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

/** The inserts of Drizzle name every column of today, also in the database of an earlier version. */
function addLaterColumn({ $client }: Database) {
  $client.exec('alter table machine add detected_location_source text');
  return () => $client.exec('alter table machine drop column detected_location_source');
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
      losses: [],
    });
    expect(existsSync(backupDirectory)).toBe(false);
  });

  it('brings a database of the published 0.1.4 up to date with what it holds', async () => {
    const directory = createTemporaryDirectory();
    // 0.1.4 had only the first migration, which never changes.
    const old = join(directory, 'migrations');
    cpSync(migrationsDirectory, old, { recursive: true });
    const journal = readJournal(old);
    writeFileSync(
      join(old, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }),
    );
    const database = openDatabase(join(directory, 'fleet.sqlite'));
    onTestFinished(() => {
      database.$client.close();
    });
    const backupDirectory = join(directory, 'backups');
    await migrateDatabase(database, { migrationsDirectory: old, backupDirectory });
    const now = Date.now();
    const insert = (table: string, values: Record<string, unknown>) => {
      const row = { id: table, created_at: now, updated_at: now, ...values };
      const names = Object.keys(row);
      database.$client
        .prepare(`insert into ${table} (${names.join(', ')}) values (${names.map((name) => `@${name}`).join(', ')})`)
        .run(row);
    };
    insert('machine', { name: 'atlas', kind: 'vps' });
    insert('schedule', { task_key: 'fleet_backup', cron_expression: '15 4 * * *', enabled: 0 });
    const checked = { machine_id: 'machine', checked_at: now };
    insert('check_result', {
      ...checked,
      check_key: 'firewall_on',
      status: 'ok',
      severity: 'critical',
      first_seen_at: now,
    });
    insert('firewall_state', { ...checked, type: 'ufw', active: 1, rules: '[]' });
    insert('update_state', { ...checked, packages: '[]', restart_reasons: '[]' });

    const { applied } = await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(applied).toBe(journal.entries.length - 1);
    expect(database.select().from(schedule).all()).toMatchObject([
      { cronExpression: '15 4 * * *', enabled: false, appliedAt: null, applyProblem: null },
    ]);
    expect(database.select().from(checkResult).all()).toMatchObject([
      { checkKey: 'firewall_on', status: 'ok', differences: null, unknownSince: null, lastKnownStatus: null },
    ]);
    expect(database.select().from(firewallState).all()).toMatchObject([{ active: true, ipv6: null }]);
    expect(database.select().from(updateState).all()).toMatchObject([{ heldPackages: null, paidPlanCount: null }]);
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

/** The migrations up to and including the given one. */
function copyMigrationsUntil(lastOne: string, directory: string) {
  const copy = join(directory, 'earlier');
  cpSync(migrationsDirectory, copy, { recursive: true });
  const journal = readJournal(copy);
  const count = journal.entries.findIndex(({ tag: name }) => name === lastOne) + 1;
  writeFileSync(
    join(copy, 'meta/_journal.json'),
    JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }),
  );
  return copy;
}

describe('the migration that makes Proxmox and TrueNAS roles and no kinds', () => {
  it('keeps every role and identifier, and lets the machines be changed afterwards', async () => {
    const directory = createTemporaryDirectory();
    const database = openDatabase(join(directory, 'fleet.sqlite'));
    onTestFinished(() => {
      database.$client.close();
    });
    const backupDirectory = join(directory, 'backups');
    await migrateDatabase(database, {
      migrationsDirectory: copyMigrationsUntil('0001_describe_addresses', directory),
      backupDirectory,
    });
    // The triggers are those of today, and the old kind may have no children by them.
    removeTriggers(database.$client);
    const removeLaterColumn = addLaterColumn(database);
    const { addMachine, addNode } = prepareMachines(database);
    const label = { sequence: 1, lifecycle: 'draft' } as const;
    addNode({ name: 'atlas', identifier: 'pve01.nyc', ...label });
    addMachine({ name: 'copper', identifier: 'app01.nyc', ...label });
    addMachine({ name: 'harbor', identifier: 'app02.nyc', ...label, sequence: 2 });
    addMachine({ primaryRoleId: null, locationId: null, productName: 'Node' });
    addMachine({ primaryRoleId: null, locationId: null, productName: 'Storage' });
    addMachine({ name: 'storm', identifier: 'app03.nyc', ...label, sequence: 3 });
    // As in a database that was filled when there was no such role yet.
    database.delete(role).where(eq(role.code, 'nas')).run();
    database.insert(setting).values({ key: 'first_data_added_at', value: '2026-12-29T12:00:00Z' }).run();
    database.$client.exec(`
      update machine set kind = 'proxmox_node' where name is not 'harbor';
      update machine set kind = 'truenas' where name = 'storm' or product_name = 'Storage'`);
    const { id: copperId } = database.select().from(machine).where(eq(machine.name, 'copper')).get() ?? { id: '' };
    const { id: marbleId } = addMachine({ name: 'marble' });
    database.$client.prepare(`update machine set kind = 'vm', parent_id = ? where id = ?`).run(copperId, marbleId);

    removeLaterColumn();
    await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    const rows = database
      .select({ name: machine.name, kind: machine.kind, identifier: machine.identifier, code: role.code })
      .from(machine)
      .leftJoin(role, eq(machine.primaryRoleId, role.id))
      .orderBy(machine.name, machine.productName)
      .all();
    expect(rows).toEqual([
      { name: null, kind: 'dedicated', identifier: null, code: 'pve' },
      { name: null, kind: 'dedicated', identifier: null, code: 'nas' },
      { name: 'atlas', kind: 'dedicated', identifier: 'pve01.nyc', code: 'pve' },
      { name: 'copper', kind: 'dedicated', identifier: 'app01.nyc', code: 'app' },
      { name: 'harbor', kind: 'vps', identifier: 'app02.nyc', code: 'app' },
      { name: 'marble', kind: 'other', identifier: null, code: 'app' },
      { name: 'storm', kind: 'dedicated', identifier: 'app03.nyc', code: 'app' },
    ]);
    const messages = database
      .select({ name: machine.name, message: event.message })
      .from(event)
      .innerJoin(machine, eq(event.machineId, machine.id))
      .orderBy(machine.name)
      .all();
    expect(messages).toEqual([
      { name: 'copper', message: expect.stringContaining('change its main role to Proxmox node') as string },
      { name: 'marble', message: expect.stringContaining('was the virtual machine marble on copper') as string },
      { name: 'storm', message: expect.stringContaining('change its main role to TrueNAS') as string },
    ]);
    const wanted = firstRoles.find(({ code }) => code === 'nas');
    expect(database.select().from(role).where(eq(role.code, 'nas')).get()).toMatchObject({ ...wanted });
    expect(() => database.$client.exec(`update machine set kind = 'proxmox_node' where name = 'atlas'`)).toThrow(
      /machine_kind_allowed/,
    );
    // They had another role, and a machine inside or outside.
    for (const name of ['copper', 'marble']) {
      const { id, updatedAt } = database.select().from(machine).where(eq(machine.name, name)).get() ?? {};
      if (!id || !updatedAt) throw new Error('No machine');
      const input = { machineId: id, seenUpdatedAt: updatedAt.getTime(), changes: { purpose: 'Tests' } };
      expect(updateMachine(database, input, 'owner@example.dev')).toEqual({ ok: true });
    }
  });
});

describe('the migration for machines at home and network devices', () => {
  it('makes what Fleet never sets up active, and lets only a network device be without a role', async () => {
    const directory = createTemporaryDirectory();
    const database = openDatabase(join(directory, 'fleet.sqlite'));
    onTestFinished(() => {
      database.$client.close();
    });
    const backupDirectory = join(directory, 'backups');
    const earlier = copyMigrationsUntil('0002_kind_is_hardware', directory);
    await migrateDatabase(database, { migrationsDirectory: earlier, backupDirectory });
    const removeLaterColumn = addLaterColumn(database);
    const { addMachine, trueNas } = prepareMachines(database);
    addMachine({ name: 'atlas', lifecycle: 'draft' });
    addMachine({ name: 'copper', lifecycle: 'draft', kind: 'network_device' });
    addMachine({ name: 'harbor', lifecycle: 'draft', kind: 'sftp' });
    addMachine({ name: 'marble', lifecycle: 'draft', primaryRoleId: trueNas.id });
    addMachine({ name: 'pepper', lifecycle: 'failed', primaryRoleId: trueNas.id });
    addMachine({ name: 'storm', lifecycle: 'awaiting_ip', kind: 'sftp' });
    const withoutRole = { lifecycle: 'active', primaryRoleId: null } as const;
    expect(() => addMachine({ ...withoutRole, name: 'anchor', kind: 'network_device' })).toThrow(/assigned_complete/);

    removeLaterColumn();
    await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    const rows = database.select({ name: machine.name, lifecycle: machine.lifecycle }).from(machine);
    expect(rows.orderBy(machine.name).all()).toEqual([
      { name: 'atlas', lifecycle: 'draft' },
      { name: 'copper', lifecycle: 'active' },
      { name: 'harbor', lifecycle: 'active' },
      { name: 'marble', lifecycle: 'active' },
      { name: 'pepper', lifecycle: 'active' },
      { name: 'storm', lifecycle: 'awaiting_ip' },
    ]);
    addMachine({ ...withoutRole, name: 'anchor', kind: 'network_device' });
    expect(() => addMachine({ ...withoutRole, name: 'beacon', kind: 'dedicated' })).toThrow(/assigned_complete/);
  });
});

describe('the migration that makes guests of the machines inside a Proxmox node', () => {
  it('removes those that Fleet had made, and keeps each one that somebody changed', async () => {
    const directory = createTemporaryDirectory();
    const database = openDatabase(join(directory, 'fleet.sqlite'));
    onTestFinished(() => {
      database.$client.close();
    });
    const backupDirectory = join(directory, 'backups');
    const earlier = copyMigrationsUntil('0003_home_and_devices', directory);
    await migrateDatabase(database, { migrationsDirectory: earlier, backupDirectory });
    const removeLaterColumn = addLaterColumn(database);
    const { addMachine, addNode } = prepareMachines(database);
    const { id: nodeId } = addNode({ name: 'atlas', lifecycle: 'active' });
    const seenAt = new Date();
    const addGuest = (label: string, kind: string, values: Partial<typeof machine.$inferInsert> = {}) => {
      const { id } = addMachine({ primaryRoleId: null, locationId: null, providerLabel: label, ...values });
      database.$client.prepare('update machine set kind = ?, parent_id = ? where id = ?').run(kind, nodeId, id);
      database
        .insert(integrationLink)
        .values({ machineId: id, integration: 'proxmox', externalId: `${nodeId}/${label}`, matchMethod: 'auto' })
        .run();
      const address = { address: '10.10.10.10', family: 'ipv4', scope: 'private', source: 'detected' } as const;
      database
        .insert(machineAddress)
        .values({ machineId: id, ...address, firstSeenAt: seenAt })
        .run();
      const message = 'Its address moved';
      database.insert(event).values({ machineId: id, type: 'machine_detected', message, actor: 'fleet' }).run();
      return id;
    };
    addGuest('web', 'lxc');
    addGuest('database', 'vm');
    const withNotes = addGuest('shop', 'lxc', { notes: 'Ask before a restart' });
    const change = { type: 'machine_changed', message: 'Notes', actor: 'owner@example.dev' };
    database
      .insert(event)
      .values({ machineId: withNotes, ...change })
      .run();
    const payload = { version: '9.3.1', storage: [], guests: [{ id: 101 }] };
    database.insert(snapshot).values({ machineId: nodeId, integration: 'proxmox', payload, fetchedAt: seenAt }).run();

    removeLaterColumn();
    await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    const rows = database.select().from(machine).orderBy(machine.providerLabel).all();
    expect(rows).toMatchObject([
      { name: 'atlas', kind: 'dedicated' },
      { id: withNotes, kind: 'other', providerLabel: 'shop', notes: 'Ask before a restart' },
    ]);
    expect(database.select().from(machineAddress).all()).toMatchObject([{ machineId: withNotes }]);
    expect(database.select().from(integrationLink).all()).toEqual([]);
    expect(database.select().from(snapshot).get()?.payload).toEqual({ version: '9.3.1', storage: [] });
    const events = database.select().from(event).orderBy(event.createdAt).all();
    expect(events.filter(({ machineId }) => machineId === null)).toHaveLength(2);
    expect(events.at(-1)?.message).toContain('This was the container shop on atlas');
  });
});

describe('a new database', () => {
  it('gets its roles from the first data, and not from a migration', async () => {
    expect((await createDatabase()).select().from(role).all()).toEqual([]);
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

const rowsIn = (connection: DatabaseDriver.Database) => (table: string, values: Record<string, unknown>) => {
  const now = Date.now();
  const row = { created_at: now, updated_at: now, ...values };
  const names = Object.keys(row);
  connection
    .prepare(`insert into ${table} (${names.join(', ')}) values (${names.map((name) => `@${name}`).join(', ')})`)
    .run(row);
};

/** A database as it was after the migration `lastOne`, and a way to add rows without the schema of today. */
const prepareDatabaseAt = async (lastOne: string) => {
  const directory = createTemporaryDirectory();
  const database = openDatabase(join(directory, 'fleet.sqlite'));
  onTestFinished(() => {
    database.$client.close();
  });
  const backupDirectory = join(directory, 'backups');
  await migrateDatabase(database, { migrationsDirectory: copyMigrationsUntil(lastOne, directory), backupDirectory });
  return { directory, database, backupDirectory, insert: rowsIn(database.$client) };
};

describe('the migration that puts the deliveries on the messages', () => {
  const messageOf = (id: string, values: Record<string, unknown> = {}) => ({
    id,
    dedupe_key: id,
    kind: 'finding',
    severity: 'critical',
    title: id,
    body: 'x',
    next_attempt_at: 0,
    ...values,
  });
  const readDeliveries = (connection: DatabaseDriver.Database) =>
    Object.fromEntries(
      connection
        .prepare<[], { id: string; deliveries: string | null }>('select id, deliveries from notification order by id')
        .all()
        .map(({ id, deliveries }) => [id, deliveries === null ? null : (JSON.parse(deliveries) as unknown)]),
    );
  const settingKeys = (connection: DatabaseDriver.Database) =>
    connection.prepare('select key from setting').pluck().all();

  it('keeps every row of a database of 0.2.0, and how Fleet logs in', async () => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0005_dns_outside_and_saves');
    const connection = database.$client;
    insert('machine', { id: 'atlas', name: 'atlas', kind: 'vps' });
    insert('machine', { id: 'copper', name: 'copper', kind: 'vps' });
    const access = { machine_id: 'copper', port: 5822, username: 'admin', method: 'fleet_key', host_key: 'key' };
    insert('ssh_access', { ...access, id: 'first', host: '192.0.2.20', status: 'working' });
    // Fleet never did this, but the database allowed it.
    insert('ssh_access', { ...access, id: 'second', host: '192.0.2.21', status: 'untested', via_machine_id: 'atlas' });
    insert('machine_address', {
      id: 'address',
      machine_id: 'copper',
      address: '192.0.2.20',
      family: 'ipv4',
      scope: 'public',
      source: 'detected',
      first_seen_at: 1,
    });
    insert('snapshot', { id: 'lockdown', machine_id: 'copper', integration: 'lockdown', payload: '{}', fetched_at: 1 });
    insert('event', { id: 'event', machine_id: 'copper', type: 'x', message: 'x', actor: 'fleet' });
    insert('job', { id: 'job', machine_id: 'copper', type: 'x', status: 'queued', parameters: '{}' });
    insert('setting', { id: 'limits', key: 'health_limits', value: '{"a":1}' });
    const tables = ['machine', 'machine_address', 'snapshot', 'event', 'job', 'setting'];
    const readAll = () =>
      tables.map((table) => connection.prepare(`select id from ${table} order by id`).pluck().all());
    const before = readAll();
    const logins = 'select id, machine_id, host, port, username, method, host_key, status, created_at from ssh_access';
    const loginsBefore = connection.prepare(logins).all();

    const { applied, losses } = await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(applied).toBe(8);
    expect(losses).toEqual([]);
    expect(readAll()).toEqual(before);
    expect(connection.prepare(logins).all()).toEqual(loginsBefore);
    expect(connection.pragma('table_info(ssh_access)')).not.toContainEqual(
      expect.objectContaining({ name: 'via_machine_id' }),
    );
    expect(() => insert('ssh_access', { ...access, id: 'again', host: '192.0.2.20' })).toThrow(/UNIQUE/);
    connection.prepare(`delete from machine where id = 'copper'`).run();
    expect(connection.prepare('select id from ssh_access').all()).toEqual([]);
  });

  it('sends nothing twice afterwards, and removes the setting', async () => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0007_diagnostics');
    for (const id of ['half', 'interrupted', 'new']) insert('notification', messageOf(id));
    insert('notification', messageOf('done', { sent_at: 1 }));
    const value = {
      half: { webhook: 'sent' },
      interrupted: { webhook: 'sending', ntfy: 'unknown' },
      done: { webhook: 'sent' },
      gone: { webhook: 'sent' },
    };
    insert('setting', { id: 'deliveries', key: 'notification_deliveries', value: JSON.stringify(value) });
    insert('setting', { id: 'limits', key: 'work_limits', value: '{}' });

    const { losses } = await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(losses).toEqual([]);
    expect(readDeliveries(database.$client)).toEqual({
      done: null,
      half: value.half,
      interrupted: value.interrupted,
      new: null,
    });
    expect(settingKeys(database.$client)).toEqual(['work_limits']);
    settleInterrupted(database, ['webhook', 'ntfy']);
    expect(takeMessage(database, 'webhook')?.id).toBe('new');
    expect(takeMessage(database, 'webhook')).toBeUndefined();
    const takenForNtfy = new Set([takeMessage(database, 'ntfy')?.id, takeMessage(database, 'ntfy')?.id]);
    expect(takenForNtfy).toEqual(new Set(['half', 'new']));
    expect(takeMessage(database, 'ntfy')).toBeUndefined();
  });

  it.each([
    ['is cut off', '{"half":{"webhook":"sent"', null],
    ['is no JSON', 'nonsense', null],
    ['is a list', '[1]', null],
    ['is a word', '"half"', null],
    ['is a number', '7', null],
    ['is null', 'null', null],
    ['is empty', '', null],
    ['has too many levels', `${'['.repeat(5000)}${']'.repeat(5000)}`, null],
    ['has a message that is no object', '{"half":{"webhook":"sent"},"new":7}', { webhook: 'sent' }],
    ['has an unknown address', '{"half":{"webhook":"sent","pigeon":"sent"}}', { webhook: 'sent' }],
    ['has an unknown state', '{"half":{"webhook":"sent","ntfy":[1]},"new":{"ntfy":"lost"}}', { webhook: 'sent' }],
  ])('keeps what it can read of a setting that %s, and says so', async (_, value, half) => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0007_diagnostics');
    for (const id of ['half', 'new']) insert('notification', messageOf(id));
    insert('setting', { id: 'deliveries', key: 'notification_deliveries', value });
    const { losses } = await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(losses).toEqual([expect.stringContaining('can arrive twice')]);
    expect(readDeliveries(database.$client)).toEqual({ half, new: null });
    expect(settingKeys(database.$client)).toEqual([]);
    expect(await migrateDatabase(database, { migrationsDirectory, backupDirectory })).toMatchObject({ losses: [] });
  });

  it('is done in a moment with thousands of messages', async () => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0007_diagnostics');
    const ids = Array.from({ length: 20_000 }, (_, index) => `message-${index}`);
    database.$client.transaction(() => {
      for (const [index, id] of ids.entries()) insert('notification', messageOf(id, { sent_at: index % 2 || null }));
      const value = JSON.stringify(Object.fromEntries(ids.map((id) => [id, { webhook: 'sent', ntfy: 'unknown' }])));
      insert('setting', { id: 'deliveries', key: 'notification_deliveries', value });
    })();
    const startedAt = performance.now();
    await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(performance.now() - startedAt).toBeLessThan(5000);
    const count = 'select count(*) from notification where deliveries is';
    expect(database.$client.prepare(`${count} not null and sent_at is null`).pluck().get()).toBe(10_000);
    expect(database.$client.prepare(`${count} null and sent_at is not null`).pluck().get()).toBe(10_000);
  });

  it('changes nothing when it does not get to its end', async () => {
    const { directory, database, backupDirectory, insert } = await prepareDatabaseAt('0007_diagnostics');
    insert('notification', messageOf('half'));
    insert('setting', { id: 'deliveries', key: 'notification_deliveries', value: '{"half":{"webhook":"sent"}}' });
    const readDatabase = () => [
      database.$client.prepare('select type, name, sql from sqlite_master where sql is not null order by name').all(),
      database.$client.prepare('select * from setting').all(),
      database.$client.prepare('select * from notification').all(),
    ];
    removeTriggers(database.$client);
    const before = readDatabase();
    const failing = join(directory, 'failing');
    cpSync(migrationsDirectory, failing, { recursive: true });
    appendFileSync(join(failing, '0008_parked_state.sql'), '--> statement-breakpoint\nSELECT nonsense');
    await expect(migrateDatabase(database, { migrationsDirectory: failing, backupDirectory })).rejects.toThrow();
    expect(readDatabase()).toEqual(before);
    await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(readDeliveries(database.$client)).toEqual({ half: { webhook: 'sent' } });
  });
});

describe('the migration for uptime and SFTP storage', () => {
  it('keeps every row of the version before, and keeps the address families apart afterwards', async () => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0008_parked_state');
    const connection = database.$client;
    insert('machine', { id: 'atlas', name: 'atlas', kind: 'vps' });
    insert('machine', { id: 'harbor', name: 'harbor', kind: 'sftp' });
    insert('monitor', { id: 'site', name: 'Site', type: 'http', target: 'https://example.dev', reach: 'internet' });
    insert('monitor_location', { id: 'place', monitor_id: 'site', machine_id: 'atlas' });
    const login = { host: 'storage.example.dev', username: 'backup', auth_method: 'password', base_path: '/' };
    insert('sftp_endpoint', { ...login, id: 'storage', machine_id: 'harbor', watched_folders: '[]', capacity_gb: 500 });
    const day = { checked_on: '2026-12-31', checked_at: 1 };
    insert('disk_health', { ...day, id: 'disk', machine_id: 'atlas', device: 'sda', serial: 'A1', reallocated: 8 });
    const run = { started_at: 1, trigger: 'manual', test_version: '1', machine_then: '{"name":"atlas"}' };
    insert('benchmark_run', { ...run, id: 'run', machine_id: 'atlas', status: 'ok' });
    const tables = ['machine', 'monitor', 'monitor_location', 'sftp_endpoint', 'disk_health', 'benchmark_run'];
    const readAll = () => tables.map((table) => connection.prepare(`select * from ${table} order by id`).all());
    const before = readAll();

    const { applied, losses } = await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(applied).toBe(5);
    expect(losses).toEqual([]);
    expect(readAll()).toMatchObject(before);
    expect(database.select().from(sftpEndpoint).get()).toMatchObject({ status: 'untested', keyType: null });
    expect(database.select().from(diskHealth).get()).toMatchObject({ reallocated: 8, pendingSectors: null });

    const counts = { ok_count: 1, failed_count: 0, unknown_count: 0 };
    const hour = { monitor_id: 'site', from_machine_id: 'atlas', hour_start: 0, ...counts };
    const outage = { monitor_id: 'site', started_at: 1, locations_failing: '["atlas"]' };
    const now = { monitor_id: 'site', state: 'down', state_since: 1, locations_failing: '["atlas"]', checked_at: 1 };
    for (const family of ['ipv4', 'ipv6']) {
      const add = (suffix: string, table: string, values: Record<string, unknown>) =>
        insert(table, { ...values, id: `${family}${suffix}`, address_family: family });
      for (const [table, values] of Object.entries({
        monitor_result_hour: hour,
        incident: outage,
        monitor_state: now,
      })) {
        add('', table, values);
        expect(() => add(' again', table, values)).toThrow(/UNIQUE/);
      }
      add(' over', 'incident', { ...outage, ended_at: 2 });
    }
    insert('monitor_result', {
      id: 'result',
      monitor_id: 'site',
      from_machine_id: 'atlas',
      address_family: 'ipv6',
      checked_at: 1,
    });
    connection.prepare(`delete from monitor where id = 'site'`).run();
    for (const table of ['monitor_state', 'monitor_result', 'monitor_result_hour', 'incident']) {
      expect(connection.prepare(`select id from ${table}`).all()).toEqual([]);
    }
  });
});

describe('the migration for services and certificates', () => {
  it('keeps every row of the version before, and says of none that something is known', async () => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0009_uptime_and_sftp');
    const connection = database.$client;
    insert('machine', { id: 'atlas', name: 'atlas', kind: 'vps' });
    const shop = {
      source: 'dokploy',
      external_id: 'shop',
      name: 'Shop',
      type: 'application',
      domains: '["shop.example.dev"]',
    };
    insert('service', { ...shop, id: 'shop', machine_id: 'atlas', last_seen_at: 1 });
    insert('domain', { id: 'domain', name: 'example.dev', provider: 'porkbun' });
    const site = { type: 'A', name: 'shop', content: '192.0.2.10', ttl: 600, owner: 'fleet' };
    insert('dns_record', { ...site, id: 'site', domain_id: 'domain', service_id: 'shop' });
    insert('certificate', { id: 'certificate', names: '["shop.example.dev"]', status: 'pending' });
    insert('certificate_target', { id: 'target', certificate_id: 'certificate', machine_id: 'atlas', method: 'files' });
    const tables = ['machine', 'service', 'domain', 'dns_record', 'certificate', 'certificate_target'];
    const readAll = () => tables.map((table) => connection.prepare(`select * from ${table}`).all());
    const before = readAll();

    const { applied, losses } = await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(applied).toBe(4);
    expect(losses).toEqual([]);
    const after = readAll();
    expect(after).toMatchObject(before);
    expect(after.flat()).toMatchObject([
      {},
      { app_name: null, dokploy_server_id: null, placed_at: null, domains_read_at: null },
      {},
      { https: null },
      { failed_attempts: 0 },
      { proxy: null, last_error: null },
    ]);
  });
});

describe('the migration for the times of polls', () => {
  it('keeps every run, and only loses times that cannot be read', async () => {
    const { database, backupDirectory, insert } = await prepareDatabaseAt('0012_address_lookup');
    const run = { task_key: 'quick_check', due_at: 1, started_at: 1, result: 'succeeded' };
    insert('schedule_run', { ...run, id: 'measured', timings: '{"waited":5}' });
    insert('schedule_run', { ...run, id: 'older', timings: null });
    insert('schedule_run', { ...run, id: 'damaged', timings: '{"waited":' });
    await migrateDatabase(database, { migrationsDirectory, backupDirectory });
    expect(database.$client.prepare('select id, timings from schedule_run order by id').all()).toEqual([
      { id: 'damaged', timings: null },
      { id: 'measured', timings: '{"waited":5}' },
      { id: 'older', timings: null },
    ]);
  });
});
