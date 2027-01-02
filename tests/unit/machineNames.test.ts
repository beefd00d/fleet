import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { markOfDifference } from '../../src/server/checks/accept';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  dnsChange,
  dnsRecord,
  domain,
  event,
  job,
  machine,
  machineAddress,
} from '../../src/server/database/schema';
import { previewMachineNames, publishMachineNames } from '../../src/server/dns/machineNames';
import { queueNamesUpdate, runJobAgain, startNamesFix } from '../../src/server/jobs/changeJobs';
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
const preview = (newIdentifier: string | null = null) =>
  previewMachineNames(database, settings, { machineId, newIdentifier });
const saved = () => [domain, dnsRecord, dnsChange, event].map((table) => database.select().from(table).all());
const sortedValues = () => porkbun.records.map(({ type, name, content }) => `${type} ${name} ${content}`).toSorted();

/** Every test of this file also proves that the job does just what the preview had said, and that the preview only reads. */
async function publish(signal?: AbortSignal) {
  const [savedBefore, before, changesBefore] = [saved(), sortedValues(), porkbun.changes.length];
  const previewed = await preview();
  expect(saved()).toEqual(savedBefore);
  expect(porkbun.changes).toHaveLength(changesBefore);

  const result = await publishMachineNames(database, settings, { machineId, actor, ...(signal && { signal }) });
  if (result.status === 'skipped') expect(previewed).toEqual({ state: 'none', reason: result.note });
  if (previewed.state !== 'planned') {
    expect(sortedValues()).toEqual(before);
    if (previewed.state !== 'none') expect(result).toMatchObject({ status: 'failed', problem: previewed.problem });
    return result;
  }
  if (previewed.records.some(({ outcome }) => outcome === 'conflict')) {
    expect(result.status).toBe('failed');
    expect(sortedValues()).toEqual(before);
  } else if (result.status === 'succeeded') {
    const after = [...before];
    for (const { outcome, type, name, present, wanted } of previewed.records) {
      if (outcome === 'change' || outcome === 'remove') after.splice(after.indexOf(`${type} ${name} ${present}`), 1);
      if (outcome === 'change' || outcome === 'create') after.push(`${type} ${name} ${wanted}`);
      // What stays is really there.
      if (outcome === 'stay' && present !== null) expect(before).toContain(`${type} ${name} ${present}`);
    }
    expect(sortedValues()).toEqual(after.toSorted());
  }
  return result;
}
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
    expect(result).toHaveProperty('problem', expect.stringContaining('does not manage it for this machine'));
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

  it('stay when the address was not recently found on the machine, and go when it was removed', async () => {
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

  it('say in the next output that an earlier change was made after all', async () => {
    porkbun.beforeAnswer = () => {
      throw new Error('The answer is lost');
    };
    expect(await publish()).toMatchObject({ status: 'failed' });
    porkbun.beforeAnswer = () => undefined;
    const { lines } = (await publish()) as { lines: string[] };
    expect(lines).toContain('A harbor.example.dev: none → 192.0.2.20');
  });

  it('leave nothing behind for a record that Porkbun refused', async () => {
    porkbun.beforeAnswer = () => {
      // Somebody is faster with the second one, so Porkbun refuses it.
      porkbun.beforeAnswer = () => undefined;
      addForeign('AAAA', 'harbor', '2001:db8::20');
    };
    expect(await publish()).toMatchObject({
      status: 'failed',
      problem: expect.stringMatching(
        /without giving a reason\. Fleet sent the AAAA record of harbor\.example\.dev with the value 2001:db8::20, TTL 600/,
      ) as string,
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
        "example.dev does not use Porkbun's nameservers, so these names have no effect yet",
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
    await expectSkipped('not know a public address');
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

describe('the preview of the names', () => {
  const rows = async (newIdentifier: string | null = null) => {
    const found = await preview(newIdentifier);
    return found.state === 'planned'
      ? found.records.map(({ outcome, type, name, present, wanted }) => [outcome, type, name, present, wanted])
      : found;
  };

  it('shows what is new, what stays, what changes and what goes', async () => {
    expect(await rows()).toEqual([
      ['create', 'A', 'harbor.example.dev', null, '192.0.2.20'],
      ['create', 'AAAA', 'harbor.example.dev', null, '2001:db8::20'],
      ['create', 'CNAME', 'app01.nyc.example.dev', null, 'harbor.example.dev'],
    ]);
    await publish();
    addAddress('192.0.2.21');
    makePrimary('192.0.2.21');
    database.delete(machineAddress).where(eq(machineAddress.family, 'ipv6')).run();
    expect(await rows()).toEqual([
      ['change', 'A', 'harbor.example.dev', '192.0.2.20', '192.0.2.21'],
      ['stay', 'CNAME', 'app01.nyc.example.dev', 'harbor.example.dev', 'harbor.example.dev'],
      ['remove', 'AAAA', 'harbor.example.dev', '2001:db8::20', null],
    ]);
  });

  it('shows a record in the way with both values, and one from outside that is right already', async () => {
    addForeign('A', 'harbor', '203.0.113.7');
    addForeign('AAAA', 'harbor', '2001:db8::20');
    expect(await rows()).toEqual([
      ['conflict', 'A', 'harbor.example.dev', '203.0.113.7', '192.0.2.20'],
      ['stay', 'AAAA', 'harbor.example.dev', '2001:db8::20', '2001:db8::20'],
      ['create', 'CNAME', 'app01.nyc.example.dev', null, 'harbor.example.dev'],
    ]);
  });

  it('says that a record was deleted outside Fleet and comes back', async () => {
    await publish();
    porkbun.records.splice(0, 1);
    expect(await preview()).toMatchObject({
      state: 'planned',
      notes: ['A harbor.example.dev was deleted outside Fleet'],
      records: [{ outcome: 'create', type: 'A' }, { outcome: 'stay' }, { outcome: 'stay' }],
    });
  });

  it('counts a change whose answer was lost, without settling it', async () => {
    const stopping = new AbortController();
    porkbun.beforeAnswer = () => {
      stopping.abort(new Error('stopped'));
      throw new Error('The answer is lost');
    };
    await expect(publish(stopping.signal)).rejects.toThrow('stopped');
    expect(await rows()).toEqual([
      ['stay', 'A', 'harbor.example.dev', '192.0.2.20', '192.0.2.20'],
      ['create', 'AAAA', 'harbor.example.dev', null, '2001:db8::20'],
      ['create', 'CNAME', 'app01.nyc.example.dev', null, 'harbor.example.dev'],
    ]);
    expect(database.select().from(dnsChange).where(eq(dnsChange.result, 'pending')).all()).toHaveLength(1);
  });

  it('shows what a new identifier does, only for a machine that has names', async () => {
    expect(await rows('sto01.nyc')).toEqual({
      state: 'none',
      reason: expect.stringContaining('not created any DNS names') as string,
    });
    await publish();
    expect(await rows('sto01.nyc')).toEqual([
      ['stay', 'A', 'harbor.example.dev', '192.0.2.20', '192.0.2.20'],
      ['stay', 'AAAA', 'harbor.example.dev', '2001:db8::20', '2001:db8::20'],
      ['create', 'CNAME', 'sto01.nyc.example.dev', null, 'harbor.example.dev'],
      ['remove', 'CNAME', 'app01.nyc.example.dev', 'harbor.example.dev', null],
    ]);
    recordAt(2).content = 'elsewhere.example.com';
    addForeign('A', 'sto01.nyc', '203.0.113.7');
    expect(await rows('sto01.nyc')).toEqual([
      ['conflict', 'A', 'sto01.nyc.example.dev', '203.0.113.7', null],
      ['stay', 'A', 'harbor.example.dev', '192.0.2.20', '192.0.2.20'],
      ['stay', 'AAAA', 'harbor.example.dev', '2001:db8::20', '2001:db8::20'],
      ['create', 'CNAME', 'sto01.nyc.example.dev', null, 'harbor.example.dev'],
      ['stay', 'CNAME', 'app01.nyc.example.dev', 'elsewhere.example.com', null],
    ]);
  });

  it('says when a new identifier gets no name, because the address is missing', async () => {
    await publish();
    database.update(machineAddress).set({ status: 'missing' }).where(eq(machineAddress.scope, 'public')).run();
    expect(await preview('sto01.nyc')).toMatchObject({
      records: [{ outcome: 'stay' }, { outcome: 'stay' }, { outcome: 'stay' }],
      notes: [expect.stringContaining('sto01.nyc gets no DNS name') as string],
    });
  });

  it.each([
    ['network_device', 'provider', 'Network devices get no DNS names'],
    ['sftp', 'provider', 'SFTP storage gets no DNS names'],
    ['dedicated', 'home', 'Machines at home get no public DNS names. Use the Tailscale name'],
  ] as const)('gives the reason why there are none: %s, %s', async (kind, hosting, reason) => {
    database.update(machine).set({ kind, hosting }).run();
    expect(await preview()).toEqual({ state: 'none', reason });
  });

  it('tells a machine with only private addresses from one without any', async () => {
    database.delete(machineAddress).where(eq(machineAddress.scope, 'public')).run();
    expect(await preview()).toEqual({
      state: 'none',
      reason: 'Fleet does not know a public address of this machine, only private ones, so it creates no names',
    });
    database.delete(machineAddress).run();
    expect(await preview()).toEqual({
      state: 'none',
      reason: 'Fleet does not know a public address of this machine, so it creates no names',
    });
  });

  it('tells a refusal from a provider that is away or slow', async () => {
    const complete = settings;
    settings = { ...complete, FLEET_BASE_DOMAIN: 'example.com' };
    expect(await preview()).toEqual({
      state: 'refused',
      problem: 'This key may not be used for the domain. Add the domain to the key at Porkbun',
    });
    settings = { ...complete, FLEET_SECRET_KEY: 'b'.repeat(64) };
    expect(await preview()).toMatchObject({
      state: 'refused',
      problem: expect.stringContaining('decrypted') as string,
    });
    settings = complete;
    porkbun.delayMilliseconds = 5000;
    const limitMilliseconds = 50;
    expect(
      await previewMachineNames(database, settings, { machineId, newIdentifier: null }, limitMilliseconds),
    ).toEqual({ state: 'unknown', problem: 'Porkbun does not respond' });
    await porkbun.stop();
    expect(await preview()).toEqual({ state: 'unknown', problem: 'Porkbun cannot be reached' });
  });
});

describe('startNamesFix', () => {
  const addFinding = () => {
    const difference = {
      id: 'x',
      actual: '192.0.2.8',
      expected: '192.0.2.7',
      severity: 'warning',
      meaning: 'z',
    } as const;
    database
      .insert(checkResult)
      .values({
        machineId,
        checkKey: 'dns_names',
        status: 'changed',
        severity: 'warning',
        actual: { items: [], problem: null, notChecked: null, isReviewed: true },
        differences: [{ ...difference, firstSeenAt: new Date().toISOString() }],
        firstSeenAt: new Date(),
        checkedAt: new Date(),
      })
      .run();
    return markOfDifference(difference);
  };
  const jobs = () => database.select({ type: job.type }).from(job).all();

  it('changes records only for an open finding on a machine that Fleet checks', async () => {
    await publish();
    database.update(machine).set({ lifecycle: 'active', manageLevel: 'manage' }).run();
    const start = (mark: string) => startNamesFix(database, { machineId, mark }, { actor, settings });
    expect(start('f'.repeat(64))).toMatchObject({ ok: false, problem: expect.stringContaining('no longer open') });
    const mark = addFinding();
    database.update(machine).set({ manageLevel: 'record' }).run();
    expect(start(mark)).toMatchObject({ ok: false, problem: expect.stringContaining('cannot fix this finding') });
    expect(jobs()).toEqual([]);
    database.update(machine).set({ manageLevel: 'manage' }).run();
    expect(start(mark)).toMatchObject({ ok: true });
    expect(jobs()).toEqual([{ type: 'update_names' }]);
    const jobId = database.select().from(job).get()?.id ?? '';
    const runAgain = () =>
      runJobAgain(
        database,
        { jobId, login: null, tryAnyway: false },
        { actor, settings: { ...settings, FLEET_ADMIN_SSH_KEYS: [] } },
      );
    database.update(job).set({ status: 'failed' }).run();
    database.update(machine).set({ manageLevel: 'record' }).run();
    expect(runAgain()).toMatchObject({ ok: false, problem: expect.stringContaining('cannot fix this finding') });
    expect(database.select().from(job).get()?.status).toBe('failed');
    database.update(machine).set({ manageLevel: 'manage' }).run();
    expect(runAgain()).toEqual({ ok: true, jobId });
  });
});

describe('queueNamesUpdate', () => {
  const queue = () => {
    database.transaction((transaction) => queueNamesUpdate(transaction, machineId, { actor, settings }));
    return database.select({ type: job.type, status: job.status, machineId: job.machineId }).from(job).all();
  };

  it('misses no new identifier that is saved while the first names are made', async () => {
    const { preflight } = porkbun;
    // Read when the domain is checked, which is the last wait before the first record is noted.
    Object.defineProperty(porkbun, 'preflight', {
      get: () => {
        database.update(machine).set({ identifier: 'app02.nyc', sequence: 2 }).run();
        return preflight;
      },
    });
    expect(await publishMachineNames(database, settings, { machineId, actor })).toMatchObject({ status: 'succeeded' });
    expect(shown().at(-1)).toBe('CNAME app02.nyc.example.dev harbor.example.dev');
  });

  it('queues a job only for a machine whose names Fleet keeps', async () => {
    expect(queue()).toEqual([]);
    await publish();
    database.update(machine).set({ hosting: 'home' }).run();
    expect(queue()).toEqual([]);
    database.update(machine).set({ hosting: 'provider' }).run();
    expect(queue()).toEqual([{ type: 'update_names', status: 'queued', machineId }]);
  });
});
