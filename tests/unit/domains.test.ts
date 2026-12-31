import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsChange, dnsRecord, domain, event, job, machineAddress } from '../../src/server/database/schema';
import { applyChanges, RecordsChanged } from '../../src/server/dns/applyChanges';
import { setDomainManaged, settleOutsideChange, takeOverRecords } from '../../src/server/dns/changeDomains';
import { readDomainList, readDomainPage } from '../../src/server/dns/domainPages';
import { publishMachineNames } from '../../src/server/dns/machineNames';
import { readDomains } from '../../src/server/dns/readDomains';
import { savePorkbunKeys, type PorkbunSettings } from '../../src/server/integrations/porkbunAccess';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { addAddressTo } from '../../src/server/machines/addresses';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));
vi.mock('../../src/server/formatMoment', () => ({ formatMoment: (moment: Date) => moment.toISOString() }));

const actor = 'owner@example.dev';
const { signal } = new AbortController();
let database: Database;
let settings: PorkbunSettings;
let porkbun: FakePorkbun;
let recordCount = 0;
let copperId: string;
let atlasId: string;

const addAddress = (machineId: string, address: string) =>
  database.transaction((transaction) =>
    addAddressTo(transaction, { machineId, address, label: null, hosting: 'provider' }),
  );

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  porkbun = await startFakePorkbun();
  onTestFinished(() => porkbun.stop());
  porkbun.domains.push({ name: 'example.com', apiAccess: 1 });
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_PORKBUN_ADDRESS: porkbun.address,
  };
  await savePorkbunKeys(database, settings, exampleKeys, actor);
  const { addMachine } = prepareMachines(database);
  copperId = addMachine({ name: 'copper', identifier: 'app01.nyc', sequence: 1, lifecycle: 'active' }).id;
  atlasId = addMachine({ name: 'atlas', identifier: 'app02.nyc', sequence: 2, lifecycle: 'active' }).id;
  for (const address of ['192.0.2.20', '192.0.2.21', '2001:db8::20', '100.64.0.20', 'fd7a:115c:a1e0::20']) {
    addAddress(copperId, address);
  }
  addAddress(atlasId, '192.0.2.10');
});

const read = () => readDomains(database, settings, signal);
const findDomain = (name: string) => {
  const row = database.select().from(domain).where(eq(domain.name, name)).get();
  if (!row) throw new Error('There is no such domain');
  return row;
};
const manage = async (name: string, managed = true) => {
  const result = setDomainManaged(database, { domainId: findDomain(name).id, managed }, actor);
  await read();
  return result;
};
const addRecord = (type: string, name: string, content: string, prio: string | null = '0') => {
  const record = { id: `9${(recordCount += 1)}`, type, name, content, ttl: '600', prio };
  porkbun.records.push(record);
  return record;
};
const page = (name = 'example.com') => {
  const found = readDomainPage(database, settings, name);
  if (!found) throw new Error('There is no such page');
  return found;
};
const nameOf = (name: string) => {
  const found = page().names.find((entry) => entry.name === name);
  if (!found) throw new Error('There is no such name');
  return found;
};
const takeOver = (name: string) =>
  takeOverRecords(
    database,
    nameOf(name).records.map(({ id }) => id),
    actor,
  );
/** Runs the changes that were queued last, as the worker does. */
async function runSave() {
  const row = database.select().from(job).where(eq(job.type, 'change_records')).all().at(-1);
  const { save } = jobParametersSchema.parse(row?.parameters);
  if (!save) throw new Error('No change is queued');
  const lines: string[] = [];
  await applyChanges(database, settings, save, { say: (line) => lines.push(line), signal });
  return lines;
}
const changes = () => porkbun.changes.length;

describe('reading the domains', () => {
  it('lists what the key sees, and manages only the domain of the machines by itself', async () => {
    addRecord('A', 'photos.example.com', '192.0.2.20');
    expect(await read()).toEqual({ status: 'succeeded', lines: ['example.dev: 0 records'] });
    expect(readDomainList(database, settings)).toMatchObject({
      keys: 'set',
      problem: null,
      domains: [
        { name: 'example.com', managed: false, recordCount: null, areNameserversOk: null },
        { name: 'example.dev', managed: true, isBase: true, recordCount: 0, areNameserversOk: true },
      ],
    });
    // Nothing of a domain that is not managed is kept.
    expect(database.select().from(dnsRecord).all()).toEqual([]);
    expect(page()).toMatchObject({ managed: false, names: [], others: [] });
  });

  it('shows A and AAAA of a name as one entry, with the machine and the kind of each address', async () => {
    addRecord('A', 'photos.example.com', '192.0.2.20');
    addRecord('AAAA', 'photos.example.com', '2001:0db8:0::20');
    addRecord('A', 'example.com', '203.0.113.9');
    addRecord('A', 'private.example.com', '100.64.0.20');
    addRecord('MX', 'example.com', 'mail.example.com', '10');
    addRecord('NS', 'example.com', 'maceio.porkbun.com', null);
    await read();
    await manage('example.com');
    const { names, others } = page();
    expect(names.map(({ name, records }) => [name, records.length])).toEqual([
      ['example.com', 1],
      ['photos.example.com', 2],
      ['private.example.com', 1],
    ]);
    expect(names[0]?.records[0]?.warnings).toEqual([expect.stringContaining('No machine in Fleet has this address')]);
    expect(names[1]?.records.map(({ owners }) => owners[0])).toMatchObject([
      { machineName: 'copper', scope: 'public', isPrimary: true },
      { machineName: 'copper', scope: 'public', isPrimary: true },
    ]);
    expect(names[2]?.records[0]?.owners[0]).toMatchObject({ machineName: 'copper', scope: 'tailnet' });
    expect(others).toMatchObject([
      { type: 'MX', prio: 10, isForEmail: true, isReadOnly: false },
      { type: 'NS', isReadOnly: true },
    ]);
    expect(readDomainList(database, settings).domains[0]).toMatchObject({ recordCount: 6, findingCount: 1 });
    expect(changes()).toBe(0);
  });

  it('follows what others change in records that Fleet does not manage', async () => {
    const record = addRecord('A', 'photos.example.com', '192.0.2.20');
    addRecord('TXT', 'example.com', 'hello');
    await read();
    await manage('example.com');
    record.content = '192.0.2.10';
    porkbun.records.pop();
    await read();
    expect(nameOf('photos.example.com').records).toMatchObject([
      { content: '192.0.2.10', outside: null, owners: [{ machineName: 'atlas' }] },
    ]);
    expect(page().others).toEqual([]);
  });

  it('says why a domain could not be read, and keeps what was read before', async () => {
    addRecord('A', 'photos.example.com', '192.0.2.20');
    await read();
    await manage('example.com');
    porkbun.domains.pop();
    await read();
    expect(page()).toMatchObject({ problem: expect.stringContaining('cannot see this domain') as string });
    expect(page().names).toHaveLength(1);
    await porkbun.stop();
    expect(await read()).toEqual({ status: 'failed', problem: 'Porkbun cannot be reached' });
    expect(readDomainList(database, settings).problem).toBe('Porkbun cannot be reached');
    expect(page().names).toHaveLength(1);
  });

  it('forgets a domain that left the key only when Fleet never managed it', async () => {
    await read();
    porkbun.domains.length = 0;
    await read();
    expect(database.select({ name: domain.name }).from(domain).all()).toEqual([{ name: 'example.dev' }]);
  });

  it('waits when there are too many requests, and does nothing without keys', async () => {
    porkbun.refusals = 2;
    expect(await read()).toMatchObject({ status: 'succeeded' });
    settings = { ...settings, FLEET_DATA_DIRECTORY: createTemporaryDirectory() };
    expect(await read()).toMatchObject({ status: 'skipped' });
  });

  it('forgets the records of others when Managed is turned off, and keeps those of Fleet', async () => {
    addRecord('A', 'photos.example.com', '192.0.2.20');
    addRecord('A', 'music.example.com', '192.0.2.20');
    await read();
    expect(await manage('example.com')).toMatchObject({ ok: true, jobId: expect.any(String) as string });
    expect(takeOver('photos.example.com')).toEqual({ ok: true });
    expect(await manage('example.com', false)).toEqual({ ok: true, jobId: null });
    expect(database.select({ name: dnsRecord.name }).from(dnsRecord).all()).toEqual([{ name: 'photos' }]);
    expect(page().names).toEqual([]);
    expect(changes()).toBe(0);
  });
});

describe('taking over a record', () => {
  it('ties it to the machine that has the address, and changes nothing in DNS', async () => {
    addRecord('A', 'photos.example.com', '192.0.2.21');
    addRecord('AAAA', 'photos.example.com', '2001:db8::20');
    await read();
    await manage('example.com');
    expect(takeOver('photos.example.com')).toEqual({ ok: true });
    const rows = database.select().from(dnsRecord).orderBy(dnsRecord.type).all();
    expect(rows).toMatchObject([
      { owner: 'fleet', machineId: copperId, addressMode: 'specific', reach: 'internet' },
      { owner: 'fleet', machineId: copperId, addressMode: 'primary', machineAddressId: null },
    ]);
    expect(rows[0]?.groupId).toBe(rows[1]?.groupId);
    expect(changes()).toBe(0);
    expect(takeOver('photos.example.com')).toMatchObject({ ok: false });
  });

  it('has no machine for an address that nobody has, and refuses nameservers and several addresses', async () => {
    addRecord('A', 'old.example.com', '203.0.113.9');
    addRecord('A', 'many.example.com', '192.0.2.10');
    addRecord('A', 'many.example.com', '192.0.2.20');
    addRecord('NS', 'example.com', 'maceio.porkbun.com', null);
    await read();
    await manage('example.com');
    expect(takeOver('old.example.com')).toEqual({ ok: true });
    expect(nameOf('old.example.com')).toMatchObject({ owner: 'fleet', reach: null });
    expect(takeOver('many.example.com')).toMatchObject({ ok: false });
    const nameserver = page().others[0]?.id ?? '';
    expect(takeOverRecords(database, [nameserver], actor)).toMatchObject({ ok: false });
  });
});

describe('a record that was changed outside Fleet', () => {
  let record: ReturnType<typeof addRecord>;
  beforeEach(async () => {
    record = addRecord('A', 'photos.example.com', '192.0.2.20');
    await read();
    await manage('example.com');
    takeOver('photos.example.com');
  });
  const shown = () => {
    const [found] = nameOf('photos.example.com').records;
    if (!found) throw new Error('There is no record');
    return found;
  };
  const settle = (choice: 'keep' | 'restore', seenContent: string | null) =>
    settleOutsideChange(database, { recordId: shown().id, choice, seenContent, isEmailConfirmed: false }, actor);

  it('is shown with both values, once, and never overwritten by itself', async () => {
    record.content = '203.0.113.9';
    await read();
    await read();
    expect(shown()).toMatchObject({ content: '192.0.2.20', outside: { state: 'changed', content: '203.0.113.9' } });
    expect(shown().warnings).toHaveLength(1);
    const noticed = and(eq(event.machineId, copperId), eq(event.actor, 'porkbun'));
    expect(database.select().from(event).where(noticed).all()).toHaveLength(1);
    expect(record.content).toBe('203.0.113.9');
    expect(changes()).toBe(0);
    record.content = '192.0.2.20';
    await read();
    expect(shown().outside).toBeNull();
  });

  it('is kept when the owner says so, with the machine that has the new address', async () => {
    record.content = '192.0.2.10';
    await read();
    expect(settle('keep', '203.0.113.1')).toMatchObject({ ok: false });
    expect(settle('keep', '192.0.2.10')).toEqual({ ok: true, jobId: null });
    expect(shown()).toMatchObject({ content: '192.0.2.10', outside: null, owners: [{ machineName: 'atlas' }] });
    expect(database.select().from(dnsRecord).get()).toMatchObject({ machineId: atlasId, addressMode: 'primary' });
    expect(database.select().from(dnsChange).all()).toMatchObject([
      { before: { content: '192.0.2.20' }, after: { content: '192.0.2.10' }, actor, result: 'succeeded' },
    ]);
    expect(changes()).toBe(0);
  });

  it('is put back by a job, but not when it has changed once more', async () => {
    record.content = '203.0.113.9';
    await read();
    expect(settle('restore', '203.0.113.9')).toMatchObject({ ok: true });
    record.content = '203.0.113.10';
    await expect(runSave()).rejects.toThrow(RecordsChanged);
    expect(record.content).toBe('203.0.113.10');
    await read();
    expect(settle('restore', '203.0.113.10')).toMatchObject({ ok: true });
    expect(await runSave()).toEqual(['A photos.example.com: 203.0.113.10 → 192.0.2.20']);
    expect(porkbun.records[0]?.content).toBe('192.0.2.20');
    expect(shown().outside).toBeNull();
    // Running it again changes nothing.
    expect(await runSave()).toEqual(['A photos.example.com was right already']);
    expect(changes()).toBe(1);
  });

  it('is created again, or forgotten, when it was deleted', async () => {
    porkbun.records.length = 0;
    await read();
    expect(shown()).toMatchObject({ outside: { state: 'deleted' }, warnings: [] });
    settle('restore', null);
    expect(await runSave()).toEqual(['A photos.example.com: none → 192.0.2.20']);
    expect(shown()).toMatchObject({ outside: null });
    porkbun.records.length = 0;
    await read();
    expect(settle('keep', null)).toEqual({ ok: true, jobId: null });
    expect(page().names).toEqual([]);
  });

  it('stays noticed when Porkbun refuses to create it again', async () => {
    porkbun.records.length = 0;
    await read();
    settle('restore', null);
    porkbun.beforeAnswer = () => undefined;
    const { id } = shown();
    addRecord('CNAME', 'photos.example.com', 'elsewhere.example.net');
    await expect(runSave()).rejects.toThrow('CNAME');
    await read();
    expect(shown()).toMatchObject({ id, outside: { state: 'deleted' } });
  });

  it('is not taken for one when only the TTL is another', async () => {
    record.ttl = '3600';
    await read();
    expect(shown()).toMatchObject({ outside: null, ttl: 3600 });
  });

  it('settles a change whose answer was lost, also in the scheduled reading', async () => {
    record.content = '203.0.113.9';
    await read();
    settle('restore', '203.0.113.9');
    porkbun.beforeAnswer = () => {
      throw new Error('The answer is lost');
    };
    await expect(runSave()).rejects.toThrow('cannot be reached');
    expect(database.select().from(dnsChange).all()).toMatchObject([{ result: 'pending' }]);
    porkbun.beforeAnswer = () => undefined;
    await read();
    expect(database.select().from(dnsChange).all()).toMatchObject([{ result: 'succeeded' }]);
    expect(shown()).toMatchObject({ content: '192.0.2.20', outside: null });
    expect(changes()).toBe(1);
  });

  it('is not changed after Managed was turned off', async () => {
    record.content = '203.0.113.9';
    await read();
    settle('restore', '203.0.113.9');
    setDomainManaged(database, { domainId: findDomain('example.com').id, managed: false }, actor);
    await expect(runSave()).rejects.toThrow('not managed by Fleet');
    expect(changes()).toBe(0);
  });
});

it('leaves the name of a machine to the owner after a change outside was kept', async () => {
  await publishMachineNames(database, settings, { machineId: atlasId, actor });
  const [record] = porkbun.records;
  if (!record) throw new Error('There is no name');
  record.content = '203.0.113.9';
  await read();
  const [found] = page('example.dev').names;
  expect(found).toMatchObject({ isMachineName: true, records: [{ outside: { content: '203.0.113.9' } }] });
  const recordId = found?.records[0]?.id ?? '';
  settleOutsideChange(
    database,
    { recordId, choice: 'keep', seenContent: '203.0.113.9', isEmailConfirmed: false },
    actor,
  );
  // Fleet does not write its own value back.
  expect(await publishMachineNames(database, settings, { machineId: atlasId, actor })).toMatchObject({
    status: 'failed',
  });
  expect(porkbun.records[0]?.content).toBe('203.0.113.9');
});

it('shows a new address of a machine that a record does not have yet', async () => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  await read();
  await manage('example.com');
  takeOver('photos.example.com');
  database.update(machineAddress).set({ isPrimary: false }).where(eq(machineAddress.address, '192.0.2.20')).run();
  database.update(machineAddress).set({ isPrimary: true }).where(eq(machineAddress.address, '192.0.2.21')).run();
  expect(nameOf('photos.example.com').records[0]).toMatchObject({ newAddress: '192.0.2.21' });
});
