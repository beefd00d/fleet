import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, guest, machine } from '../../src/server/database/schema';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { addAddress } from '../../src/server/machines/addresses';
import { listMachines } from '../../src/server/machines/listMachines';
import { listGuests, readProxmoxFacts } from '../../src/server/machines/proxmoxFacts';
import { readMachine } from '../../src/server/machines/readMachine';
import { createDatabase, prepareMachines } from '../testDatabase';

const gigabyte = 1024 ** 3;
const day = 86_400_000;
const publicAddress = '192.0.2.14';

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
const network = (address: string, complete_families = ['ipv4', 'ipv6']) => ({
  name: 'net0',
  bridge: 'vmbr1',
  complete_families,
  addresses: [{ address, family: 'ipv4', prefix_length: 24, scope: 'private' }],
});
const web = {
  id: 101,
  kind: 'lxc',
  name: 'web',
  state: 'running',
  is_template: false,
  cores: null,
  memory_bytes: gigabyte / 4,
  disks: [{ name: 'rootfs', size_bytes: gigabyte }],
  networks: [network('10.10.10.10')],
};
const databaseServer = {
  ...web,
  id: 102,
  kind: 'vm',
  name: 'Database.Server',
  state: 'stopped',
  cores: 4,
  disks: [
    { name: 'scsi0', size_bytes: 4 * gigabyte },
    { name: 'scsi1', size_bytes: null },
  ],
  networks: [network(publicAddress)],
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
  return result.changes;
}
const numbers = () => listGuests(database, nodeId).map(({ number }) => number);
const daysAgo = (days: number) => new Date(Date.now() - days * day);

describe('the guests of a Proxmox node', () => {
  it('are listed on its page only, once each, and are no machines', () => {
    expect(detect(known([web, databaseServer]))).toEqual([]);
    expect(detect(known([web, { ...databaseServer, state: 'running' }]))).toEqual([]);
    expect(readMachine(database, nodeId)?.guests).toMatchObject([
      {
        number: 101,
        kind: 'lxc',
        name: 'web',
        cores: null,
        ramMb: 256,
        diskTotalGb: 1,
        disks: [{ name: 'rootfs', sizeGb: 1 }],
        bridges: ['vmbr1'],
        addresses: [{ address: '10.10.10.10', networkInterface: 'net0' }],
      },
      // Without the size of one disk there is no sum.
      { number: 102, kind: 'vm', state: 'running', cores: 4, diskTotalGb: null },
    ]);
    expect(database.select().from(machine).all()).toHaveLength(1);
    expect(listMachines(database).map(({ name }) => name)).toEqual(['atlas']);
    expect(readProxmoxFacts(database, nodeId)).toMatchObject({
      version: '9.3.1',
      isOutdated: false,
      storage: [
        { name: 'local', sizeGb: 80, usedGb: 6 },
        { name: 'nas', isActive: false, sizeGb: null },
      ],
    });
  });

  it('are marked when they are gone, but not when the list has gaps, and are removed after a week', () => {
    detect(known([web, databaseServer]), { seenAt: daysAgo(10) });
    detect({ status: 'partial', value: [web], problems: ['guest 102: unreadable'] }, { seenAt: daysAgo(9) });
    detect({ status: 'unknown', reason: 'timed out' }, { seenAt: daysAgo(9) });
    expect(listGuests(database, nodeId)).toMatchObject([{ goneAt: null }, { goneAt: null }]);

    expect(detect(known([web]), { version: '9.4.1', seenAt: daysAgo(8) })).toEqual([
      'Proxmox VE: 9.3.1 → 9.4.1',
      'No longer on the node: VM 102 (Database.Server)',
    ]);
    expect(listGuests(database, nodeId)).toMatchObject([
      { number: 101, goneAt: null },
      { number: 102, goneAt: expect.any(String) as string },
    ]);
    expect(database.select().from(event).all().at(-1)?.message).toContain('No longer on the node');
    expect(detect(known([web]), { version: '9.4.1', seenAt: daysAgo(2) })).toEqual([]);
    expect(numbers()).toEqual([101, 102]);
    expect(detect(known([web]), { version: '9.4.1' })).toEqual([]);
    expect(numbers()).toEqual([101]);
  });

  it('start anew when their number belongs to another guest, and go on when they only got a new name', () => {
    detect(known([web, databaseServer]), { seenAt: daysAgo(3) });
    const idOf = (number: number) => listGuests(database, nodeId).find((row) => row.number === number)?.id;
    const [webId, serverId] = [idOf(101), idOf(102)];
    const container = { ...web, id: 102, name: 'shop' };
    expect(detect(known([{ ...web, name: 'web2' }, container]), { seenAt: daysAgo(2) })).toEqual([
      'No longer on the node: VM 102 (Database.Server)',
      'New on the node: container 102 (shop)',
    ]);
    expect(idOf(101)).toBe(webId);
    expect(idOf(102)).not.toBe(serverId);

    detect(known([container]), { seenAt: daysAgo(1) });
    expect(detect(known([{ ...web, name: 'other' }, container]))).toEqual(['New on the node: container 101 (other)']);
    expect(idOf(101)).not.toBe(webId);
    const shopId = idOf(102);
    detect(known([]));
    expect(detect(known([container]))).toEqual(['New on the node: container 102 (shop)']);
    expect(idOf(102)).toBe(shopId);
    expect(listGuests(database, nodeId)[0]).toMatchObject({ number: 102, goneAt: null });
  });

  it('keep an address that could not be read, and lose one that is not theirs any more', () => {
    const addressesOf = () => listGuests(database, nodeId)[0]?.addresses.map(({ address }) => address);
    detect(known([web]));
    detect(known([{ ...web, networks: [{ ...network(''), complete_families: ['ipv6'], addresses: [] }] }]));
    expect(addressesOf()).toEqual(['10.10.10.10']);
    detect(known([{ ...web, networks: [network('10.10.10.11', ['ipv4'])] }]));
    expect(addressesOf()).toEqual(['10.10.10.11']);
  });

  it('take no address from a machine, so that one of them can be added as a machine too', () => {
    detect(known([databaseServer]));
    const { id: machineId } = addMachine({ name: 'copper' });
    const input = { machineId, address: publicAddress, label: null };
    expect(addAddress(database, input, { actor: 'owner@example.dev', detectedLocation: null })).toMatchObject({
      ok: true,
    });
    detect(known([{ ...databaseServer, id: 105 }]));
    expect(readMachine(database, machineId)?.addresses).toMatchObject([{ address: publicAddress, status: 'active' }]);
    expect(database.select().from(machine).all()).toHaveLength(2);
  });

  it('lose the addresses of a card that is gone or was read in full, and those of another guest', () => {
    const card = (name: string, address: string, complete: string[]) => ({
      ...network(address, complete),
      name,
      addresses: address ? network(address).addresses : [],
    });
    const addressesOf = () => listGuests(database, nodeId)[0]?.addresses.map(({ address }) => address);
    detect(known([{ ...web, networks: [card('net0', '10.0.0.5', ['ipv4']), card('net1', '10.0.0.9', ['ipv4'])] }]));
    detect(known([{ ...web, networks: [card('net0', '10.0.0.6', ['ipv4']), card('net1', '', [])] }]));
    expect(addressesOf()).toEqual(['10.0.0.6', '10.0.0.9']);
    detect(known([{ ...web, networks: [card('net0', '', [])] }]));
    expect(addressesOf()).toEqual(['10.0.0.6']);
    detect(known([{ ...web, name: 'shop', networks: [card('net0', '', [])] }]));
    expect(addressesOf()).toEqual([]);
  });

  it('are an event when they are the first on a node that had none', () => {
    expect(detect(known([]))).toEqual([]);
    expect(detect(known([web]))).toEqual(['New on the node: container 101 (web)']);
  });

  it('are listed once when a container took the number while the node answered', () => {
    detect(known([{ ...databaseServer, id: 101 }, web]));
    expect(listGuests(database, nodeId)).toMatchObject([{ number: 101, kind: 'lxc', name: 'web' }]);
  });

  it('are called old after some readings without a list, and go away with their node', () => {
    detect(known([web]), { seenAt: new Date(Date.now() - 20 * 60_000) });
    detect({ status: 'unknown', reason: 'timed out' });
    expect(readProxmoxFacts(database, nodeId)?.isOutdated).toBe(true);
    database.delete(machine).where(eq(machine.id, nodeId)).run();
    expect(database.select().from(guest).all()).toEqual([]);
  });
});

describe('a machine whose main role does not fit its system', () => {
  it('gets a note, keeps the rest of the detection, and has no guests before its role is Proxmox node', () => {
    database.update(machine).set({ primaryRoleId: applications.id }).where(eq(machine.id, nodeId)).run();
    expect(detect(known([web]))).toEqual([]);
    expect(numbers()).toEqual([]);
    expect(readProxmoxFacts(database, nodeId)).toMatchObject({ version: '9.3.1' });
    expect(readMachine(database, nodeId)).toMatchObject({
      guests: null,
      roleNote: expect.stringContaining('Proxmox runs on this machine') as string,
    });
  });

  it('gets a note when Proxmox is not there', () => {
    expect(readMachine(database, nodeId)?.roleNote).toBeNull();
    database.update(machine).set({ specsSource: 'detected', specsDetectedAt: new Date() }).run();
    expect(readMachine(database, nodeId)?.roleNote).toContain('has not found Proxmox');
    detect(known([]));
    expect(readMachine(database, nodeId)?.roleNote).toBeNull();
  });
});
