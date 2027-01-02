import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  event,
  identifierHistory,
  location,
  machine,
  machineAddress,
  machineRole,
  role,
} from '../../src/server/database/schema';
import { listSuggestions } from '../../src/server/catalog/listSuggestions';
import { addMachine, cancelOrder } from '../../src/server/machines/addMachine';
import { addAddress, makeAddressPrimary, removeAddress } from '../../src/server/machines/addresses';
import { assignMachine, updateMachine } from '../../src/server/machines/changeMachine';
import { readDetails } from '../../src/server/machines/readMachine';
import { previewIdentifier } from '../../src/server/naming/identifiers';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { listReservedNames, saveReservedNames } from '../../src/server/setup/reservedNames';
import {
  addMachineSchema,
  kindsToAdd,
  machineKindLabels,
  registerCentralMachineSchema,
  updateMachineSchema,
  type MachineUpdate,
  type NewServer,
} from '../../src/shared';
import { createDatabase, exampleSeedDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
const origin = { actor, detectedLocation: null, detectedLocationSource: null };
let database: Database;

const roleId = (code: string) => database.select().from(role).where(eq(role.code, code)).get()?.id ?? '';
const placeId = (city: string) => database.select().from(location).where(eq(location.city, city)).get()?.id ?? '';
const order = (values: Partial<NewServer> = {}): NewServer => ({
  hosting: 'provider',
  alwaysOn: true,
  address: '203.0.113.10',
  kind: 'vps',
  primaryRoleId: roleId('app'),
  locationId: placeId('New York'),
  name: 'copper',
  identifier: 'app01.nyc',
  ...values,
});

const node = (values: Partial<NewServer> = {}) =>
  order({ kind: 'dedicated', primaryRoleId: roleId('pve'), identifier: 'pve01.nyc', ...values });

function add(values: Partial<NewServer> = {}) {
  const result = addMachine(database, order(values), origin);
  if (!result.ok) throw new Error(result.problem);
  return result.machineId;
}
const read = (id: string) => {
  const found = database.select().from(machine).where(eq(machine.id, id)).get();
  if (!found) throw new Error('No machine');
  return found;
};
const addressesOf = (machineId: string) =>
  database.select().from(machineAddress).where(eq(machineAddress.machineId, machineId)).all();
const seen = (id: string) => ({ machineId: id, seenUpdatedAt: read(id).updatedAt.getTime() });

beforeEach(async () => {
  database = await createDatabase();
  seedDatabase(database, exampleSeedDirectory);
});

describe('addMachine', () => {
  it('stores a draft with its primary address, and says so in the events', () => {
    const id = add();
    expect(read(id)).toMatchObject({ name: 'copper', identifier: 'app01.nyc', sequence: 1, lifecycle: 'draft' });
    expect(addressesOf(id)).toMatchObject([{ address: '203.0.113.10', scope: 'public', isPrimary: true }]);
    expect(database.select().from(event).all()).toMatchObject([{ machineId: id, type: 'machine_added', actor }]);
  });

  it('refuses names, identifiers and addresses that are taken, and changes nothing', () => {
    add();
    saveReservedNames(database, { text: 'marble app05.nyc', seen: '' }, actor);
    const refused: Partial<NewServer>[] = [
      { name: 'copper' },
      { name: 'marble' },
      { identifier: 'app01.nyc' },
      { identifier: 'app05.nyc' },
      { identifier: 'prx02.nyc' },
      { identifier: 'app02.fra' },
      { address: '203.0.113.10' },
      { address: '10.0.0.5' },
      { address: '127.0.0.1' },
      { primaryRoleId: roleId('mgt'), identifier: 'mgt01.nyc' },
    ];
    for (const values of refused) {
      const input = order({ name: 'harbor', identifier: 'app02.nyc', address: '203.0.113.11', ...values });
      expect(addMachine(database, input, origin), JSON.stringify(values)).toMatchObject({ ok: false });
    }
    expect(database.select().from(machine).all()).toHaveLength(1);
  });

  it('never gives out an identifier that a machine had before', () => {
    const id = add();
    const onNewIdentifier = vi.fn();
    expect(
      assignMachine(
        database,
        { ...seen(id), primaryRoleId: roleId('sto'), locationId: placeId('New York'), newIdentifier: 'sto01.nyc' },
        actor,
        onNewIdentifier,
      ),
    ).toEqual({ ok: true });
    expect(onNewIdentifier).toHaveBeenCalledOnce();
    expect(database.select().from(identifierHistory).all()).toMatchObject([{ identifier: 'app01.nyc' }]);
    expect(addMachine(database, order({ name: 'harbor', address: '203.0.113.11' }), origin)).toMatchObject({
      ok: false,
    });
  });

  it('gives a machine its kept identifier back with its old role', () => {
    const id = add();
    const place = placeId('New York');
    const change = { locationId: place, newIdentifier: null };
    expect(assignMachine(database, { ...seen(id), ...change, primaryRoleId: roleId('sto') }, actor).ok).toBe(true);
    const { name, identifier } = read(id);
    const { identifier: suggested } = previewIdentifier(database, {
      roles: [roleId('app')],
      locationId: place,
      name: name ?? '',
    });
    expect(suggested).toBe(identifier);
    const back = { ...seen(id), primaryRoleId: roleId('app'), locationId: place, newIdentifier: suggested };
    expect(assignMachine(database, back, actor)).toEqual({ ok: true });
    expect(read(id).identifier).toBe(identifier);
    expect(database.select().from(identifierHistory).all()).toEqual([]);
  });

  it('suggests another number when a different machine holds the one it kept', () => {
    const place = placeId('New York');
    const move = (id: string, code: string, newIdentifier: string | null) =>
      assignMachine(database, { ...seen(id), primaryRoleId: roleId(code), locationId: place, newIdentifier }, actor);
    const first = add();
    expect(move(first, 'prx', null)).toEqual({ ok: true });
    const other = { name: 'harbor', address: '203.0.113.11', primaryRoleId: roleId('sto'), identifier: 'sto01.nyc' };
    const added = addMachine(database, order(other), origin);
    expect(move(added.ok ? added.machineId : '', 'app', null)).toEqual({ ok: true });
    const { identifier } = previewIdentifier(database, {
      roles: [roleId('app')],
      locationId: place,
      name: read(first).name ?? '',
    });
    expect(identifier).toBe('app02.nyc');
    expect(move(first, 'app', identifier)).toEqual({ ok: true });
  });

  it('frees the code in an identifier that an order kept after a move', () => {
    const id = add({ address: null });
    const change = { ...seen(id), primaryRoleId: roleId('app'), locationId: placeId('London'), newIdentifier: null };
    expect(assignMachine(database, change, actor)).toEqual({ ok: true });
    const isInUse = (city: string) => database.select().from(location).where(eq(location.city, city)).get()?.inUse;
    expect([isInUse('New York'), isInUse('London')]).toEqual([true, true]);
    expect(cancelOrder(database, id, actor)).toEqual({ ok: true });
    expect([isInUse('New York'), isInUse('London')]).toEqual([false, false]);
  });

  it('refuses the number of a machine that kept its identifier', () => {
    const id = add();
    const place = placeId('New York');
    const wanted = { ...seen(id), primaryRoleId: roleId('sto'), locationId: place, newIdentifier: null };
    expect(assignMachine(database, wanted, actor)).toEqual({ ok: true });
    const next = { name: 'harbor', address: null, primaryRoleId: roleId('sto') };
    expect(addMachine(database, order({ ...next, identifier: 'sto01.nyc' }), origin)).toMatchObject({ ok: false });
    const suggested = previewIdentifier(database, { roles: [roleId('sto')], locationId: place, name: 'harbor' });
    expect(suggested.identifier).toBe('sto02.nyc');
    expect(addMachine(database, order({ ...next, identifier: 'sto02.nyc' }), origin)).toMatchObject({ ok: true });
  });

  it('refuses a second place with the same code', () => {
    add({ locationId: placeId('Dallas'), identifier: 'app01.dal' });
    const input = order({
      name: 'harbor',
      address: null,
      locationId: placeId('Exampledal'),
      identifier: 'app02.dal',
    });
    expect(addMachine(database, input, origin)).toEqual({
      ok: false,
      problem: expect.stringContaining('Dallas (US) already uses') as string,
    });
  });
});

describe('a machine with a name on the list of reserved names', () => {
  const reserved = (values: Partial<NewServer> = {}) => order({ name: 'marble', usesReservedName: true, ...values });
  const reserve = (text: string) => expect(saveReservedNames(database, { text, seen: '' }, actor).ok).toBe(true);
  const list = () => listReservedNames(database).map(({ name }) => name);
  const history = () => database.select().from(identifierHistory).all();

  it('is added only when the owner confirms that it is this one, which releases the name', () => {
    reserve('marble\nharbor');
    expect(addMachine(database, reserved({ usesReservedName: false }), origin)).toEqual({
      ok: false,
      problem: 'marble is on your list of reserved names',
    });
    expect(list()).toEqual(['harbor', 'marble']);
    expect(addMachine(database, reserved(), origin)).toMatchObject({ ok: true });
    expect(list()).toEqual(['harbor']);
    expect(history()).toEqual([]);
  });

  it('gets the identifier that is reserved with it when that fits', () => {
    reserve('marble app05.nyc');
    const wanted = { roles: [roleId('app')], locationId: placeId('New York'), name: 'marble' };
    expect(previewIdentifier(database, wanted).identifier).toBeNull();
    const { identifier } = previewIdentifier(database, { ...wanted, usesReservedName: true });
    expect(identifier).toBe('app05.nyc');
    expect(addMachine(database, reserved({ identifier: 'app05.nyc' }), origin)).toMatchObject({ ok: true });
    expect(history()).toEqual([]);
  });

  it('blocks that identifier for ever when it gets another one', () => {
    reserve('marble app05.nyc');
    const wanted = { roles: [roleId('sto')], locationId: placeId('New York'), name: 'marble', usesReservedName: true };
    expect(previewIdentifier(database, wanted).identifier).toBe('sto01.nyc');
    const id = add(reserved({ primaryRoleId: roleId('sto'), identifier: 'sto01.nyc' }));
    expect(history()).toMatchObject([{ machineId: id, identifier: 'app05.nyc' }]);
    const next = order({ name: 'harbor', address: '203.0.113.11', identifier: 'app05.nyc' });
    expect(addMachine(database, next, origin)).toMatchObject({ ok: false });
  });

  it('does not take the identifier that is reserved for another one, and keeps the list when it is refused', () => {
    reserve('marble\nharbor app05.nyc');
    expect(addMachine(database, reserved({ identifier: 'app05.nyc' }), origin)).toMatchObject({ ok: false });
    expect(list()).toEqual(['harbor', 'marble']);
  });

  it('is not one that is still to be ordered', () => {
    reserve('marble');
    for (const usesReservedName of [true, false]) {
      expect(addMachine(database, reserved({ address: null, usesReservedName }), origin)).toEqual({
        ok: false,
        problem: expect.stringContaining('so another machine already has it') as string,
      });
    }
    expect(list()).toEqual(['marble']);
  });

  it('is refused when another machine has or had the name, whatever the owner confirms', () => {
    const id = add();
    const again = order({ usesReservedName: true, identifier: 'app02.nyc', address: '203.0.113.11' });
    expect(addMachine(database, again, origin)).toEqual({
      ok: false,
      problem: 'copper is already the name of a machine',
    });
    database.update(machine).set({ lifecycle: 'retired' }).where(eq(machine.id, id)).run();
    expect(addMachine(database, again, origin)).toMatchObject({
      ok: false,
      problem: expect.stringContaining('retired') as string,
    });
  });

  it('can have a name that left the list in the meantime', () => {
    expect(addMachine(database, reserved(), origin)).toMatchObject({ ok: true });
  });
});

describe('orders', () => {
  it('become drafts with their first public address', () => {
    const id = add({ address: null });
    expect(read(id)).toMatchObject({ lifecycle: 'awaiting_ip', providerLabel: 'copper' });
    const lookup = { actor, detectedLocation: 'New York, US', detectedLocationSource: null };
    expect(addAddress(database, { machineId: id, address: '10.0.0.5', label: null }, lookup)).toMatchObject({
      ok: false,
    });
    expect(addAddress(database, { machineId: id, address: '203.0.113.10', label: null }, lookup)).toMatchObject({
      ok: true,
    });
    expect(read(id)).toMatchObject({
      lifecycle: 'draft',
      detectedLocation: 'New York, US',
      detectedLocationSource: null,
    });
    expect(cancelOrder(database, id, actor)).toMatchObject({ ok: false });
  });

  it('free their name and identifier when cancelled', () => {
    const id = add({ address: null });
    expect(cancelOrder(database, id, actor)).toEqual({ ok: true });
    expect(database.select().from(machine).all()).toEqual([]);
    expect(add()).not.toBe(id);
  });
});

describe('the code of a place', () => {
  const inExampledal = () => ({ address: null, locationId: placeId('Exampledal'), identifier: 'app01.dal' });
  const inDallas = () =>
    order({ name: 'harbor', address: null, locationId: placeId('Dallas'), identifier: 'app02.dal' });

  it('is free again after the only order there is cancelled', () => {
    cancelOrder(database, add(inExampledal()), actor);
    expect(addMachine(database, inDallas(), origin)).toMatchObject({ ok: true });
  });

  it('stays taken when an identifier was made with it', () => {
    const id = add({ ...inExampledal(), address: '203.0.113.10' });
    const wanted = { ...seen(id), primaryRoleId: roleId('app'), locationId: placeId('New York') };
    expect(assignMachine(database, { ...wanted, newIdentifier: 'app01.nyc' }, actor)).toEqual({ ok: true });
    expect(addMachine(database, inDallas(), origin)).toMatchObject({ ok: false });
  });
});

describe('changes', () => {
  it('are refused when the machine is no longer as the owner saw it', () => {
    const id = add();
    const changes = { purpose: 'Photo library' };
    const stale = { machineId: id, seenUpdatedAt: read(id).updatedAt.getTime() - 1 };
    expect(updateMachine(database, { ...stale, changes }, actor)).toEqual({
      ok: false,
      problem: 'This machine was changed after you opened the page',
    });
    expect(read(id).purpose).toBeNull();
    expect(updateMachine(database, { ...seen(id), changes }, actor)).toEqual({ ok: true });
    expect(read(id).purpose).toBe('Photo library');
  });

  it('save one field, leave the others alone, and write one line in the events', () => {
    const id = add();
    const save = (changes: MachineUpdate['changes']) =>
      updateMachine(database, updateMachineSchema.parse({ ...seen(id), changes }), actor);
    expect(save({ tags: ['client'] })).toEqual({ ok: true });
    expect(save({ priceCents: 2400 })).toEqual({ ok: true });
    const before = readDetails(database, id);
    expect(save({ purpose: ' Photo library ' })).toEqual({ ok: true });
    expect(readDetails(database, id)).toEqual({ ...before, purpose: 'Photo library' });
    expect(save({ purpose: ' ' })).toEqual({ ok: true });
    expect(readDetails(database, id)).toEqual(before);
    // Nothing is different, so nothing is written.
    expect(save({ purpose: '' })).toEqual({ ok: true });
    const lines = database.select().from(event).where(eq(event.type, 'machine_changed')).all();
    expect(lines.map(({ message }) => message)).toEqual([
      'Tags: empty → client',
      'Price per term: empty → $24.00',
      'Purpose: empty → Photo library',
      'Purpose: Photo library → empty',
    ]);
  });

  it('are refused when the field does not fit the others', () => {
    const id = add();
    const save = (changes: MachineUpdate['changes']) => updateMachine(database, { ...seen(id), changes }, actor);
    expect(save({ trafficAllowanceTb: 20 })).toEqual({ ok: true });
    const problem = 'Unmetered traffic has no allowance';
    expect(save({ trafficUnmetered: true })).toEqual({ ok: false, problem });
    expect(save({ trafficUnmetered: true, trafficAllowanceTb: null })).toEqual({ ok: true });
    expect(save({ trafficAllowanceTb: 20 })).toEqual({ ok: false, problem });
  });

  it('store providers, tags and additional roles once', () => {
    for (const [name, number, providerName] of [
      ['copper', 1, 'Example Hosting'],
      ['harbor', 2, 'example hosting'],
    ] as const) {
      const id = add({ name, identifier: `app0${number}.nyc`, address: `203.0.113.1${number}` });
      const changes = { providerName, tags: ['client', 'client'], additionalRoleCodes: ['prx' as const] };
      expect(updateMachine(database, { ...seen(id), changes }, actor)).toEqual({ ok: true });
      expect(readDetails(database, id)).toMatchObject({
        providerName: 'Example Hosting',
        tags: ['client'],
        additionalRoleCodes: ['prx'],
      });
      const wrong = { additionalRoleCodes: ['mgt' as const] };
      expect(updateMachine(database, { ...seen(id), changes: wrong }, actor)).toMatchObject({ ok: false });
    }
    expect(listSuggestions(database).providers).toEqual(['Example Hosting']);
  });

  it('offer only the providers that a machine has now', () => {
    const id = add();
    const saveProvider = (providerName: string) =>
      updateMachine(database, { ...seen(id), changes: { providerName } }, actor);
    expect(saveProvider('Exmaple Hosting')).toEqual({ ok: true });
    expect(saveProvider('Example Hosting')).toEqual({ ok: true });
    expect(listSuggestions(database).providers).toEqual(['Example Hosting']);
  });

  it('can keep the identifier with a new role', () => {
    const id = add();
    const wanted = { ...seen(id), primaryRoleId: roleId('sto'), locationId: placeId('New York') };
    expect(assignMachine(database, { ...wanted, newIdentifier: 'app02.nyc' }, actor)).toMatchObject({ ok: false });
    expect(assignMachine(database, { ...wanted, newIdentifier: null }, actor)).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ identifier: 'app01.nyc', primaryRoleId: roleId('sto') });
  });
});

describe('a Proxmox node or TrueNAS system', () => {
  const assign = (id: string, code: string, newIdentifier: string | null) =>
    assignMachine(
      database,
      { ...seen(id), primaryRoleId: roleId(code), locationId: placeId('New York'), newIdentifier },
      actor,
    );
  const save = (id: string, changes: MachineUpdate['changes']) =>
    updateMachine(database, { ...seen(id), changes }, actor);

  it('is a machine of any kind with the main role pve or nas', () => {
    expect(read(add(node()))).toMatchObject({ kind: 'dedicated', identifier: 'pve01.nyc' });
    const virtual = { kind: 'vps', name: 'harbor', address: '203.0.113.11', identifier: 'pve02.nyc' } as const;
    expect(read(add(node(virtual)))).toMatchObject({ kind: 'vps', identifier: 'pve02.nyc' });
    const trueNas = { name: 'marble', address: '203.0.113.12', primaryRoleId: roleId('nas'), identifier: 'nas01.nyc' };
    expect(read(add(trueNas))).toMatchObject({ identifier: 'nas01.nyc', acceptsNewServices: false });
  });

  it('is no kind any more', () => {
    expect(addMachineSchema.safeParse(order()).success).toBe(true);
    for (const kind of ['proxmox_node', 'truenas', 'vm', 'lxc', 'other']) {
      expect(addMachineSchema.safeParse({ ...order(), kind }).success, kind).toBe(false);
    }
    expect(kindsToAdd.map((kind) => machineKindLabels[kind])).toEqual([
      'VPS',
      'Dedicated server',
      'SFTP storage',
      'Network device',
    ]);
    expect(updateMachineSchema.safeParse({ ...seen(add()), changes: { kind: 'proxmox_node' } }).success).toBe(false);
    const central = { name: 'atlas', locationId: placeId('New York'), identifier: 'mgt01.nyc' };
    expect(registerCentralMachineSchema.safeParse({ ...central, kind: 'vps' }).success).toBe(true);
    expect(registerCentralMachineSchema.safeParse({ ...central, kind: 'proxmox_node' }).success).toBe(false);
  });

  it('is made and unmade by changing the main role, which leaves the kind alone', () => {
    const id = add();
    expect(assign(id, 'pve', 'pve01.nyc')).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ kind: 'vps', primaryRoleId: roleId('pve'), identifier: 'pve01.nyc' });
    expect(save(id, { kind: 'dedicated' })).toEqual({ ok: true });
    expect(assign(id, 'app', 'app02.nyc')).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ kind: 'dedicated', primaryRoleId: roleId('app'), identifier: 'app02.nyc' });
  });

  it('never has them as an additional role, and one that was saved so can still be edited', () => {
    const id = add();
    const refusal = {
      ok: false,
      problem: "Proxmox and TrueNAS are a machine's whole operating system, so they can only be its main role",
    };
    expect(save(id, { additionalRoleCodes: ['prx', 'pve'] })).toEqual(refusal);
    expect(save(id, { additionalRoleCodes: ['nas'] })).toEqual(refusal);
    database
      .insert(machineRole)
      .values({ machineId: id, roleId: roleId('pve') })
      .run();
    expect(save(id, { purpose: 'Photo library' })).toEqual({ ok: true });
    expect(readDetails(database, id)).toMatchObject({ additionalRoleCodes: ['pve'], purpose: 'Photo library' });
    expect(save(id, { additionalRoleCodes: ['pve', 'prx'] })).toEqual(refusal);
    expect(save(id, { additionalRoleCodes: ['prx'] })).toEqual({ ok: true });
  });
});

describe('addresses', () => {
  it('have one primary address of each family and scope', () => {
    const id = add();
    const addTo = (address: string) => addAddress(database, { machineId: id, address, label: null }, origin);
    expect(addTo('203.0.113.20')).toMatchObject({ ok: true });
    expect(addTo('2001:db8::20')).toMatchObject({ ok: true });
    expect(addTo('2001:DB8:0::20')).toMatchObject({ ok: false });
    const primary = () =>
      addressesOf(id)
        .filter(({ isPrimary }) => isPrimary)
        .map(({ address }) => address)
        .sort();
    expect(primary()).toEqual(['2001:db8::20', '203.0.113.10']);
    const second = addressesOf(id).find(({ address }) => address === '203.0.113.20');
    expect(makeAddressPrimary(database, second?.id ?? '', actor)).toEqual({ ok: true });
    expect(primary()).toEqual(['2001:db8::20', '203.0.113.20']);
    expect(removeAddress(database, second?.id ?? '', actor)).toEqual({ ok: true });
    expect(primary()).toEqual(['2001:db8::20', '203.0.113.10']);
  });

  it('say what was added, for the screen that goes on with it', () => {
    const id = add();
    const added = addAddress(database, { machineId: id, address: '100.64.0.20', label: null }, origin);
    const addressId = addressesOf(id).find(({ address }) => address === '100.64.0.20')?.id;
    expect(added).toEqual({ ok: true, addressId, scope: 'tailnet', family: 'ipv4' });
  });

  it('that are no longer on the machine can be entered again', () => {
    const id = add();
    const before = new Date('2026-12-01T10:00:00Z');
    const wasSeen = { source: 'detected', firstSeenAt: before, lastSeenAt: before, label: 'Mail' } as const;
    database
      .update(machineAddress)
      .set({ ...wasSeen, status: 'missing' })
      .run();
    const enter = () => addAddress(database, { machineId: id, address: '203.0.113.10', label: null }, origin);
    expect(enter()).toMatchObject({ ok: true });
    const [address, ...others] = addressesOf(id);
    expect(others).toEqual([]);
    expect(address).toMatchObject({
      status: 'active',
      source: 'entered',
      isPrimary: true,
      label: 'Mail',
      lastSeenAt: null,
    });
    expect(address?.firstSeenAt.getTime()).toBeGreaterThan(before.getTime());
    expect(enter()).toEqual({ ok: false, problem: '203.0.113.10 is already on the list' });
  });

  it('that another machine has now cannot be entered again', () => {
    const id = add();
    database.update(machineAddress).set({ status: 'missing' }).run();
    add({ name: 'ember', identifier: 'app02.nyc' });
    const again = addAddress(database, { machineId: id, address: '203.0.113.10', label: null }, origin);
    expect(again).toEqual({ ok: false, problem: '203.0.113.10 already belongs to ember' });
  });

  it('that were found on the machine cannot be removed', () => {
    const id = add();
    const [address] = addressesOf(id);
    database.update(machineAddress).set({ source: 'detected' }).run();
    expect(removeAddress(database, address?.id ?? '', actor)).toMatchObject({ ok: false });
    database.update(machineAddress).set({ source: 'entered' }).run();
    expect(removeAddress(database, address?.id ?? '', actor)).toEqual({ ok: true });
  });
});
