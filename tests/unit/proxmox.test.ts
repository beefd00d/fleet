import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, machine, machineAddress } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { addAddress } from '../../src/server/machines/addresses';
import { listMachines } from '../../src/server/machines/listMachines';
import { readMachine } from '../../src/server/machines/readMachine';
import { readProxmoxFacts } from '../../src/server/machines/proxmoxFacts';
import { createDatabase, prepareMachines } from '../testDatabase';

const gigabyte = 1024 ** 3;
const publicAddress = '93.184.215.14';

let database: Database;
let nodeId: string;
let addMachine: ReturnType<typeof prepareMachines>['addMachine'];
let applications: ReturnType<typeof prepareMachines>['applications'];
beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev');
  database = await createDatabase();
  const prepared = prepareMachines(database);
  ({ addMachine, applications } = prepared);
  nodeId = prepared.addNode({ name: 'atlas', hosting: 'provider' }).id;
});

const known = (value: unknown) => ({ status: 'known', value });
const web = {
  id: 101,
  kind: 'lxc',
  name: 'web',
  state: 'running',
  is_template: false,
  cores: null,
  memory_bytes: gigabyte / 4,
  disks: [{ name: 'rootfs', size_bytes: gigabyte }],
  networks: [
    {
      name: 'net0',
      bridge: 'vmbr1',
      complete_families: ['ipv4', 'ipv6'],
      addresses: [{ address: '10.10.10.10', family: 'ipv4', prefix_length: 24, scope: 'private' }],
    },
  ],
};
const databaseServer = {
  ...web,
  id: 102,
  kind: 'vm',
  name: 'Database.Server',
  state: 'stopped',
  cores: 4,
  networks: [
    {
      name: 'net0',
      bridge: 'vmbr0',
      complete_families: ['ipv4', 'ipv6'],
      addresses: [{ address: publicAddress, family: 'ipv4', prefix_length: 24, scope: 'public' }],
    },
  ],
};

function detect(guests: unknown, { version = '9.3.1', seenAt = new Date() } = {}) {
  const proxmox = {
    node: known({ name: 'atlas', version, in_cluster: false }),
    storage: known([
      { name: 'local', type: 'dir', enabled: true, active: true, size_bytes: 80 * gigabyte, used_bytes: 6 * gigabyte },
      { name: 'nas', type: 'nfs', enabled: true, active: false, size_bytes: null, used_bytes: null },
    ]),
    guests,
  };
  const result = applyDetection(database, {
    machineId: nodeId,
    audit: { schema_version: 1, sections: { proxmox } },
    seenAt,
  });
  if (!result.ok) throw new Error(result.problem);
  return result;
}
const listGuests = () =>
  database.select().from(machine).where(eq(machine.parentId, nodeId)).orderBy(machine.providerLabel).all();
const addressesOf = (id: string) =>
  database.select().from(machineAddress).where(eq(machineAddress.machineId, id)).all();

describe('the guests of a Proxmox node', () => {
  it('become machines that Fleet only shows, once each, and stay out of the dashboard', () => {
    detect(known([web, databaseServer]));
    detect(known([web, databaseServer]));
    const guests = listGuests();
    expect(guests).toMatchObject([
      {
        providerLabel: 'Database.Server',
        kind: 'vm',
        name: null,
        lifecycle: 'unassigned',
        manageLevel: 'record',
        threads: 4,
      },
      { providerLabel: 'web', kind: 'lxc', threads: null, ramMb: 256, diskTotalGb: 1, virtualization: 'lxc' },
    ]);
    expect(guests.map(({ id }) => addressesOf(id).map(({ address }) => address))).toEqual([
      [publicAddress],
      ['10.10.10.10'],
    ]);
    expect(listMachines(database).map(({ name }) => name)).toEqual(['atlas']);
    expect(readProxmoxFacts(database, nodeId)).toMatchObject({
      version: '9.3.1',
      storage: [
        { name: 'local', sizeGb: 80, usedGb: 6 },
        { name: 'nas', isActive: false, sizeGb: null },
      ],
      guests: [{ id: 101, state: 'running', bridges: ['vmbr1'] }, { id: 102 }],
    });
  });

  it('stay as machines after they are gone from the node, unless only their list could not be read in full', () => {
    detect(known([web, databaseServer]));
    detect({ status: 'partial', value: [web], problems: ['guest 102: unreadable'] });
    expect(readProxmoxFacts(database, nodeId)?.guests).toHaveLength(2);
    detect({ status: 'unknown', reason: 'timed out' });
    expect(readProxmoxFacts(database, nodeId)?.guests).toHaveLength(2);
    expect(detect(known([web]), { version: '9.4.1' }).changes).toEqual([
      'Proxmox VE: 9.3.1 → 9.4.1',
      'No longer on the node: VM 102 (Database.Server)',
    ]);
    expect(readProxmoxFacts(database, nodeId)?.guests).toMatchObject([
      { id: 101, isGone: false },
      { id: 102, isGone: true },
    ]);
    expect(detect(known([web]), { version: '9.4.1' }).changes).toEqual([]);
    expect(listGuests()).toHaveLength(2);
    expect(database.select().from(event).all().at(-1)?.message).toContain('No longer on the node');
  });

  it('take over an address that the owner entered on the node, and none of another machine', () => {
    const enter = (machineId: string) =>
      addAddress(
        database,
        { machineId, address: publicAddress, label: null },
        { actor: 'owner@example.dev', detectedLocation: null },
      );
    expect(enter(nodeId)).toEqual({ ok: true });
    expect(detect(known([databaseServer])).problems).toEqual([]);
    expect(addressesOf(nodeId)).toEqual([]);

    database.delete(machineAddress).run();
    const other = addMachine({ name: 'copper', kind: 'dedicated' }).id;
    enter(other);
    expect(detect(known([databaseServer])).problems[0]).toContain('belongs to copper');
    expect(addressesOf(other)).toHaveLength(1);
    expect(listGuests().flatMap(({ id }) => addressesOf(id))).toEqual([]);
  });

  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

  it('give their address to the guest that takes their place', () => {
    detect(known([databaseServer]), { seenAt: daysAgo(1) });
    const successor = { ...databaseServer, id: 105, name: 'successor' };
    expect(detect(known([successor])).problems).toEqual([]);
    const [old, next] = listGuests();
    expect(addressesOf(old?.id ?? '')).toMatchObject([{ status: 'missing' }]);
    expect(addressesOf(next?.id ?? '')).toMatchObject([{ address: publicAddress, status: 'active' }]);
  });

  it('are the machines that the owner has added already, which the node changes in nothing', () => {
    const added = addMachine({ name: 'copper', lifecycle: 'active', threads: 8 }).id;
    addAddress(
      database,
      { machineId: added, address: publicAddress, label: null },
      { actor: 'owner@example.dev', detectedLocation: null },
    );
    detect(known([databaseServer]));
    detect(known([databaseServer]));
    expect(listGuests()).toEqual([]);
    expect(database.select().from(machine).where(eq(machine.id, added)).get()).toMatchObject({
      kind: 'vps',
      threads: 8,
      providerLabel: null,
    });
    expect(readMachine(database, nodeId)?.children).toMatchObject([{ id: added, addresses: [publicAddress] }]);
    detect(known([]));
    expect(addressesOf(added)).toMatchObject([{ status: 'active' }]);

    // Restored from a backup under another number, while an unrelated one gets the old number.
    const other = { ...databaseServer, name: 'other', networks: [] };
    detect(known([{ ...databaseServer, id: 105 }]));
    detect(known([other, { ...databaseServer, id: 105 }]));
    expect(listGuests()).toMatchObject([{ providerLabel: 'other' }]);
    expect(readProxmoxFacts(database, nodeId)?.guests.find(({ id }) => id === 105)?.machineId).toBe(added);
  });

  it('keep an address that could not be read, and the label of the owner', () => {
    detect(known([web]));
    const [guest] = listGuests();
    database
      .update(machine)
      .set({ providerLabel: 'Shop' })
      .where(eq(machine.id, guest?.id ?? ''))
      .run();
    const unread = {
      ...web,
      name: 'web2',
      networks: [{ name: 'net0', bridge: 'vmbr1', complete_families: [], addresses: [] }],
    };
    detect(known([unread]));
    expect(listGuests()).toMatchObject([{ providerLabel: 'Shop' }]);
    expect(addressesOf(guest?.id ?? '')).toMatchObject([{ status: 'active' }]);
  });

  it('lose an old fixed address while the other family is automatic', () => {
    const [network] = databaseServer.networks;
    const withAddress = (address: string) => ({
      ...databaseServer,
      networks: [
        {
          ...network,
          complete_families: ['ipv4'],
          addresses: [{ address, family: 'ipv4', prefix_length: 24, scope: 'public' }],
        },
      ],
    });
    detect(known([withAddress('93.184.215.14')]));
    detect(known([withAddress('93.184.215.15')]));
    expect(addressesOf(listGuests()[0]?.id ?? '')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ address: '93.184.215.14', status: 'missing', isPrimary: false }),
        expect.objectContaining({ address: '93.184.215.15', status: 'active', isPrimary: true }),
      ]),
    );
  });

  it('are named in an event when their number comes back', () => {
    detect(known([web]));
    detect(known([]));
    expect(detect(known([{ ...web, name: 'shop' }])).changes).toEqual(['New on the node: container 101 (shop)']);
    expect(listGuests()).toMatchObject([{ providerLabel: 'shop' }]);
  });
});

describe('a machine whose main role does not fit its system', () => {
  it('gets a note, keeps the rest of the detection, and has no guests before its role is Proxmox node', () => {
    database.update(machine).set({ primaryRoleId: applications.id }).where(eq(machine.id, nodeId)).run();
    expect(detect(known([web])).changes).toEqual([]);
    expect(listGuests()).toEqual([]);
    expect(readProxmoxFacts(database, nodeId)).toMatchObject({ version: '9.3.1', guests: [] });
    expect(readMachine(database, nodeId)?.roleNote).toContain('Proxmox runs on this machine');
  });

  it('gets a note when Proxmox is not there', () => {
    expect(readMachine(database, nodeId)?.roleNote).toBeNull();
    database.update(machine).set({ specsSource: 'detected', specsDetectedAt: new Date() }).run();
    expect(readMachine(database, nodeId)?.roleNote).toContain('has not found Proxmox');
    detect(known([]));
    expect(readMachine(database, nodeId)?.roleNote).toBeNull();
  });
});
