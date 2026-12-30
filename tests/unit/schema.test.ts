import { eq, getTableColumns, is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import * as schema from '../../src/server/database/schema';
import {
  dnsRecord,
  domain,
  event,
  identifierHistory,
  job,
  location,
  machine,
  machineAddress,
  role,
  schedule,
} from '../../src/server/database/schema';
import { machineIdentifierSchema, machineNameSchema } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

let database: Database;
let prepared: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  database = await createDatabase();
  prepared = prepareMachines(database);
});

const now = () => new Date();

describe('every table', () => {
  const tables = Object.values(schema).filter((value) => is(value, SQLiteTable));

  it('has an id and both timestamps', () => {
    expect(tables.length).toBeGreaterThan(40);
    for (const table of tables) {
      expect(Object.keys(getTableColumns(table))).toEqual(expect.arrayContaining(['id', 'createdAt', 'updatedAt']));
    }
  });

  it('can be read', () => {
    for (const table of tables) {
      expect(() => database.select().from(table).all()).not.toThrow();
    }
  });
});

describe('a machine', () => {
  it('may be unassigned with only a provider, a product name and a price', () => {
    const idle = database
      .insert(machine)
      .values({ kind: 'dedicated', productName: 'Example 64', priceCents: 4999, termMonths: 1 })
      .returning()
      .get();
    expect(idle).toMatchObject({ lifecycle: 'unassigned', hosting: 'provider', alwaysOn: true, name: null });
  });

  it.each([{ name: null }, { primaryRoleId: null }, { locationId: null }])(
    'stays unassigned while a part is missing: %o',
    (missing) => {
      expect(() => prepared.addMachine({ name: 'atlas', lifecycle: 'draft', ...missing })).toThrow(/assigned_complete/);
    },
  );

  it('has a name that no other machine has, also not a retired one', () => {
    prepared.addMachine({ name: 'atlas', lifecycle: 'retired' });
    expect(() => prepared.addMachine({ name: 'atlas' })).toThrow(/UNIQUE.*name/);
  });

  // The database and the form must agree, so both get the same values.
  it.each(['atlas', 'web-2', 'ab', `a${'b'.repeat(62)}`])('accepts the name %s', (name) => {
    expect(machineNameSchema.safeParse(name).success).toBe(true);
    expect(() => prepared.addMachine({ name })).not.toThrow();
  });
  it.each(['a', '2web', 'Atlas', 'at_las', 'at las', '-atlas', 'atläs', `a${'b'.repeat(63)}`, ''])(
    'refuses the name "%s"',
    (name) => {
      expect(machineNameSchema.safeParse(name).success).toBe(false);
      expect(() => prepared.addMachine({ name })).toThrow(/name_format/);
    },
  );
  it.each(['app1.nyc', 'APP01.nyc', 'app01-nyc', 'app01.nycc', 'ap101.nyc', 'app01xnyc'])(
    'refuses the identifier %s',
    (identifier) => {
      expect(machineIdentifierSchema.safeParse(identifier).success).toBe(false);
      expect(() => prepared.addMachine({ identifier, sequence: 1 })).toThrow(/identifier_format/);
    },
  );

  it('has a number that is unique for its role and location, but not elsewhere', () => {
    const london = database
      .insert(location)
      .values({ unlocode: 'GB LON', country: 'GB', code: 'lon', city: 'London' })
      .returning()
      .get();
    prepared.addMachine({ identifier: 'app01.nyc', sequence: 1 });
    expect(() => prepared.addMachine({ identifier: 'app02.nyc', sequence: 1 })).toThrow(/UNIQUE.*sequence/);
    expect(() => prepared.addMachine({ identifier: 'app01.lon', sequence: 1, locationId: london.id })).not.toThrow();
  });

  it('has an identifier only together with its number, role and location', () => {
    expect(() => prepared.addMachine({ identifier: 'app01.nyc' })).toThrow(/identifier_complete/);
    expect(() => prepared.addMachine({ sequence: 1 })).toThrow(/identifier_complete/);
    expect(() => prepared.addMachine({ identifier: 'app01.nyc', sequence: 1, primaryRoleId: null })).toThrow(
      /identifier_complete/,
    );
  });

  it('keeps an old identifier in the history, and nobody gets it again', () => {
    const { id } = prepared.addMachine({ identifier: 'app01.nyc', sequence: 1 });
    database.update(machine).set({ identifier: 'app02.nyc', sequence: 2 }).where(eq(machine.id, id)).run();
    expect(database.select().from(identifierHistory).all()).toMatchObject([{ machineId: id, identifier: 'app01.nyc' }]);
    expect(() => prepared.addMachine({ identifier: 'app01.nyc', sequence: 1 })).toThrow(/was used before/);
    const other = prepared.addMachine({ identifier: 'app03.nyc', sequence: 3 });
    expect(() =>
      database.update(machine).set({ identifier: 'app01.nyc', sequence: 1 }).where(eq(machine.id, other.id)).run(),
    ).toThrow(/was used before/);
  });

  it('keeps its identifier taken after it is deleted, unless it never existed', () => {
    const used = prepared.addMachine({ name: 'atlas', lifecycle: 'retired', identifier: 'app01.nyc', sequence: 1 });
    const ordered = prepared.addMachine({
      name: 'copper',
      lifecycle: 'awaiting_ip',
      identifier: 'app02.nyc',
      sequence: 2,
    });
    database.delete(machine).where(eq(machine.id, used.id)).run();
    database.delete(machine).where(eq(machine.id, ordered.id)).run();
    expect(database.select().from(identifierHistory).all()).toMatchObject([
      { machineId: null, identifier: 'app01.nyc' },
    ]);
    expect(() => prepared.addMachine({ identifier: 'app02.nyc', sequence: 2 })).not.toThrow();
  });

  it('is central at most once, and then cannot be retired or deleted', () => {
    const { id } = prepared.addMachine({ name: 'atlas', isCentral: true, lifecycle: 'active' });
    expect(() => prepared.addMachine({ isCentral: true })).toThrow(/UNIQUE.*is_central/);
    expect(() => database.update(machine).set({ lifecycle: 'retired' }).where(eq(machine.id, id)).run()).toThrow(
      /central_not_retired/,
    );
    expect(() => database.delete(machine).where(eq(machine.id, id)).run()).toThrow(/cannot be deleted/);
  });

  it('has only allowed values', () => {
    const wrong = 'spaceship' as 'vps';
    expect(() => prepared.addMachine({ kind: wrong })).toThrow(/kind_allowed/);
    expect(() => prepared.addMachine({ virtualization: 'xen' as 'kvm' })).toThrow(/virtualization_allowed/);
    expect(() => prepared.addMachine({ trafficUnmetered: true, trafficAllowanceTb: 4 })).toThrow(/unmetered/);
    expect(() => prepared.addMachine({ isHomeGateway: true })).toThrow(/home_gateway/);
    expect(() => prepared.addMachine({ termMonths: 0 })).toThrow(/term_positive/);
  });

  it('gets a new time of change on each update', async () => {
    const before = prepared.addMachine({ name: 'atlas' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const after = database.update(machine).set({ purpose: 'Tests' }).where(eq(machine.id, before.id)).returning().get();
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(after.createdAt).toEqual(before.createdAt);
  });
});

describe('a parent', () => {
  it('must be a Proxmox node or a TrueNAS system, and stay one', () => {
    const vps = prepared.addMachine();
    const node = prepared.addNode();
    expect(() => prepared.addMachine({ kind: 'vm', parentId: vps.id })).toThrow(/parent must be/);
    prepared.addMachine({ kind: 'vm', parentId: node.id });
    const change = (id: string, values: Partial<typeof machine.$inferInsert>) =>
      database.update(machine).set(values).where(eq(machine.id, id)).run();
    const { id: applications } = prepared.applications;
    expect(() => change(node.id, { primaryRoleId: applications })).toThrow(/must stay/);
    expect(() => change(node.id, { primaryRoleId: null })).toThrow(/must stay/);
    expect(() => change(node.id, { kind: 'vps' })).not.toThrow();
    expect(() => change(node.id, { primaryRoleId: prepared.trueNas.id })).not.toThrow();
    expect(() => change(node.id, { primaryRoleId: applications })).toThrow(/must stay/);
    expect(() => database.delete(machine).where(eq(machine.id, node.id)).run()).toThrow(/FOREIGN KEY/);
  });

  it('cannot be the machine itself or one of its children', () => {
    const outer = prepared.addNode();
    const inner = prepared.addNode({ parentId: outer.id });
    const innermost = prepared.addMachine({ primaryRoleId: prepared.trueNas.id, parentId: inner.id });
    const setParent = (id: string, parentId: string) =>
      database.update(machine).set({ parentId }).where(eq(machine.id, id)).run();
    expect(() => setParent(outer.id, outer.id)).toThrow();
    expect(() => setParent(outer.id, inner.id)).toThrow(/own ancestor/);
    expect(() => setParent(outer.id, innermost.id)).toThrow(/own ancestor/);
  });

  it('decides where its virtual machines are hosted', () => {
    const node = prepared.addNode({ hosting: 'home' });
    expect(() => prepared.addMachine({ kind: 'vm', parentId: node.id, hosting: 'provider' })).toThrow(/hosted where/);
    const guest = prepared.addMachine({ kind: 'vm', parentId: node.id, hosting: 'home' });
    database.update(machine).set({ hosting: 'provider' }).where(eq(machine.id, node.id)).run();
    expect(database.select().from(machine).where(eq(machine.id, guest.id)).get()?.hosting).toBe('provider');
  });
});

describe('a location', () => {
  it('shares its code with others only while one of them is in use', () => {
    const other = { country: 'XX', code: 'nyc', city: 'Elsewhere' };
    expect(() => database.insert(location).values(other).run()).not.toThrow();
    expect(() =>
      database
        .insert(location)
        .values({ ...other, inUse: true })
        .run(),
    ).toThrow(/UNIQUE.*code/);
  });

  it('keeps its code once a machine uses it, and cannot be deleted', () => {
    const changeCode = () =>
      database.update(location).set({ code: 'new' }).where(eq(location.id, prepared.newYork.id)).run();
    expect(changeCode).not.toThrow();
    prepared.addMachine();
    expect(() => database.update(location).set({ code: 'nyc' }).run()).toThrow(/cannot change/);
    expect(() => database.delete(location).run()).toThrow(/FOREIGN KEY/);
    expect(() => database.update(location).set({ city: 'Renamed' }).run()).not.toThrow();
  });
});

describe('an address', () => {
  const address = (machineId: string, values: Partial<typeof machineAddress.$inferInsert> = {}) =>
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: '192.0.2.10',
        family: 'ipv4',
        scope: 'public',
        source: 'entered',
        firstSeenAt: now(),
        ...values,
      })
      .run();

  it('is public on one machine at a time, until it is missing there', () => {
    const [first, second] = [prepared.addMachine(), prepared.addMachine()];
    address(first.id);
    expect(() => address(second.id)).toThrow(/UNIQUE.*address/);
    database.update(machineAddress).set({ status: 'missing' }).run();
    expect(() => address(second.id)).not.toThrow();
  });

  it('may be the same on two machines when it is private', () => {
    const [first, second] = [prepared.addMachine(), prepared.addMachine()];
    address(first.id, { address: '10.0.0.2', scope: 'private' });
    expect(() => address(second.id, { address: '10.0.0.2', scope: 'private' })).not.toThrow();
  });

  it('is primary once for each family and scope', () => {
    const { id } = prepared.addMachine();
    address(id, { isPrimary: true });
    expect(() => address(id, { address: '192.0.2.11', isPrimary: true })).toThrow(/UNIQUE/);
    expect(() => address(id, { address: '2001:db8::1', family: 'ipv6', prefix: 64, isPrimary: true })).not.toThrow();
    expect(() => address(id, { address: '192.0.2.12', prefix: 64 })).toThrow(/prefix_range/);
  });
});

describe('an event', () => {
  it('cannot be changed or deleted, and outlives its machine', () => {
    const { id } = prepared.addMachine();
    database.insert(event).values({ machineId: id, type: 'machine.created', message: 'Added', actor: 'owner' }).run();
    expect(() => database.update(event).set({ message: 'Nothing happened' }).run()).toThrow(/cannot be changed/);
    expect(() => database.delete(event).run()).toThrow(/cannot be deleted/);
    database.delete(machine).where(eq(machine.id, id)).run();
    expect(database.select().from(event).all()).toMatchObject([{ machineId: null, message: 'Added' }]);
  });
});

describe('a schedule', () => {
  it('has one default and one row for each machine', () => {
    const { id } = prepared.addMachine();
    const add = (machineId: string | null) =>
      database.insert(schedule).values({ taskKey: 'setup_check', machineId, intervalSeconds: 21_600 }).run();
    add(null);
    expect(() => add(null)).toThrow(/UNIQUE/);
    add(id);
    expect(() => add(id)).toThrow(/UNIQUE/);
  });

  it('has an interval or a cron expression, never both or neither', () => {
    const add = (timing: { intervalSeconds?: number; cronExpression?: string }) =>
      database
        .insert(schedule)
        .values({ taskKey: 'benchmark', ...timing })
        .run();
    expect(() => add({})).toThrow(/one_timing/);
    expect(() => add({ intervalSeconds: 60, cronExpression: '0 2 1 * *' })).toThrow(/one_timing/);
    expect(() => add({ cronExpression: '0 2 1 * *' })).not.toThrow();
  });
});

describe('a DNS record', () => {
  it('keeps a machine from being deleted while it points at it', () => {
    const { id } = prepared.addMachine();
    const example = database.insert(domain).values({ name: 'example.dev', provider: 'porkbun' }).returning().get();
    const record = { domainId: example.id, type: 'A', name: 'photos', content: '192.0.2.10', owner: 'fleet' as const };
    expect(() =>
      database
        .insert(dnsRecord)
        .values({ ...record, machineId: id })
        .run(),
    ).toThrow(/machine_has_mode/);
    expect(() =>
      database
        .insert(dnsRecord)
        .values({ ...record, machineId: id, addressMode: 'specific' })
        .run(),
    ).toThrow(/specific_has_address/);
    database
      .insert(dnsRecord)
      .values({ ...record, machineId: id, addressMode: 'primary' })
      .run();
    expect(() => database.delete(machine).where(eq(machine.id, id)).run()).toThrow(/FOREIGN KEY/);
  });
});

describe('a job', () => {
  it('goes away with its machine', () => {
    const { id } = prepared.addMachine();
    database.insert(job).values({ machineId: id, type: 'example' }).run();
    database.delete(machine).where(eq(machine.id, id)).run();
    expect(database.select().from(job).all()).toEqual([]);
  });
});

describe('the rules in triggers.ts', () => {
  const run = (statement: string, ...values: unknown[]) => database.$client.prepare(statement).run(...values);

  it('also apply to rows that are replaced', () => {
    const { id } = database.insert(event).values({ type: 'example', message: 'One', actor: 'owner' }).returning().get();
    expect(() =>
      run(
        'insert or replace into event (id, created_at, updated_at, type, message, actor) values (?, 1, 1, ?, ?, ?)',
        id,
        'example',
        'Two',
        'owner',
      ),
    ).toThrow(/Events cannot be deleted/);
  });

  it('refuse an identifier that does not match its parts, and let an old one stay after a change of role', () => {
    expect(() => prepared.addMachine({ identifier: 'app02.nyc', sequence: 3 })).toThrow(/does not match/);
    const { id } = prepared.addMachine({ identifier: 'app02.nyc', sequence: 2 });
    expect(() => run('update machine set identifier = ? where id = ?', 'prx02.nyc', id)).toThrow(/does not match/);
    const other = database.insert(role).values({ name: 'Other', code: 'oth', color: 'blue' }).returning().get();
    expect(() => run('update machine set primary_role_id = ? where id = ?', other.id, id)).not.toThrow();
  });

  it('give the identifier of an order back when it is corrected', () => {
    const { id } = prepared.addMachine({
      name: 'atlas',
      lifecycle: 'awaiting_ip',
      identifier: 'app01.nyc',
      sequence: 1,
    });
    run('update machine set identifier = ?, sequence = 2 where id = ?', 'app02.nyc', id);
    expect(database.select().from(identifierHistory).all()).toEqual([]);
  });

  it('keep a machine that exists from freeing its identifier', () => {
    const { id } = prepared.addMachine({ name: 'atlas', lifecycle: 'active', identifier: 'app01.nyc', sequence: 1 });
    expect(() => run(`update machine set lifecycle = 'awaiting_ip' where id = ?`, id)).toThrow(/cannot go back/);
    run('delete from machine where id = ?', id);
    expect(() => run('delete from identifier_history')).toThrow(/cannot be deleted/);
    expect(() => run(`update identifier_history set identifier = 'app09.nyc'`)).toThrow(/cannot be changed/);
  });

  it('keep the code of a location taken while a machine uses it', () => {
    const { locationId } = prepared.addMachine({ name: 'atlas' });
    run('update location set in_use = 1 where id = ?', locationId);
    expect(() => run('update location set in_use = 0 where id = ?', locationId)).toThrow(/uses this location/);
  });

  it('keep an event with its machine until the machine is deleted', () => {
    const { id } = prepared.addMachine({ name: 'atlas' });
    database.insert(event).values({ machineId: id, type: 'example', message: 'One', actor: 'owner' }).run();
    expect(() => run('update event set machine_id = null')).toThrow(/cannot be changed/);
    expect(() => run('delete from machine where id = ?', id)).not.toThrow();
  });
});
