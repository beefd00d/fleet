import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, location, machine, machineAddress, role } from '../../src/server/database/schema';
import { findHomeLocation } from '../../src/server/locations/locations';
import { addAddress, findAddressProblem } from '../../src/server/machines/addresses';
import { addMachine } from '../../src/server/machines/addMachine';
import { assignMachine, updateMachine } from '../../src/server/machines/changeMachine';
import { readDetails } from '../../src/server/machines/readMachine';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { listReservedNames, saveReservedNames } from '../../src/server/setup/reservedNames';
import {
  addMachineSchema,
  describeHosting,
  findKindProblem,
  findSetupExclusion,
  hasField,
  listKinds,
  machineDetailFields,
  needsPublicAddress,
  type DetailField,
  type MachineUpdate,
} from '../../src/shared';
import { createDatabase, exampleSeedDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
const origin = { actor, detectedLocation: null, detectedLocationSource: null };
const allFields = Object.keys(machineDetailFields.shape) as DetailField[];
const hiddenFields = (kind: Parameters<typeof hasField>[1]['kind'], hosting: 'home' | 'provider') =>
  allFields.filter((field) => !hasField(field, { kind, hosting }));

describe('the rules for each kind and place', () => {
  it('offer a VPS only where it is rented, and only a server for the central machine', () => {
    expect(listKinds({ hosting: 'provider' })).toEqual(['vps', 'dedicated', 'sftp', 'network_device']);
    expect(listKinds({ hosting: 'home' })).toEqual(['dedicated', 'sftp', 'network_device']);
    expect(listKinds({ hosting: 'provider', isCentral: true })).toEqual(['vps', 'dedicated']);
    expect(findKindProblem({ kind: 'vps', hosting: 'home' })).toBe('A VPS is always rented, so it cannot be at home');
  });

  it('ask a public address only of a rented server', () => {
    expect(needsPublicAddress({ kind: 'vps', hosting: 'provider' })).toBe(true);
    expect(needsPublicAddress({ kind: 'dedicated', hosting: 'provider' })).toBe(true);
    expect(needsPublicAddress({ kind: 'dedicated', hosting: 'home' })).toBe(false);
    expect(needsPublicAddress({ kind: 'network_device', hosting: 'provider' })).toBe(false);
    expect(needsPublicAddress({ kind: 'sftp', hosting: 'provider' })).toBe(false);
  });

  it('leave out the fields that mean nothing', () => {
    const forServers = [
      'additionalRoleCodes',
      'isHomeGateway',
      'acceptsNewServices',
      'placementNotes',
      'consoleUrl',
      'networkGbps',
      'trafficUnmetered',
      'trafficAllowanceTb',
      'trafficResetDay',
      'trafficCounting',
    ];
    expect(hiddenFields('dedicated', 'home')).toEqual([]);
    expect(hiddenFields('dedicated', 'provider')).toEqual(['isHomeGateway']);
    expect(hiddenFields('network_device', 'home').sort()).toEqual([...forServers].sort());
    expect(hiddenFields('sftp', 'provider').sort()).toEqual([...forServers, 'alwaysOn'].sort());
  });

  it('say what Fleet never sets up', () => {
    expect(findSetupExclusion('network_device', null)).toMatch(/never sets up or changes a network device/);
    expect(findSetupExclusion('sftp', 'sto')).toMatch(/only a login/);
    expect(findSetupExclusion('dedicated', 'nas')).toMatch(/only with a temporary key/);
    expect(findSetupExclusion('dedicated', 'app')).toBeNull();
    expect(findSetupExclusion('vps', 'pve')).toBeNull();
  });

  it('call nothing rented that nobody pays for', () => {
    expect(describeHosting({ kind: 'vps', hosting: 'provider' })).toBe('Rented');
    expect(describeHosting({ kind: 'network_device', hosting: 'provider' })).toBe('Not at home');
    expect(describeHosting({ kind: 'network_device', hosting: 'home' })).toBe('At home');
  });
});

describe('a machine that is not a rented server', () => {
  let database: Database;
  beforeEach(async () => {
    database = await createDatabase();
    seedDatabase(database, exampleSeedDirectory);
  });

  const roleId = (code: string) => database.select().from(role).where(eq(role.code, code)).get()?.id ?? '';
  const placeId = (city: string) => database.select().from(location).where(eq(location.city, city)).get()?.id ?? '';
  const read = (id: string) => {
    const found = database.select().from(machine).where(eq(machine.id, id)).get();
    if (!found) throw new Error('No machine');
    return found;
  };
  const seen = (id: string) => ({ machineId: id, seenUpdatedAt: read(id).updatedAt.getTime() });
  const addressesOf = (id: string) =>
    database.select().from(machineAddress).where(eq(machineAddress.machineId, id)).all();
  const save = (id: string, changes: MachineUpdate['changes']) =>
    updateMachine(database, { ...seen(id), changes }, actor);

  const homeServer = () => ({
    kind: 'dedicated' as const,
    hosting: 'home' as const,
    address: null as string | null,
    alwaysOn: true,
    primaryRoleId: roleId('app'),
    locationId: placeId('New York'),
    name: 'harbor',
    identifier: 'app01.nyc',
  });
  const storage = () => ({
    kind: 'sftp' as const,
    hosting: 'provider' as const,
    locationId: placeId('New York'),
    name: 'marble',
    identifier: 'sto01.nyc',
    providerName: 'Example Hosting',
    priceCents: 4800,
    termMonths: 12,
    renewalDate: '2027-03-01',
    notes: 'Copies of photos',
  });
  const device = () => ({
    kind: 'network_device' as const,
    hosting: 'home' as const,
    locationId: placeId('New York'),
    name: 'copper',
    address: '192.168.1.1',
    productName: 'Example Router 5',
    notes: null,
  });
  /** Through the schema, as the server function does. */
  const tryToAdd = (input: unknown) => addMachine(database, addMachineSchema.parse(input), origin);
  const add = (input: unknown) => {
    const result = tryToAdd(input);
    if (!result.ok) throw new Error(result.problem);
    return result.machineId;
  };
  const putOnTailnet = (id: string) => {
    const now = new Date();
    database
      .insert(machineAddress)
      .values({
        machineId: id,
        address: '100.64.0.7',
        family: 'ipv4',
        scope: 'tailnet',
        source: 'detected',
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .run();
  };

  it('is accepted only with the fields of its kind', () => {
    for (const input of [homeServer(), storage(), device()]) {
      expect(addMachineSchema.safeParse(input).success, input.kind).toBe(true);
    }
    const refused = [
      { ...homeServer(), kind: 'vps' },
      { ...homeServer(), priceCents: 100 },
      { ...storage(), address: '203.0.113.10' },
      { ...storage(), primaryRoleId: roleId('app') },
      { ...storage(), alwaysOn: true },
      { ...device(), address: null },
      { ...device(), primaryRoleId: roleId('app') },
      { ...device(), identifier: 'app01.nyc' },
      { ...device(), priceCents: 100 },
    ];
    for (const input of refused) expect(addMachineSchema.safeParse(input).success, JSON.stringify(input)).toBe(false);
  });

  it('is a draft when it is a server at home, with or without a private address', () => {
    const withAddress = add({ ...homeServer(), address: '192.168.1.20', alwaysOn: false });
    expect(read(withAddress)).toMatchObject({ hosting: 'home', lifecycle: 'draft', alwaysOn: false });
    expect(addressesOf(withAddress)).toMatchObject([{ address: '192.168.1.20', scope: 'lan', isPrimary: true }]);
    const without = add({ ...homeServer(), name: 'storm', identifier: 'app02.nyc' });
    expect(read(without)).toMatchObject({ lifecycle: 'draft', providerLabel: null });
    expect(addressesOf(without)).toEqual([]);
    expect(
      findAddressProblem(database, '10.0.0.5', {
        mustBePublic: needsPublicAddress({ kind: 'vps', hosting: 'provider' }),
      }),
    ).not.toBeNull();
  });

  it('has the storage role and nothing left to set up when it is SFTP storage', () => {
    const id = add(storage());
    expect(read(id)).toMatchObject({ lifecycle: 'active', primaryRoleId: roleId('sto'), identifier: 'sto01.nyc' });
    expect(readDetails(database, id)).toMatchObject({
      providerName: 'Example Hosting',
      priceCents: 4800,
      termMonths: 12,
      renewalDate: '2027-03-01',
      notes: 'Copies of photos',
    });
    expect(tryToAdd({ ...storage(), name: 'storm', identifier: 'app02.nyc' })).toMatchObject({ ok: false });
  });

  it('has no role and no identifier when it is a network device', () => {
    const id = add(device());
    expect(read(id)).toMatchObject({
      lifecycle: 'active',
      primaryRoleId: null,
      identifier: null,
      sequence: null,
      productName: 'Example Router 5',
    });
    expect(addressesOf(id)).toMatchObject([{ address: '192.168.1.1', scope: 'lan' }]);
    const elsewhere = { ...device(), hosting: 'provider', name: 'storm', address: '10.0.0.1' };
    expect(read(add(elsewhere))).toMatchObject({ hosting: 'provider', lifecycle: 'active' });
    const messages = database.select().from(event).where(eq(event.machineId, id)).all();
    expect(messages).toMatchObject([{ message: 'Added as copper with the address 192.168.1.1' }]);
  });

  it('can have a reserved name, because at home there is nothing to order', () => {
    saveReservedNames(database, { text: 'harbor\ncopper', seen: '' }, actor);
    expect(tryToAdd(homeServer())).toMatchObject({ ok: false });
    expect(tryToAdd({ ...homeServer(), usesReservedName: true })).toMatchObject({ ok: true });
    expect(tryToAdd({ ...device(), usesReservedName: true })).toMatchObject({ ok: true });
    expect(listReservedNames(database)).toEqual([]);
  });

  it('gives its place to the next one at home', () => {
    expect(findHomeLocation(database)).toBeNull();
    add(storage());
    expect(findHomeLocation(database)).toBeNull();
    add({ ...device(), locationId: placeId('London') });
    expect(findHomeLocation(database)?.city).toBe('London');
  });

  it('refuses a change of a field that means nothing for it', () => {
    const storageId = add(storage());
    expect(save(storageId, { networkGbps: 1 })).toMatchObject({ ok: false });
    expect(save(storageId, { alwaysOn: false })).toMatchObject({ ok: false });
    expect(save(storageId, { priceCents: 5000 })).toEqual({ ok: true });
    const deviceId = add(device());
    expect(save(deviceId, { acceptsNewServices: true })).toMatchObject({ ok: false });
    expect(save(deviceId, { alwaysOn: false, notes: 'Settings are in the safe' })).toEqual({ ok: true });
  });

  it('is the home gateway only when it is always on, on the tailnet, and the only one of its home', () => {
    const first = add(homeServer());
    const second = add({ ...homeServer(), name: 'storm', identifier: 'app02.nyc' });
    expect(save(first, { isHomeGateway: true })).toEqual({
      ok: false,
      problem: 'The home gateway must be on your tailnet. Let this machine join it first',
    });
    putOnTailnet(first);
    putOnTailnet(second);
    expect(save(first, { isHomeGateway: true, alwaysOn: false })).toMatchObject({ ok: false });
    expect(save(first, { isHomeGateway: true })).toEqual({ ok: true });
    expect(save(first, { alwaysOn: false })).toEqual({
      ok: false,
      problem: 'The home gateway must be a machine that is always on',
    });
    expect(save(second, { isHomeGateway: true })).toEqual({
      ok: false,
      problem: 'harbor is the home gateway at this location. Turn that off there first',
    });
    // Another city is another home, with a gateway of its own.
    const abroad = add({ ...homeServer(), name: 'reef', identifier: 'app01.lon', locationId: placeId('London') });
    putOnTailnet(abroad);
    expect(save(abroad, { isHomeGateway: true })).toEqual({ ok: true });
    expect(save(first, { kind: 'network_device' })).toMatchObject({ ok: false });
    const rented = { ...homeServer(), hosting: 'provider', address: '203.0.113.10' };
    expect(save(add({ ...rented, name: 'atlas', identifier: 'app03.nyc' }), { isHomeGateway: true })).toMatchObject({
      ok: false,
    });
  });

  it('changes its kind only to what it can be', () => {
    const home = add(homeServer());
    expect(save(home, { kind: 'vps' })).toMatchObject({ ok: false });
    expect(save(home, { kind: 'sftp' })).toMatchObject({ ok: false });
    expect(save(home, { kind: 'network_device' })).toEqual({ ok: true });
    expect(read(home)).toMatchObject({ lifecycle: 'active', identifier: 'app01.nyc' });
    expect(save(home, { kind: 'dedicated' })).toEqual({ ok: true });
    expect(read(home).lifecycle).toBe('draft');
    expect(save(add(device()), { kind: 'dedicated' })).toMatchObject({ ok: false });
    const ordered = add({ ...homeServer(), hosting: 'provider', name: 'storm', identifier: 'app02.nyc' });
    expect(save(ordered, { kind: 'network_device' })).toMatchObject({ ok: false });
  });

  it('moves without a role when it has none, and never gets another one', () => {
    const id = add(device());
    const move = { ...seen(id), primaryRoleId: null, locationId: placeId('London'), newIdentifier: null };
    expect(assignMachine(database, { ...move, primaryRoleId: roleId('app') }, actor)).toMatchObject({ ok: false });
    expect(assignMachine(database, { ...move, newIdentifier: 'app01.lon' }, actor)).toMatchObject({ ok: false });
    expect(assignMachine(database, move, actor)).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ locationId: placeId('London'), primaryRoleId: null });

    const storageId = add(storage());
    const change = { ...seen(storageId), locationId: placeId('London'), newIdentifier: 'sto01.lon' };
    expect(
      assignMachine(database, { ...change, primaryRoleId: roleId('app'), newIdentifier: 'app01.lon' }, actor),
    ).toMatchObject({ ok: false });
    expect(assignMachine(database, { ...change, primaryRoleId: null }, actor)).toMatchObject({ ok: false });
    expect(assignMachine(database, { ...change, primaryRoleId: roleId('sto') }, actor)).toEqual({ ok: true });
  });

  it('keeps no hidden flag, and can get the storage role when it was saved with another one', () => {
    const id = add({ ...homeServer(), alwaysOn: false });
    database.update(machine).set({ kind: 'sftp', lifecycle: 'active' }).where(eq(machine.id, id)).run();
    expect(read(id)).toMatchObject({ alwaysOn: false, acceptsNewServices: true });
    expect(save(id, { purpose: 'Backups' })).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ alwaysOn: true, acceptsNewServices: false });
    const assign = (code: string, newIdentifier: string) =>
      assignMachine(
        database,
        { ...seen(id), locationId: placeId('New York'), primaryRoleId: roleId(code), newIdentifier },
        actor,
      );
    expect(assign('prx', 'prx01.nyc')).toMatchObject({ ok: false });
    expect(assign('sto', 'sto01.nyc')).toEqual({ ok: true });
  });

  it('becomes TrueNAS after a failed setup, and not during one', () => {
    const id = add(homeServer());
    const assign = () =>
      assignMachine(
        database,
        { ...seen(id), locationId: placeId('New York'), primaryRoleId: roleId('nas'), newIdentifier: 'nas01.nyc' },
        actor,
      );
    database.update(machine).set({ lifecycle: 'bootstrapping' }).where(eq(machine.id, id)).run();
    expect(assign()).toMatchObject({ ok: false });
    database.update(machine).set({ lifecycle: 'failed' }).where(eq(machine.id, id)).run();
    expect(assign()).toEqual({ ok: true });
    expect(read(id).lifecycle).toBe('active');
  });

  it('has nothing left to set up as soon as its main role is TrueNAS', () => {
    const id = add(homeServer());
    const place = { locationId: placeId('New York') };
    const assign = (code: string, newIdentifier: string) =>
      assignMachine(database, { ...seen(id), ...place, primaryRoleId: roleId(code), newIdentifier }, actor);
    expect(assign('nas', 'nas01.nyc')).toEqual({ ok: true });
    expect(read(id).lifecycle).toBe('active');
    expect(assign('app', 'app02.nyc')).toEqual({ ok: true });
    expect(read(id).lifecycle).toBe('draft');

    const ordered = { ...homeServer(), hosting: 'provider', primaryRoleId: roleId('nas'), name: 'storm' };
    const orderId = add({ ...ordered, identifier: 'nas02.nyc' });
    expect(read(orderId).lifecycle).toBe('awaiting_ip');
    const address = { machineId: orderId, address: '203.0.113.12', label: null };
    expect(addAddress(database, address, origin)).toMatchObject({ ok: true });
    expect(read(orderId).lifecycle).toBe('active');
  });
});
