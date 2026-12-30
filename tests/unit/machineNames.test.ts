import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsChange, dnsRecord, domain, event, machine, machineAddress } from '../../src/server/database/schema';
import { publishMachineNames } from '../../src/server/dns/machineNames';
import { savePorkbunKeys, type PorkbunSettings } from '../../src/server/integrations/porkbunAccess';
import { addAddressTo, makeAddressPrimary } from '../../src/server/machines/addresses';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

// The pauses between attempts.
vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));

const actor = 'owner@example.dev';
let database: Database;
let settings: PorkbunSettings;
let porkbun: FakePorkbun;
let addMachine: ReturnType<typeof prepareMachines>['addMachine'];
let machineId: string;

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  porkbun = await startFakePorkbun();
  onTestFinished(() => porkbun.stop());
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_PORKBUN_ADDRESS: porkbun.address,
  };
  await savePorkbunKeys(database, settings, exampleKeys, actor);
  ({ addMachine } = prepareMachines(database));
  machineId = addMachine({ name: 'harbor', identifier: 'app01.nyc', sequence: 1, lifecycle: 'draft' }).id;
  addAddress('192.0.2.20');
  addAddress('2001:db8::20');
  // Never in public DNS.
  addAddress('100.64.0.20');
});

const addAddress = (address: string) =>
  database.transaction((transaction) =>
    addAddressTo(transaction, { machineId, address, label: null, hosting: 'provider' }),
  );
const publish = (signal?: AbortSignal) =>
  publishMachineNames(database, settings, { machineId, actor, ...(signal && { signal }) });
const shown = () => porkbun.records.map(({ type, name, content }) => `${type} ${name} ${content}`);
const addForeign = (type: string, name: string, content: string) =>
  porkbun.records.push({ id: `9${porkbun.records.length}`, type, name: `${name}.example.dev`, content, ttl: '300' });
const recordAt = (index: number) => {
  const record = porkbun.records[index];
  if (!record) throw new Error('There is no such record');
  return record;
};
const makePrimary = (address: string) => {
  const row = database.select().from(machineAddress).where(eq(machineAddress.address, address)).get();
  expect(makeAddressPrimary(database, row?.id ?? '', actor)).toEqual({ ok: true });
};

const names = [
  'A harbor.example.dev 192.0.2.20',
  'AAAA harbor.example.dev 2001:db8::20',
  'CNAME app01.nyc.example.dev harbor.example.dev',
];

describe('the names of a machine in DNS', () => {
  it('are created once, and noted in the database', async () => {
    expect(await publish()).toEqual({
      status: 'succeeded',
      lines: [
        'A harbor.example.dev: none → 192.0.2.20',
        'AAAA harbor.example.dev: none → 2001:db8::20',
        'CNAME app01.nyc.example.dev: none → harbor.example.dev',
      ],
    });
    expect(shown()).toEqual(names);
    expect(await publish()).toEqual({ status: 'succeeded', lines: [] });
    expect(porkbun.changes).toHaveLength(3);

    expect(database.select().from(domain).all()).toMatchObject([
      { name: 'example.dev', provider: 'porkbun', isBase: true, managed: true, nameserversOk: true },
    ]);
    const rows = database.select().from(dnsRecord).all();
    expect(rows).toMatchObject(
      porkbun.records.map(({ id, type }) => ({ externalId: id, type, owner: 'fleet', machineId, ttl: 600 })),
    );
    const [ipv4, ipv6, identifier] = rows.map(({ groupId }) => groupId);
    expect(ipv4).toBe(ipv6);
    expect(identifier).toBeNull();
    expect(database.select().from(dnsChange).all()).toMatchObject(
      [1, 2, 3].map(() => ({ result: 'succeeded', actor })),
    );
    expect(database.select().from(event).where(eq(event.type, 'dns_changed')).all()).toHaveLength(3);
  });

  it('follow the primary address in place, and keep a TTL that was changed at Porkbun', async () => {
    await publish();
    recordAt(0).ttl = '3600';
    addAddress('192.0.2.21');
    makePrimary('192.0.2.21');
    expect(await publish()).toEqual({
      status: 'succeeded',
      lines: ['A harbor.example.dev: 192.0.2.20 → 192.0.2.21'],
    });
    expect(porkbun.changes.at(-1)).toBe('dns/edit');
    expect(recordAt(0)).toMatchObject({ content: '192.0.2.21', ttl: '3600' });
    expect(database.select().from(dnsRecord).where(eq(dnsRecord.type, 'A')).get()).toMatchObject({ ttl: 3600 });
  });

  it('are not overwritten when a record was changed outside Fleet', async () => {
    await publish();
    recordAt(0).content = '198.51.100.9';
    const result = await publish();
    expect(result).toMatchObject({ status: 'failed' });
    expect(result).toHaveProperty(
      'problem',
      expect.stringMatching(/A harbor\.example\.dev was changed outside Fleet.*192\.0\.2\.20.*198\.51\.100\.9/),
    );
    expect(recordAt(0).content).toBe('198.51.100.9');
    expect(porkbun.changes).toHaveLength(3);

    // Changed outside to just what Fleet wants now.
    addAddress('198.51.100.9');
    makePrimary('198.51.100.9');
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(porkbun.changes).toHaveLength(3);
    expect(await publish()).toEqual({ status: 'succeeded', lines: [] });
  });

  it('are created again when a record was deleted outside Fleet, and say so', async () => {
    await publish();
    porkbun.records.splice(1, 1);
    expect(await publish()).toEqual({
      status: 'succeeded',
      lines: ['AAAA harbor.example.dev was deleted outside Fleet', 'AAAA harbor.example.dev: none → 2001:db8::20'],
    });
    expect(shown().toSorted()).toEqual(names.toSorted());
  });

  it.each([
    ['A', 'harbor', '203.0.113.7'],
    ['CNAME', 'harbor', 'elsewhere.example.com'],
    ['TXT', 'app01.nyc', 'something else'],
    ['A', 'harbor', '192.0.2.20', 'A', 'app01.nyc', '203.0.113.7'],
  ])('change nothing at all when another record is in the way: %s %s %s', async (...parts) => {
    for (let start = 0; start < parts.length; start += 3) {
      addForeign(parts[start] ?? '', parts[start + 1] ?? '', parts[start + 2] ?? '');
    }
    const before = shown();
    const result = await publish();
    expect(result).toMatchObject({ status: 'failed' });
    expect(result).toHaveProperty('problem', expect.stringContaining('does not keep it for this machine'));
    expect(shown()).toEqual(before);
    expect(porkbun.changes).toEqual([]);
    expect(database.select().from(dnsRecord).all()).toEqual([]);
  });

  it('leave a record that has the right value to whoever made it, however it is written', async () => {
    addForeign('AAAA', 'harbor', '2001:0DB8:0:0::0020');
    addForeign('TXT', 'harbor', 'something else');
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(porkbun.changes).toHaveLength(2);
    const types = database.select({ type: dnsRecord.type }).from(dnsRecord).all();
    expect(types.map(({ type }) => type)).toEqual(['A', 'CNAME']);
    // Fleet never took it over, so it stays when the address goes away.
    database.delete(machineAddress).where(eq(machineAddress.family, 'ipv6')).run();
    expect(await publish()).toMatchObject({ status: 'failed' });
    expect(shown()).toContain('AAAA harbor.example.dev 2001:0DB8:0:0::0020');
  });

  it('move with the name and the identifier, and only then the old ones go', async () => {
    await publish();
    database.update(machine).set({ name: 'marble', identifier: 'app02.nyc', sequence: 2 }).run();
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(porkbun.changes.slice(3)).toEqual([...Array(3).fill('dns/create'), ...Array(3).fill('dns/delete')]);
    expect(shown()).toEqual([
      'A marble.example.dev 192.0.2.20',
      'AAAA marble.example.dev 2001:db8::20',
      'CNAME app02.nyc.example.dev marble.example.dev',
    ]);
  });

  it('stay when the address was not found on the machine lately, and go when it was removed', async () => {
    await publish();
    const ipv6 = eq(machineAddress.family, 'ipv6');
    database.update(machineAddress).set({ status: 'missing' }).where(eq(machineAddress.scope, 'public')).run();
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(shown()).toEqual(names);
    database.update(machineAddress).set({ status: 'active' }).run();
    database.delete(machineAddress).where(ipv6).run();
    expect(await publish()).toEqual({
      status: 'succeeded',
      lines: ['AAAA harbor.example.dev: 2001:db8::20 → none'],
    });
    expect(shown()).toEqual([names[0], names[2]]);
  });

  it('leave an old record alone that was changed outside Fleet', async () => {
    await publish();
    recordAt(1).content = '2001:db8::99';
    database.delete(machineAddress).where(eq(machineAddress.family, 'ipv6')).run();
    expect(await publish()).toMatchObject({ status: 'succeeded', lines: [expect.stringContaining('leaves it alone')] });
    expect(recordAt(1).content).toBe('2001:db8::99');
  });

  it('never touch the records of another machine or for another purpose', async () => {
    await publish();
    const first = machineId;
    machineId = addMachine({ name: 'marble', identifier: 'app02.nyc', sequence: 2, lifecycle: 'draft' }).id;
    addAddress('192.0.2.30');
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    const site = { id: '900000001', type: 'A', name: 'photos.example.dev', content: '192.0.2.30', ttl: '600' };
    porkbun.records.push(site);
    const domainId = database.select().from(domain).get()?.id ?? '';
    database
      .insert(dnsRecord)
      .values({
        domainId,
        externalId: site.id,
        type: 'A',
        name: 'photos',
        content: site.content,
        owner: 'fleet',
        machineId,
        addressMode: 'primary',
        purpose: 'site',
      })
      .run();
    const before = shown();
    expect(await publish()).toEqual({ status: 'succeeded', lines: [] });
    machineId = first;
    expect(await publish()).toEqual({ status: 'succeeded', lines: [] });
    expect(shown()).toEqual(before);
    expect(before).toHaveLength(6);
  });

  it('see a record of Fleet that got the wanted name outside Fleet', async () => {
    await publish();
    recordAt(0).name = 'marble.example.dev';
    recordAt(0).content = '198.51.100.9';
    database.update(machine).set({ name: 'marble' }).run();
    expect(await publish()).toMatchObject({ status: 'failed' });
    expect(porkbun.changes).toHaveLength(3);
  });

  it('give way to a record from outside that already has the new value', async () => {
    await publish();
    addForeign('A', 'harbor', '192.0.2.21');
    addAddress('192.0.2.21');
    makePrimary('192.0.2.21');
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(shown().filter((record) => record.startsWith('A '))).toEqual(['A harbor.example.dev 192.0.2.21']);
    expect(database.select().from(dnsRecord).where(eq(dnsRecord.type, 'A')).all()).toEqual([]);
  });

  it('are not claimed when the owner made them after a request that never arrived', async () => {
    const stopping = new AbortController();
    porkbun.beforeAnswer = () => {
      porkbun.records.length = 0;
      stopping.abort(new Error('stopped'));
      throw new Error('The answer is lost');
    };
    await expect(publish(stopping.signal)).rejects.toThrow('stopped');
    porkbun.beforeAnswer = () => undefined;
    addForeign('A', 'harbor', '192.0.2.20');
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    const types = database.select({ type: dnsRecord.type }).from(dnsRecord).all();
    expect(types.map(({ type }) => type)).toEqual(['AAAA', 'CNAME']);
    expect(database.select().from(dnsChange).where(eq(dnsChange.result, 'failed')).all()).toHaveLength(1);
  });

  it('are made once when only the answer was lost', async () => {
    let answers = 0;
    porkbun.beforeAnswer = () => {
      answers += 1;
      if (answers === 1) throw new Error('The answer is lost');
    };
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(shown()).toEqual(names);
  });

  it('leave nothing behind for a record that Porkbun refused', async () => {
    porkbun.beforeAnswer = () => {
      // Somebody is faster with the second one, so Porkbun refuses it.
      porkbun.beforeAnswer = () => undefined;
      addForeign('AAAA', 'harbor', '2001:db8::20');
    };
    expect(await publish()).toMatchObject({
      status: 'failed',
      problem: expect.stringContaining('unable to create') as string,
      lines: ['A harbor.example.dev: none → 192.0.2.20'],
    });
    expect(database.select().from(dnsRecord).all()).toMatchObject([{ type: 'A' }]);
    expect(database.select().from(dnsChange).all()).toMatchObject([{ result: 'succeeded' }, { result: 'failed' }]);
  });

  it('tell the owner what Porkbun says about the domain', async () => {
    porkbun.warnings = ['The nameservers point elsewhere'];
    porkbun.preflight = {
      ...porkbun.preflight,
      checks: porkbun.preflight.checks.map((check) =>
        check.id === 'nameservers-ours' ? { ...check, ok: false } : check,
      ),
    };
    const result = await publish();
    expect(result).toMatchObject({ status: 'succeeded' });
    expect(result).toHaveProperty(
      'lines',
      expect.arrayContaining([
        'example.dev does not use the nameservers of Porkbun, so these names have no effect yet',
        'The nameservers point elsewhere',
      ]),
    );
    expect(database.select().from(domain).get()).toMatchObject({ nameserversOk: false });
  });

  it.each(['create', 'edit', 'delete'])('settle a change whose answer was lost: %s', async (action) => {
    if (action !== 'create') await publish();
    if (action === 'edit') {
      addAddress('192.0.2.21');
      makePrimary('192.0.2.21');
    }
    if (action === 'delete') database.delete(machineAddress).where(eq(machineAddress.family, 'ipv6')).run();
    const stopping = new AbortController();
    porkbun.beforeAnswer = () => {
      stopping.abort(new Error('stopped'));
      throw new Error('The answer is lost');
    };
    await expect(publish(stopping.signal)).rejects.toThrow('stopped');
    expect(porkbun.changes.at(-1)).toBe(`dns/${action}`);
    expect(database.select().from(dnsChange).where(eq(dnsChange.result, 'pending')).all()).toHaveLength(1);

    porkbun.beforeAnswer = () => undefined;
    const changesBefore = porkbun.changes.length;
    expect(await publish()).toMatchObject({ status: 'succeeded' });
    expect(porkbun.changes.length - changesBefore).toBe(action === 'create' ? 2 : 0);
    expect(database.select().from(dnsChange).where(eq(dnsChange.result, 'pending')).all()).toEqual([]);
    expect(database.select().from(dnsRecord).all()).toHaveLength(porkbun.records.length);
    expect(await publish()).toEqual({ status: 'succeeded', lines: [] });
  });

  it('are skipped with a reason, and never an error, when they do not apply', async () => {
    const expectSkipped = async (note: string) => {
      expect(await publish()).toEqual({ status: 'skipped', note: expect.stringContaining(note) as string });
    };
    const complete = settings;
    settings = { ...complete, FLEET_DATA_DIRECTORY: createTemporaryDirectory() };
    await expectSkipped('Porkbun is not set up');
    settings = { ...complete, FLEET_BASE_DOMAIN: undefined };
    await expectSkipped('does not know the domain');
    settings = complete;
    database.update(machine).set({ hosting: 'home' }).run();
    await expectSkipped('Machines at home');
    database.update(machine).set({ hosting: 'provider' }).run();
    const { id } = database.insert(domain).values({ name: 'example.dev', provider: 'porkbun' }).returning().get();
    await expectSkipped('not managed by Fleet');
    database.delete(domain).where(eq(domain.id, id)).run();
    database.delete(machineAddress).where(eq(machineAddress.scope, 'public')).run();
    await expectSkipped('no public address');
    expect(porkbun.changes).toEqual([]);
  });

  it('say in plain words when Porkbun refuses or is away', async () => {
    settings = { ...settings, FLEET_BASE_DOMAIN: 'example.com' };
    expect(await publish()).toMatchObject({
      status: 'failed',
      problem: 'This key may not be used for the domain. Add the domain to the key at Porkbun',
    });
    expect(database.select().from(domain).all()).toEqual([]);
    await porkbun.stop();
    expect(await publish()).toEqual({ status: 'failed', problem: 'Porkbun cannot be reached', lines: [] });
  });
});
