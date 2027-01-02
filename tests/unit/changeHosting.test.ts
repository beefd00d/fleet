import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  dnsRecord,
  domain,
  event,
  job,
  location,
  machine,
  machineAddress,
  role,
} from '../../src/server/database/schema';
import { addAddress, listPrivateOwners } from '../../src/server/machines/addresses';
import { addMachine } from '../../src/server/machines/addMachine';
import { changeHosting } from '../../src/server/machines/changeHosting';
import { updateMachine } from '../../src/server/machines/changeMachine';
import { readMachine } from '../../src/server/machines/readMachine';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { addMachineSchema, changeHostingSchema, kindsToAdd, machineKinds, type HostingChange } from '../../src/shared';
import { createDatabase, exampleSeedDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
let database: Database;

const roleId = (code: string) => database.select().from(role).where(eq(role.code, code)).get()?.id ?? '';
const placeId = (city: string) => database.select().from(location).where(eq(location.city, city)).get()?.id ?? '';
function add(values: Record<string, unknown> = {}) {
  const input = addMachineSchema.parse({
    hosting: 'provider',
    kind: 'vps',
    alwaysOn: true,
    address: '203.0.113.10',
    primaryRoleId: roleId('app'),
    locationId: placeId('New York'),
    name: 'copper',
    identifier: 'app01.nyc',
    ...values,
  });
  const result = addMachine(database, input, { actor, detectedLocation: 'Newark, US', detectedLocationSource: null });
  if (!result.ok) throw new Error(result.problem);
  return result.machineId;
}
const addAtHome = (values: Record<string, unknown> = {}) =>
  add({ hosting: 'home', kind: 'dedicated', address: '192.168.1.5', ...values });
const read = (id: string) => {
  const found = database.select().from(machine).where(eq(machine.id, id)).get();
  if (!found) throw new Error('No machine');
  return found;
};
const page = (id: string) => readMachine(database, id);
const scopes = (machineId: string) =>
  Object.fromEntries(
    database
      .select()
      .from(machineAddress)
      .where(eq(machineAddress.machineId, machineId))
      .all()
      .map(({ address, scope }) => [address, scope]),
  );
const change = (id: string, values: Partial<HostingChange> = {}) => {
  const { hosting, kind, locationId, updatedAt } = read(id);
  const next = hosting === 'home' ? 'provider' : 'home';
  const input = {
    machineId: id,
    seenUpdatedAt: updatedAt.getTime(),
    hosting: next,
    kind: kind === 'vps' ? 'dedicated' : kind,
    locationId,
    newIdentifier: null,
    ...values,
  };
  return changeHosting(database, changeHostingSchema.parse(input), actor);
};
const refusal = (text: string) => ({ ok: false, problem: expect.stringContaining(text) as string });
const addTyped = (machineId: string, address: string) =>
  addAddress(
    database,
    { machineId, address, label: null },
    { actor, detectedLocation: null, detectedLocationSource: null },
  );

beforeEach(async () => {
  onTestFinished(() => void vi.unstubAllEnvs());
  database = await createDatabase();
  seedDatabase(database, exampleSeedDirectory);
});

describe('correcting whether a machine is rented or at home', () => {
  it('makes a rented VPS a server at home, with everything that follows from it', () => {
    const id = add();
    expect(addTyped(id, '192.168.1.5')).toMatchObject({ ok: true });
    expect(page(id)?.hostingProblem).toBeNull();
    expect(change(id, { locationId: placeId('London'), newIdentifier: 'app01.lon' })).toEqual({ ok: true });
    expect(read(id)).toMatchObject({
      hosting: 'home',
      kind: 'dedicated',
      identifier: 'app01.lon',
      lifecycle: 'draft',
      detectedLocation: null,
      detectedLocationSource: null,
      locationId: placeId('London'),
    });
    expect(scopes(id)).toEqual({ '203.0.113.10': 'public', '192.168.1.5': 'lan' });
    const events = database.select().from(event).where(eq(event.type, 'machine_changed')).all();
    expect(events.map(({ message }) => message)).toEqual([
      'Hosting: Rented → At home\nKind: VPS → Dedicated server\nLocation: New York → London\nIdentifier: app01.nyc → app01.lon',
    ]);
  });

  it('keeps the identifier and the location when the owner does', () => {
    const id = add({ kind: 'dedicated' });
    expect(change(id)).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ hosting: 'home', identifier: 'app01.nyc' });
  });

  it('makes a server at home a rented one only with a public address', () => {
    const id = addAtHome();
    expect(change(id)).toEqual(refusal('First add its public address'));
    expect(addTyped(id, '203.0.113.10')).toMatchObject({ ok: true });
    expect(change(id, { kind: 'vps' })).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ hosting: 'provider', kind: 'vps', isHomeGateway: false });
    expect(scopes(id)).toEqual({ '203.0.113.10': 'public', '192.168.1.5': 'private' });
  });

  it('corrects what Fleet never sets up, too', () => {
    const device = {
      kind: 'network_device',
      hosting: 'provider',
      address: '192.168.1.1',
      productName: null,
      notes: null,
    };
    const input = addMachineSchema.parse({ ...device, name: 'silver', locationId: placeId('New York') });
    const result = addMachine(database, input, { actor, detectedLocation: null, detectedLocationSource: null });
    if (!result.ok) throw new Error(result.problem);
    expect(change(result.machineId)).toEqual({ ok: true });
    expect(read(result.machineId)).toMatchObject({ hosting: 'home', kind: 'network_device', lifecycle: 'active' });
    expect(scopes(result.machineId)).toEqual({ '192.168.1.1': 'lan' });
  });

  it('refuses a kind that cannot be there, and one that is something else', () => {
    const id = add();
    expect(change(id, { kind: 'vps' })).toEqual(refusal('VPS does not fit'));
    expect(change(id, { kind: 'network_device' })).toEqual(refusal('does not fit'));
    expect(read(id)).toMatchObject({ hosting: 'provider', kind: 'vps' });
  });

  it('changes nothing when the new identifier is refused, and refuses one without another location', () => {
    const id = add();
    expect(change(id, { locationId: placeId('London'), newIdentifier: 'app01.nyc' })).toMatchObject({ ok: true });
    const other = add({ name: 'amber', identifier: 'app02.nyc', address: '203.0.113.11' });
    expect(change(other, { locationId: placeId('London'), newIdentifier: 'dbs01.lon' })).toEqual(
      refusal('does not fit the role'),
    );
    expect(change(other, { newIdentifier: 'app05.nyc' })).toEqual(refusal('only together with the location'));
    expect(read(other)).toMatchObject({ hosting: 'provider', kind: 'vps', identifier: 'app02.nyc' });
  });

  it('refuses the place that it has, and a page that is old', () => {
    const id = add({ kind: 'dedicated' });
    expect(change(id, { hosting: 'provider' })).toEqual(refusal('already rented'));
    expect(change(id, { seenUpdatedAt: 1 })).toEqual(refusal('changed after you opened the page'));
  });

  describe('once Fleet has done something with it', () => {
    const cases: [string, (machineId: string) => void, string][] = [
      [
        'a job',
        (machineId) => database.insert(job).values({ type: 'read_host_key', machineId }).run(),
        'already worked',
      ],
      [
        'names in DNS',
        (machineId) => {
          const values = { name: 'example.dev', provider: 'porkbun' };
          const { id: domainId } = database.insert(domain).values(values).returning().get();
          const record = { domainId, machineId, type: 'A', name: 'copper', content: '203.0.113.10' };
          database
            .insert(dnsRecord)
            .values({ ...record, owner: 'fleet', addressMode: 'primary', purpose: 'machine_name' })
            .run();
        },
        'already created DNS names',
      ],
      ['an address on the tailnet', (machineId) => addTyped(machineId, '100.64.0.9'), 'already on your tailnet'],
      [
        'a failed setup',
        (id) => database.update(machine).set({ lifecycle: 'failed' }).where(eq(machine.id, id)).run(),
        'already worked',
      ],
      [
        'Fleet on it',
        (id) => database.update(machine).set({ isCentral: true }).where(eq(machine.id, id)).run(),
        'This is the Fleet host',
      ],
    ];
    it.each(cases)('refuses it after %s, and says what to do', (_, prepare, problem) => {
      const id = add();
      prepare(id);
      expect(change(id)).toEqual(refusal(problem));
      expect(page(id)?.hostingProblem).toContain(problem);
      expect(read(id).hosting).toBe('provider');
    });

    it('refuses an order', () => {
      const id = add({ address: null });
      expect(change(id)).toEqual(refusal('Cancel it, then add the machine at home'));
    });
  });
});

describe('the answers to "What is it?" on the page of a machine', () => {
  const updateKind = (id: string, kind: (typeof machineKinds)[number]) =>
    updateMachine(database, { machineId: id, seenUpdatedAt: read(id).updatedAt.getTime(), changes: { kind } }, actor)
      .ok;

  it.each([
    ['a rented draft', () => add(), ['vps', 'dedicated', 'network_device']],
    ['an order', () => add({ address: null }), ['vps', 'dedicated']],
    ['a server at home', () => addAtHome(), ['dedicated', 'network_device']],
    ['a storage server', () => add({ primaryRoleId: roleId('sto'), identifier: 'sto01.nyc' }), [...kindsToAdd]],
    [
      'a Proxmox node',
      () => add({ kind: 'dedicated', primaryRoleId: roleId('pve'), identifier: 'pve01.nyc' }),
      ['vps', 'dedicated'],
    ],
  ] as const)('are for %s exactly those that the server accepts', (_, addOne, expected) => {
    const id = addOne();
    expect(page(id)?.possibleKinds).toEqual(expected);
    const before = read(id);
    for (const kind of kindsToAdd) {
      expect([kind, updateKind(id, kind)]).toEqual([kind, (expected as readonly string[]).includes(kind)]);
      database.update(machine).set(before).where(eq(machine.id, id)).run();
    }
  });
});

describe('the same private address on two machines', () => {
  it('names the others, and is no refusal', () => {
    const first = addAtHome();
    expect(listPrivateOwners(database, '192.168.1.5', null)).toEqual(['copper']);
    expect(listPrivateOwners(database, '192.168.1.5', first)).toEqual([]);
    expect(listPrivateOwners(database, '192.168.1.6', null)).toEqual([]);
    addAtHome({ name: 'amber', identifier: 'app02.nyc' });
    expect(listPrivateOwners(database, '192.168.1.5', null)).toEqual(['amber', 'copper']);
    database.update(machineAddress).set({ status: 'missing' }).where(eq(machineAddress.machineId, first)).run();
    expect(listPrivateOwners(database, '192.168.1.5', null)).toEqual(['amber']);
  });

  it('says nothing about a public one, which is refused', () => {
    add();
    expect(listPrivateOwners(database, '203.0.113.10', null)).toEqual([]);
    expect(() => add({ name: 'amber', identifier: 'app02.nyc' })).toThrow('already belongs to copper');
  });
});
