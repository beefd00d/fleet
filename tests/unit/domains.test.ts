import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsChange, dnsRecord, domain, event, job, machineAddress } from '../../src/server/database/schema';
import { applyChanges } from '../../src/server/dns/applyChanges';
import { RecordsChanged } from '../../src/server/dns/changeRecords';
import { setDomainManaged, settleOutsideChange, takeOverRecords } from '../../src/server/dns/changeDomains';
import { readDomainList } from '../../src/server/dns/domainPages';
import { publishMachineNames } from '../../src/server/dns/machineNames';
import { oneAtATime } from '../../src/server/dns/oneAtATime';
import { readDomains } from '../../src/server/dns/readDomains';
import { savePorkbunKeys, type PorkbunSettings } from '../../src/server/integrations/porkbunAccess';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { addAddressTo, removeAddress } from '../../src/server/machines/addresses';
import type { SeenValues } from '../../src/shared';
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
  const { domains, history } = readDomainList(database, settings);
  const found = domains.find((row) => row.name === name);
  if (!found) throw new Error('There is no such domain');
  return { ...found, history };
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
    expect(names[0]?.records[0]?.finding).toBe('unknown_public_address');
    expect(names[2]?.records[0]?.finding).toBeNull();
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
    expect(page()).toMatchObject({ problem: expect.stringContaining('can no longer see this domain') as string });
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
    setDomainManaged(database, { domainId: findDomain('example.com').id, managed: true }, actor);
    // Not as an empty domain that was read.
    expect(page().readAt).toBeNull();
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
  /** As the page sends it, with the value that it showed. */
  const settle = (choice: 'keep' | 'restore', seenContent: string | null, seen?: Partial<SeenValues>) => {
    const { id, type, name } = shown();
    const values = seenContent === null ? null : { type, name, content: seenContent, prio: null, ...seen };
    return settleOutsideChange(database, { recordId: id, choice, seen: values, isEmailConfirmed: false }, actor);
  };

  it('is shown with both values, once, and never overwritten by itself', async () => {
    record.content = '203.0.113.9';
    await read();
    await read();
    expect(shown()).toMatchObject({ content: '192.0.2.20', outside: { state: 'changed', content: '203.0.113.9' } });
    expect(shown().finding).toBe('unknown_public_address');
    const noticed = and(eq(event.machineId, copperId), eq(event.actor, 'porkbun'));
    expect(database.select().from(event).where(noticed).all()).toHaveLength(1);
    expect(record.content).toBe('203.0.113.9');
    expect(changes()).toBe(0);
    record.content = '192.0.2.20';
    await read();
    expect(shown().outside).toBeNull();
  });

  it('names the machine that lost the address it was changed to', async () => {
    database.update(machineAddress).set({ status: 'missing' }).where(eq(machineAddress.address, '192.0.2.10')).run();
    record.content = '192.0.2.10';
    await read();
    expect(shown()).toMatchObject({ finding: 'missing_address', owners: [{ machineName: 'atlas' }] });
    record.content = '10.9.9.9';
    await read();
    expect(shown()).toMatchObject({ finding: 'unknown_private_address', owners: [] });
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
    expect(await runSave()).toEqual(['A photos.example.com was already correct']);
    expect(changes()).toBe(1);
  });

  it('is created again, or forgotten, when it was deleted', async () => {
    porkbun.records.length = 0;
    await read();
    expect(shown()).toMatchObject({ outside: { state: 'deleted' }, finding: null });
    settle('restore', null);
    expect(await runSave()).toEqual(['A photos.example.com: none → 192.0.2.20']);
    expect(shown()).toMatchObject({ outside: null });
    porkbun.records.length = 0;
    await read();
    expect(settle('keep', null)).toEqual({ ok: true, jobId: null });
    expect(page().names).toEqual([]);
  });

  it('stays noticed when Porkbun refuses to create it again, or never gets the request', async () => {
    porkbun.records.length = 0;
    await read();
    settle('restore', null);
    const { id } = shown();
    porkbun.changesAre = 'refused';
    await expect(runSave()).rejects.toThrow();
    expect(changes()).toBe(1);
    expect(shown()).toMatchObject({ id, outside: { state: 'deleted' } });

    porkbun.changesAre = 'lost';
    await expect(runSave()).rejects.toThrow('cannot be reached');
    await read();
    porkbun.changesAre = 'made';
    expect(porkbun.records).toEqual([]);
    expect(shown()).toMatchObject({ id, outside: { state: 'deleted' } });
    await runSave();
    expect(shown()).toMatchObject({ id, outside: null });
  });

  it('is not put back by a job from before the owner chose to keep it', async () => {
    record.content = '192.0.2.10';
    await read();
    settle('restore', '192.0.2.10');
    settle('keep', '192.0.2.10');
    await expect(runSave()).rejects.toThrow('You made a different choice');
    porkbun.records.length = 0;
    await read();
    settle('restore', null);
    settle('keep', null);
    await expect(runSave()).rejects.toThrow('You made a different choice');
    expect(changes()).toBe(0);
  });

  it('is refused when more than the value differs from what the owner saw', async () => {
    record.content = '203.0.113.9';
    record.name = 'other.example.com';
    await read();
    expect(settle('restore', '203.0.113.9')).toMatchObject({ ok: false });
    expect(settle('restore', '203.0.113.9', { name: 'other.example.com' })).toMatchObject({ ok: true });
  });

  it('keeps in the history what was at Porkbun, and not what Fleet had saved', async () => {
    record.content = '203.0.113.9';
    await read();
    settle('restore', '203.0.113.9');
    await runSave();
    expect(database.select().from(dnsChange).all()).toMatchObject([
      { before: { content: '203.0.113.9' }, after: { content: '192.0.2.20' } },
    ]);
  });

  it('stops when Managed is turned off or the record changes after the first look', async () => {
    record.content = '203.0.113.9';
    await read();
    settle('restore', '203.0.113.9');
    let looks = 0;
    porkbun.beforeRetrieve = () => {
      looks += 1;
      if (looks === 2) record.content = '203.0.113.10';
    };
    await expect(runSave()).rejects.toThrow('was changed outside Fleet');
    record.content = '203.0.113.9';
    looks = 0;
    porkbun.beforeRetrieve = () => {
      looks += 1;
      if (looks === 2) {
        setDomainManaged(database, { domainId: findDomain('example.com').id, managed: false }, actor);
      }
    };
    await expect(runSave()).rejects.toThrow('no longer managed by Fleet');
    expect(changes()).toBe(0);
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
    await expect(runSave()).rejects.toThrow('no longer managed by Fleet');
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
    {
      recordId,
      choice: 'keep',
      seen: { type: 'A', name: 'atlas.example.dev', content: '203.0.113.9', prio: null },
      isEmailConfirmed: false,
    },
    actor,
  );
  // Fleet does not write its own value back.
  expect(await publishMachineNames(database, settings, { machineId: atlasId, actor })).toMatchObject({
    status: 'failed',
  });
  expect(porkbun.records[0]?.content).toBe('203.0.113.9');
});

it('stops making the names of a machine when Managed is turned off in between', async () => {
  await read();
  porkbun.beforeAnswer = () => {
    setDomainManaged(database, { domainId: findDomain('example.dev').id, managed: false }, actor);
  };
  expect(await publishMachineNames(database, settings, { machineId: atlasId, actor })).toMatchObject({
    status: 'failed',
    problem: expect.stringContaining('no longer managed by Fleet') as string,
  });
  expect(porkbun.records).toHaveLength(1);
});

it('asks before a record for email is changed, also when it became one outside Fleet', async () => {
  const record = addRecord('TXT', 'example.com', 'site-verification=1');
  const mail = addRecord('MX', 'example.com', 'mail.example.net', '10');
  await read();
  await manage('example.com');
  takeOverRecords(database, [page().others[1]?.id ?? ''], actor);
  takeOverRecords(database, [page().others[0]?.id ?? ''], actor);
  record.content = 'v=spf1 -all';
  mail.prio = '20';
  await read();
  const restore = (type: string, isEmailConfirmed: boolean) => {
    const shown = page().others.find((candidate) => candidate.type === type);
    if (shown?.outside?.state !== 'changed') throw new Error('It was not noticed');
    const { state: _, ...seen } = shown.outside;
    return settleOutsideChange(database, { recordId: shown.id, choice: 'restore', seen, isEmailConfirmed }, actor);
  };
  expect(restore('TXT', false)).toMatchObject({ ok: false, problem: expect.stringContaining('email') as string });
  expect(restore('MX', false)).toMatchObject({ ok: false });
  expect(restore('MX', true)).toMatchObject({ ok: true });
  // The request is lost before Porkbun gets it, so the other priority is still there.
  porkbun.changesAre = 'lost';
  await expect(runSave()).rejects.toThrow('cannot be reached');
  await read();
  expect(database.select().from(dnsChange).all()).toMatchObject([{ result: 'failed' }]);
  porkbun.changesAre = 'made';
  expect(await runSave()).toContain('MX example.com: 20 mail.example.net → 10 mail.example.net');
});

it('joins a record to the entry of its name, and refuses a second one of the same kind', async () => {
  addRecord('A', 'photos.example.com', '192.0.2.20');
  await read();
  await manage('example.com');
  takeOver('photos.example.com');
  addRecord('A', 'photos.example.com', '192.0.2.10');
  addRecord('AAAA', 'music.example.com', '2001:db8::20');
  await read();
  const entries = page().names.filter(({ name }) => name === 'photos.example.com');
  expect(entries).toHaveLength(2);
  expect(entries.every(({ findings }) => findings.includes('several_entries'))).toBe(true);
  const added = entries.find(({ owner }) => owner === 'external');
  expect(added?.takeOverProblem).not.toBeNull();
  expect(takeOverRecords(database, [added?.records[0]?.id ?? ''], actor)).toMatchObject({ ok: false });
  porkbun.records.splice(1, 1);
  addRecord('AAAA', 'photos.example.com', '2001:db8::20');
  await read();
  const half = page().names.find(({ name, owner }) => name === 'photos.example.com' && owner === 'external');
  expect(takeOverRecords(database, [half?.records[0]?.id ?? ''], actor)).toEqual({ ok: true });
  expect(nameOf('photos.example.com').records).toHaveLength(2);
});

it('does not remove an address that a name uses', async () => {
  addRecord('A', 'photos.example.com', '192.0.2.21');
  await read();
  await manage('example.com');
  takeOver('photos.example.com');
  const row = database.select().from(machineAddress).where(eq(machineAddress.address, '192.0.2.21')).get();
  expect(removeAddress(database, row?.id ?? '', actor)).toEqual({
    ok: false,
    problem: expect.stringContaining('photos.example.com') as string,
  });
});

it('does work on DNS one after the other, also after a failure', async () => {
  const order: string[] = [];
  const work = (name: string, fails = false) =>
    oneAtATime(async () => {
      order.push(`${name} starts`);
      await Promise.resolve();
      order.push(`${name} ends`);
      if (fails) throw new Error(name);
    });
  await Promise.allSettled([work('first', true), work('second')]);
  expect(order).toEqual(['first starts', 'first ends', 'second starts', 'second ends']);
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
