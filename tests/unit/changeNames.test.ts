import { and, eq, inArray } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsChange, dnsRecord, domain, event, job, jobStep, machineAddress } from '../../src/server/database/schema';
import { applyChanges } from '../../src/server/dns/applyChanges';
import { setDomainManaged, settleOutsideChange, takeOverRecords } from '../../src/server/dns/changeDomains';
import {
  deleteRecords,
  listOutdatedRecords,
  listPointTargets,
  pointName,
  saveOtherRecord,
  startServiceCheck,
  undoSave,
  updateAddresses,
} from '../../src/server/dns/changeNames';
import { readDomainList } from '../../src/server/dns/domainPages';
import { publishMachineNames } from '../../src/server/dns/machineNames';
import { readDomains } from '../../src/server/dns/readDomains';
import { savePorkbunKeys, type PorkbunSettings } from '../../src/server/integrations/porkbunAccess';
import { runJobAgain } from '../../src/server/jobs/changeJobs';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { parseWebSettings } from '../../src/server/settings';
import { addAddressTo } from '../../src/server/machines/addresses';
import { readMachine } from '../../src/server/machines/readMachine';
import {
  pointNameSchema,
  saveOtherRecordSchema,
  type OtherRecordInput,
  type Pointing,
  type SeenRecord,
  type ShownRecord,
} from '../../src/shared';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));

const savingTypes = ['change_records', 'point_name'];
const actor = 'owner@example.dev';
const { signal } = new AbortController();
let database: Database;
let settings: PorkbunSettings;
let porkbun: FakePorkbun;
/** Two public IPv4 addresses, IPv6 and Tailscale. */
let copperId: string;
/** One public IPv4 address. */
let silverId: string;
/** At home, with a private address and Tailscale. */
let homeId: string;
let domainId: string;

const addAddress = (machineId: string, address: string, label: string | null = null) =>
  database.transaction((transaction) => addAddressTo(transaction, { machineId, address, label, hosting: 'provider' }));
const read = () => readDomains(database, settings, signal);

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
  silverId = addMachine({ name: 'silver', identifier: 'app02.nyc', sequence: 2, lifecycle: 'active' }).id;
  homeId = addMachine({ name: 'attic', identifier: 'app03.nyc', sequence: 3, lifecycle: 'active' }).id;
  addAddress(copperId, '192.0.2.20');
  addAddress(copperId, '192.0.2.21', 'Client site');
  for (const address of ['2001:db8::20', '100.64.0.20', 'fd7a:115c:a1e0::20']) addAddress(copperId, address);
  addAddress(silverId, '192.0.2.30');
  addAddress(homeId, '10.0.0.5');
  addAddress(homeId, '100.64.0.50');
  await read();
  domainId = database.select().from(domain).where(eq(domain.name, 'example.com')).get()?.id ?? '';
  setDomainManaged(database, { domainId, managed: true }, actor);
  await read();
});

const findDomainId = (name: string) => database.select().from(domain).where(eq(domain.name, name)).get()?.id ?? '';
const page = () => {
  const { domains, history } = readDomainList(database, settings);
  const found = domains.find(({ name }) => name === 'example.com');
  if (!found) throw new Error('There is no such domain');
  return { ...found, history };
};
const nameOf = (name: string) => {
  const found = page().names.find((entry) => entry.name === name);
  if (!found) throw new Error(`There is no name ${name}`);
  return found;
};
const asSeen = ({ id, type, name, content, prio, ttl }: ShownRecord): SeenRecord => ({
  recordId: id,
  type,
  name,
  content,
  prio,
  ttl,
});
const addressIdOf = (address: string) =>
  database.select().from(machineAddress).where(eq(machineAddress.address, address)).get()?.id ?? '';
const pointing = (values: Partial<Pointing> = {}): Pointing =>
  pointNameSchema.parse({
    domainId,
    seen: [],
    name: 'photos',
    machineId: copperId,
    runsOnMachineId: null,
    reach: 'internet',
    addresses: { ipv4: 'primary', ipv6: 'primary' },
    ...values,
  });
/** Runs one of the changes that were queued, the last one by default, as the worker does. */
async function runSave(position = -1) {
  const row = database.select().from(job).where(inArray(job.type, savingTypes)).all().at(position);
  const { save } = jobParametersSchema.parse(row?.parameters);
  if (!row || !save) throw new Error('No change is queued');
  const end = (status: 'succeeded' | 'failed', ofStep: 'succeeded' | 'failed' | 'skipped' = status) => {
    database.update(job).set({ status }).where(eq(job.id, row.id)).run();
    database.update(jobStep).set({ status: ofStep }).where(eq(jobStep.jobId, row.id)).run();
  };
  let note: string | null;
  try {
    note = await applyChanges(database, settings, save, { say: () => undefined, signal });
  } catch (error) {
    end('failed');
    throw error;
  }
  end('succeeded', note === null ? 'succeeded' : 'skipped');
  return save.saveId;
}
/**
 * Runs the last save without ending its job, as a worker that is killed after so many more changes. The next one is made
 * without an answer, or never arrives.
 */
async function cutOff({ after = 0, change = 'made' }: { after?: number; change?: 'made' | 'lost' } = {}) {
  const row = database.select().from(job).where(inArray(job.type, savingTypes)).all().at(-1);
  const { save } = jobParametersSchema.parse(row?.parameters);
  if (!save) throw new Error('No change is queued');
  const made = porkbun.changes.length + after;
  const loseNext = () => {
    if (change === 'lost' && porkbun.changes.length === made) porkbun.changesAre = 'lost';
  };
  loseNext();
  porkbun.beforeAnswer = () => {
    if (porkbun.changes.length > made) throw new Error('The answer is lost');
    loseNext();
  };
  await expect(applyChanges(database, settings, save, { say: () => undefined, signal })).rejects.toThrow();
  porkbun.beforeAnswer = () => undefined;
  porkbun.changesAre = 'made';
}
async function point(values: Partial<Pointing> = {}) {
  expect(pointName(database, pointing(values), actor)).toMatchObject({ ok: true });
  return runSave();
}
/** What is at Porkbun, such as `A photos.example.com 192.0.2.20`. */
const present = () =>
  porkbun.records
    .filter(({ name }) => name.endsWith('example.com'))
    .map(({ type, name, content }) => `${type} ${name} ${content}`)
    .toSorted();
const undo = (saveId: string) => undoSave(database, { saveId, isEmailConfirmed: false }, actor);

describe('pointing a name at a machine', () => {
  it('lists the addresses of a machine with their kind', () => {
    const copper = listPointTargets(database).find(({ id }) => id === copperId);
    expect(copper?.addresses.map(({ address, reach, isPrimary }) => [address, reach, isPrimary])).toEqual(
      expect.arrayContaining([
        ['192.0.2.20', 'internet', true],
        ['192.0.2.21', 'internet', false],
        ['2001:db8::20', 'internet', true],
        ['100.64.0.20', 'tailnet', true],
        ['fd7a:115c:a1e0::20', 'tailnet', true],
      ]),
    );
    const home = listPointTargets(database).find(({ id }) => id === homeId);
    expect(home?.addresses.map(({ address }) => address)).toEqual(['100.64.0.50']);
  });

  it.each<{ addresses: Pointing['addresses']; expected: string[] }>([
    {
      addresses: { ipv4: 'primary', ipv6: 'primary' },
      expected: ['A photos.example.com 192.0.2.20', 'AAAA photos.example.com 2001:db8::20'],
    },
    { addresses: { ipv4: 'primary', ipv6: null }, expected: ['A photos.example.com 192.0.2.20'] },
    { addresses: { ipv4: null, ipv6: 'primary' }, expected: ['AAAA photos.example.com 2001:db8::20'] },
  ])('uses the primary addresses: $addresses', async ({ addresses, expected }) => {
    await point({ addresses });
    expect(present()).toEqual(expected);
    expect(nameOf('photos.example.com')).toMatchObject({ owner: 'fleet', reach: 'internet', machineId: copperId });
  });

  it('uses a specific address, and the Tailscale addresses', async () => {
    await point({ addresses: { ipv4: addressIdOf('192.0.2.21'), ipv6: 'primary' } });
    await point({ name: 'photos-ts', reach: 'tailnet' });
    await point({ name: '', addresses: { ipv4: 'primary', ipv6: null } });
    expect(present()).toEqual([
      'A example.com 192.0.2.20',
      'A photos-ts.example.com 100.64.0.20',
      'A photos.example.com 192.0.2.21',
      'AAAA photos-ts.example.com fd7a:115c:a1e0::20',
      'AAAA photos.example.com 2001:db8::20',
    ]);
    const { records } = nameOf('photos.example.com');
    expect(records.map(({ chosenAddressId }) => chosenAddressId)).toEqual([addressIdOf('192.0.2.21'), null]);
    expect(nameOf('photos-ts.example.com')).toMatchObject({ reach: 'tailnet', records: [{}, {}] });
  });

  it('refuses an address of another machine or of the other kind', () => {
    const wrong = [addressIdOf('192.0.2.30'), addressIdOf('100.64.0.20')];
    for (const ipv4 of wrong) {
      expect(pointName(database, pointing({ addresses: { ipv4, ipv6: null } }), actor)).toMatchObject({ ok: false });
    }
    expect(pointName(database, pointing({ machineId: homeId }), actor)).toMatchObject({ ok: false });
  });

  it('points at the machine that visitors reach, and shows the one that the service runs on', async () => {
    await point({ machineId: silverId, runsOnMachineId: homeId, addresses: { ipv4: 'primary', ipv6: null } });
    expect(present()).toEqual(['A photos.example.com 192.0.2.30']);
    expect(nameOf('photos.example.com')).toMatchObject({ machineId: silverId, runsOn: { machineName: 'attic' } });
    expect(readMachine(database, homeId)?.namesBehindOthers).toEqual(['photos.example.com']);
    const [address] = readMachine(database, silverId)?.addresses ?? [];
    expect(address).toMatchObject({ address: '192.0.2.30', names: ['photos.example.com'] });
  });

  it('refuses a name that is taken, before anything is queued', async () => {
    porkbun.records.push(
      { id: '1', type: 'CNAME', name: 'shop.example.com', content: 'shop.example.net', ttl: '600', prio: '0' },
      { id: '2', type: 'A', name: 'old.example.com', content: '203.0.113.9', ttl: '600', prio: '0' },
    );
    await read();
    expect(pointName(database, pointing({ name: 'shop' }), actor)).toMatchObject({
      problem: expect.stringContaining('CNAME') as string,
    });
    expect(pointName(database, pointing({ name: 'old' }), actor)).toMatchObject({
      problem: expect.stringContaining('Manage in Fleet') as string,
    });
    expect(porkbun.changes).toEqual([]);
  });

  it('refuses the name of a machine', async () => {
    await publishMachineNames(database, settings, { machineId: copperId, actor });
    const rows = database.select().from(dnsRecord).where(eq(dnsRecord.purpose, 'machine_name')).all();
    const [row] = rows;
    if (!row) throw new Error('The machine has no name');
    const seen = [
      {
        recordId: row.id,
        type: row.type,
        name: `${row.name}.example.dev`,
        content: row.content,
        prio: row.prio,
        ttl: row.ttl,
      },
    ];
    expect(deleteRecords(database, { records: seen, isEmailConfirmed: false }, actor)).toMatchObject({ ok: false });
    const input = pointing({ domainId: row.domainId, seen, name: row.name, machineId: silverId });
    expect(pointName(database, input, actor)).toMatchObject({ ok: false });
  });

  it('queues a check with the addresses of now and later', async () => {
    await point();
    const seen = nameOf('photos.example.com').records.map(asSeen);
    const input = pointing({ seen, machineId: silverId, addresses: { ipv4: 'primary', ipv6: null } });
    const result = startServiceCheck(database, input);
    if (!result.ok) throw new Error(result.problem);
    const row = database.select().from(job).where(eq(job.id, result.jobId)).get();
    expect(jobParametersSchema.parse(row?.parameters).check).toEqual({
      domainId,
      name: 'photos.example.com',
      machineId: silverId,
      runsOnMachineId: null,
      targets: [{ family: 'ipv4', address: '192.0.2.30' }],
      current: [
        { family: 'ipv4', address: '192.0.2.20' },
        { family: 'ipv6', address: '2001:db8::20' },
      ],
    });
  });
});

describe('editing a name', () => {
  beforeEach(async () => {
    await point();
  });
  const seen = () => nameOf('photos.example.com').records.map(asSeen);

  it('changes both records together, and undoes both together', async () => {
    addAddress(silverId, '2001:db8::30');
    const saveId = await point({ seen: seen(), machineId: silverId });
    expect(present()).toEqual(['A photos.example.com 192.0.2.30', 'AAAA photos.example.com 2001:db8::30']);
    expect(undo(saveId)).toMatchObject({ ok: true });
    const undoId = await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.20', 'AAAA photos.example.com 2001:db8::20']);
    expect(nameOf('photos.example.com').machineId).toBe(copperId);
    expect(undo(saveId)).toMatchObject({ ok: false });
    expect(undo(undoId)).toMatchObject({ ok: true });
  });

  it('removes the AAAA record for a machine without IPv6, and undo brings it back in the same entry', async () => {
    const saveId = await point({ seen: seen(), machineId: silverId, addresses: { ipv4: 'primary', ipv6: null } });
    expect(present()).toEqual(['A photos.example.com 192.0.2.30']);
    undo(saveId);
    await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.20', 'AAAA photos.example.com 2001:db8::20']);
    const groups = database.select({ groupId: dnsRecord.groupId }).from(dnsRecord).all();
    expect(new Set(groups.map(({ groupId }) => groupId)).size).toBe(1);
  });

  it('refuses what is not as the owner saw it', async () => {
    const [first] = porkbun.records;
    if (!first) throw new Error('There is no record');
    const before = seen();
    first.content = '203.0.113.9';
    await read();
    const input = pointing({ seen: before, machineId: silverId, addresses: { ipv4: 'primary', ipv6: null } });
    expect(pointName(database, input, actor)).toMatchObject({ ok: false });
    first.content = '192.0.2.20';
    await read();
    expect(pointName(database, input, actor)).toMatchObject({ ok: true });
    // Changed between the click and the job.
    first.content = '203.0.113.9';
    await expect(runSave()).rejects.toThrow('was changed outside Fleet');
    expect(first.content).toBe('203.0.113.9');
    expect(present()).toHaveLength(2);
  });

  it('says that nothing changes', () => {
    expect(pointName(database, pointing({ seen: seen() }), actor)).toMatchObject({
      problem: expect.stringContaining('nothing changes') as string,
    });
  });

  it('is deleted with both records, and undo brings both back', async () => {
    expect(deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor)).toMatchObject({ ok: true });
    const saveId = await runSave();
    expect(present()).toEqual([]);
    expect(page().names).toEqual([]);
    expect(page().history[0]).toMatchObject({ saveId, undoProblem: null, reason: 'Delete photos.example.com' });
    undo(saveId);
    await runSave();
    expect(present()).toHaveLength(2);
    expect(nameOf('photos.example.com')).toMatchObject({ machineId: copperId, records: [{}, {}] });
  });

  it('cannot bring a deleted name back beside another one', async () => {
    deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor);
    const saveId = await runSave();
    await point({ machineId: silverId, addresses: { ipv4: 'primary', ipv6: null } });
    expect(undo(saveId)).toMatchObject({ ok: false });
  });
});

it('says once what is in the way of both records of a name', async () => {
  porkbun.records.push({
    id: '7',
    type: 'CNAME',
    name: 'photos.example.com',
    content: 'target.example.net',
    ttl: '600',
  });
  const problem =
    'photos.example.com already has a CNAME record to target.example.net, and a name with a CNAME cannot have other records';
  await expect(point()).rejects.toThrow(new Error(`${problem}. Nothing was changed`));
  expect(porkbun.changes).toEqual([]);
});

describe('two changes of one name', () => {
  const ipv4Only = { ipv4: 'primary', ipv6: null } as const;
  const seen = () => nameOf('photos.example.com').records.map(asSeen);
  beforeEach(() => {
    addAddress(silverId, '2001:db8::30');
  });

  it('can drop one family of a name that stays where it is', async () => {
    await point();
    const input = pointing({ seen: seen() });
    expect(startServiceCheck(database, input)).toMatchObject({ ok: true });
    await point({ seen: seen(), addresses: ipv4Only });
    expect(present()).toEqual(['A photos.example.com 192.0.2.20']);
  });

  it('leave the name as the last one says when both were queued from the same page', async () => {
    await point({ addresses: ipv4Only });
    const before = seen();
    pointName(database, pointing({ seen: before, machineId: silverId, addresses: ipv4Only }), actor);
    pointName(database, pointing({ seen: before }), actor);
    const changes = porkbun.changes.length;
    await runSave(-2);
    expect(porkbun.changes).toHaveLength(changes);
    await runSave(-1);
    expect(present()).toEqual(['A photos.example.com 192.0.2.20', 'AAAA photos.example.com 2001:db8::20']);
  });

  it.each([
    { moment: 'first', look: 2, left: '192.0.2.20' },
    { moment: 'second', look: 3, left: '192.0.2.30' },
  ])('leave the name as the last one says when it was queued right before the $moment change', async (values) => {
    await point();
    const before = seen();
    pointName(database, pointing({ seen: before, machineId: silverId }), actor);
    const chosenId = addressIdOf('192.0.2.21');
    let looks = 0;
    porkbun.beforeRetrieve = () => {
      looks += 1;
      if (looks !== values.look) return;
      const result = pointName(database, pointing({ seen: seen(), addresses: { ipv4: chosenId, ipv6: null } }), actor);
      expect(result).toMatchObject({ ok: true });
    };
    await runSave();
    porkbun.beforeRetrieve = () => undefined;
    expect(present()).toEqual([`A photos.example.com ${values.left}`, 'AAAA photos.example.com 2001:db8::20']);
    await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.21']);
    expect(page().history[0]?.changes).toMatchObject([
      { before: values.left, after: '192.0.2.21' },
      { before: '2001:db8::20', after: null },
    ]);
  });

  it('create the name as the last one says when the first creation is about to be sent', async () => {
    pointName(database, pointing({ addresses: ipv4Only }), actor);
    let looks = 0;
    porkbun.beforeRetrieve = () => {
      looks += 1;
      if (looks !== 2) return;
      const result = pointName(database, pointing({ machineId: silverId, addresses: ipv4Only }), actor);
      expect(result).toMatchObject({ ok: true });
    };
    await runSave();
    porkbun.beforeRetrieve = () => undefined;
    expect(present()).toEqual([]);
    await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.30']);
  });

  it('create the name as the last one says when the first creation never arrived', async () => {
    pointName(database, pointing({ addresses: ipv4Only }), actor);
    await cutOff({ change: 'lost' });
    const chosen = pointing({ seen: seen(), machineId: silverId, addresses: ipv4Only });
    expect(pointName(database, chosen, actor)).toMatchObject({ ok: true });
    await runSave(-2);
    await runSave(-1);
    expect(present()).toEqual(['A photos.example.com 192.0.2.30']);
  });

  it('leave the name as the last one says when the first deleted it and got no answer', async () => {
    await point({ addresses: ipv4Only });
    deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor);
    await cutOff();
    pointName(database, pointing({ seen: seen(), machineId: silverId, addresses: ipv4Only }), actor);
    await runSave(-2);
    await runSave(-1);
    expect(present()).toEqual(['A photos.example.com 192.0.2.30']);
  });

  it('say what the job did when Porkbun refuses the second change, or does not answer it', async () => {
    await point();
    pointName(database, pointing({ seen: seen(), machineId: silverId }), actor);
    const made = porkbun.changes.length;
    porkbun.beforeAnswer = () => {
      if (porkbun.changes.length === made + 1) porkbun.changesAre = 'refused';
    };
    await expect(runSave()).rejects.toThrow(
      'Already done by this job: A photos.example.com was changed to 192.0.2.30. Not changed: AAAA photos.example.com',
    );
    porkbun.changesAre = 'made';
    porkbun.beforeAnswer = () => {
      throw new Error('The answer is lost');
    };
    await expect(runSave()).rejects.toThrow(
      'Already done by this job: A photos.example.com was changed to 192.0.2.30. Result unknown, because Porkbun did not respond: AAAA photos.example.com',
    );
  });

  it('can say that a name stays while a job would still move it', async () => {
    await point();
    const stay = pointing({ seen: seen() });
    expect(pointName(database, stay, actor)).toMatchObject({ ok: false });
    pointName(database, pointing({ seen: seen(), machineId: silverId }), actor);
    expect(pointName(database, stay, actor)).toMatchObject({ ok: true });
    await runSave(-2);
    await runSave(-1);
    expect(present()).toEqual(['A photos.example.com 192.0.2.20', 'AAAA photos.example.com 2001:db8::20']);
    // That job is done, so nothing is left to say.
    expect(pointName(database, stay, actor)).toMatchObject({ ok: false });
  });

  it.each([
    { half: 'to another machine', target: 'copper' },
    { half: 'to another machine', target: 'attic' },
    { half: 'to Tailscale only', target: 'copper' },
  ])('are not undone to a half move $half, after the name went to $target', async ({ half, target }) => {
    addAddress(homeId, '192.0.2.50');
    addAddress(homeId, '2001:db8::50');
    await point();
    const moving = half === 'to Tailscale only' ? { reach: 'tailnet' as const } : { machineId: silverId };
    expect(pointName(database, pointing({ seen: seen(), ...moving }), actor)).toMatchObject({ ok: true });
    await cutOff({ after: 1, change: 'lost' });
    await read();
    const machineId = target === 'copper' ? copperId : homeId;
    const result = pointName(database, pointing({ seen: seen(), machineId }), actor);
    expect(result).toMatchObject({ ok: true });
    await runSave(-2);
    const saveId = await runSave(-1);
    expect(undo(saveId)).toMatchObject({
      ok: false,
      problem: expect.stringContaining('did not point to the same place') as string,
    });
    expect(nameOf('photos.example.com').lastMove).toBeNull();
  });

  it.each(['waits', 'was cut off'])('follow the last of two new addresses when the first one %s', async (first) => {
    await point({ addresses: ipv4Only });
    addAddress(copperId, '192.0.2.22');
    addAddress(copperId, '192.0.2.23');
    const follow = (address: string) => {
      database.update(machineAddress).set({ isPrimary: false }).where(eq(machineAddress.isPrimary, true)).run();
      database.update(machineAddress).set({ isPrimary: true }).where(eq(machineAddress.address, address)).run();
      const records = listOutdatedRecords(database).map(({ recordId, newAddress }) => ({ recordId, newAddress }));
      expect(updateAddresses(database, { records }, actor)).toMatchObject({ ok: true });
    };
    follow('192.0.2.22');
    if (first === 'was cut off') await cutOff();
    follow('192.0.2.23');
    await runSave(-2);
    await runSave(-1);
    expect(present()).toEqual(['A photos.example.com 192.0.2.23']);
  });

  describe('and a machine whose main address changes back', () => {
    const setMain = (machineId: string, address: string) => {
      const isIpv4Of = and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.family, 'ipv4'),
        eq(machineAddress.scope, 'public'),
      );
      database.update(machineAddress).set({ isPrimary: false }).where(isIpv4Of).run();
      database.update(machineAddress).set({ isPrimary: true }).where(eq(machineAddress.address, address)).run();
    };
    const follow = () => {
      const records = listOutdatedRecords(database).map(({ recordId, newAddress }) => ({ recordId, newAddress }));
      expect(updateAddresses(database, { records }, actor)).toMatchObject({ ok: true });
    };
    const runLast = () => {
      const row = database.select().from(job).where(inArray(job.type, savingTypes)).all().at(-1);
      const { save } = jobParametersSchema.parse(row?.parameters);
      if (!save) throw new Error('No change is queued');
      return applyChanges(database, settings, save, { say: () => undefined, signal });
    };
    beforeEach(async () => {
      await point({ addresses: ipv4Only });
      await point({ name: 'music', machineId: silverId, addresses: ipv4Only });
      addAddress(copperId, '192.0.2.22');
      addAddress(silverId, '192.0.2.31');
    });

    it('write only the addresses that are still the main ones', async () => {
      setMain(copperId, '192.0.2.22');
      setMain(silverId, '192.0.2.31');
      follow();
      setMain(copperId, '192.0.2.20');
      const note = await runLast();
      expect(note).toContain('is no longer the right one for the record');
      expect(note).toContain('Already done by this job: A music.example.com was changed to 192.0.2.31');
      expect(note).toContain('Not changed: A photos.example.com');
      expect(present()).toEqual(['A music.example.com 192.0.2.31', 'A photos.example.com 192.0.2.20']);
      expect(listOutdatedRecords(database)).toEqual([]);
    });

    it('write the others also when the record that is left out was changed outside Fleet', async () => {
      setMain(copperId, '192.0.2.22');
      setMain(silverId, '192.0.2.31');
      follow();
      setMain(copperId, '192.0.2.20');
      const photos = porkbun.records.find(({ name }) => name === 'photos.example.com');
      if (photos) photos.content = '203.0.113.9';
      await runLast();
      expect(present()).toEqual(['A music.example.com 192.0.2.31', 'A photos.example.com 203.0.113.9']);
    });

    it('write nothing when it changes while Porkbun is asked right before the change', async () => {
      setMain(copperId, '192.0.2.22');
      follow();
      let looks = 0;
      porkbun.beforeRetrieve = () => {
        looks += 1;
        if (looks === 2) setMain(copperId, '192.0.2.21');
      };
      expect(await runLast()).toContain('Nothing was changed');
      porkbun.beforeRetrieve = () => undefined;
      expect(present()).toContain('A photos.example.com 192.0.2.20');
      // The page offers the one that is right now.
      expect(listOutdatedRecords(database)).toMatchObject([{ content: '192.0.2.20', newAddress: '192.0.2.21' }]);
    });

    it('point a name at the address that the owner confirmed, and offer the new one then', async () => {
      const before = seen();
      expect(pointName(database, pointing({ seen: before, machineId: silverId, addresses: ipv4Only }), actor)).toEqual(
        expect.objectContaining({ ok: true }),
      );
      setMain(silverId, '192.0.2.31');
      await runSave();
      expect(present()).toContain('A photos.example.com 192.0.2.30');
      expect(listOutdatedRecords(database)).toMatchObject([
        { name: 'music.example.com', newAddress: '192.0.2.31' },
        { name: 'photos.example.com', newAddress: '192.0.2.31' },
      ]);
    });
  });

  it('do not let the update of an address stand in for a move', async () => {
    await point({ addresses: ipv4Only });
    addAddress(copperId, '192.0.2.22');
    database.update(machineAddress).set({ isPrimary: false }).where(eq(machineAddress.address, '192.0.2.20')).run();
    database.update(machineAddress).set({ isPrimary: true }).where(eq(machineAddress.address, '192.0.2.22')).run();
    pointName(database, pointing({ seen: seen(), machineId: silverId, addresses: ipv4Only }), actor);
    const records = listOutdatedRecords(database).map(({ recordId, newAddress }) => ({ recordId, newAddress }));
    expect(updateAddresses(database, { records }, actor)).toMatchObject({ ok: true });
    await runSave(-2);
    await expect(runSave(-1)).rejects.toThrow('You made a different choice');
    expect(present()).toEqual(['A photos.example.com 192.0.2.30']);
  });

  it('never create one name twice', async () => {
    pointName(database, pointing({ machineId: silverId, addresses: ipv4Only }), actor);
    pointName(database, pointing({ addresses: { ipv4: null, ipv6: 'primary' } }), actor);
    await runSave(-2);
    await runSave(-1);
    expect(present()).toEqual(['AAAA photos.example.com 2001:db8::20']);
  });

  it('are not undone when the older one would split the name', async () => {
    await point({ addresses: ipv4Only });
    const moved = await point({ seen: seen(), machineId: silverId, addresses: ipv4Only });
    const added = await point({ seen: seen(), machineId: silverId });
    expect(undo(moved)).toMatchObject({ ok: false, problem: expect.stringContaining('Another record') as string });
    expect(undo(added)).toMatchObject({ ok: true });
    await runSave();
    expect(undo(moved)).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.20']);
  });

  it.each(['undo', 'delete'] as const)(
    'stops a queued %s when a record joined the name before it ran',
    async (kind) => {
      await point({ addresses: ipv4Only });
      const moved = await point({ seen: seen(), machineId: silverId, addresses: ipv4Only });
      const queued =
        kind === 'undo' ? undo(moved) : deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor);
      expect(queued).toMatchObject({ ok: true });
      porkbun.records.push({ id: '7', type: 'AAAA', name: 'photos.example.com', content: '2001:db8::30', ttl: '600' });
      await read();
      const extra = page().names.find(({ owner }) => owner === 'external');
      takeOverRecords(database, extra?.records.map(({ id }) => id) ?? [], actor);
      await expect(runSave(-1)).rejects.toThrow('Another record for this name was added');
      expect(present()).toEqual(['A photos.example.com 192.0.2.30', 'AAAA photos.example.com 2001:db8::30']);
    },
  );

  it('are not undone when a record was added to what they made', async () => {
    const created = await point({ addresses: ipv4Only });
    const added = await point({ seen: seen() });
    expect(undo(created)).toMatchObject({ ok: false });
    expect(undo(added)).toMatchObject({ ok: true });
  });

  it('do not offer to undo a deletion when the name has another entry by now', async () => {
    await point({ addresses: ipv4Only });
    deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor);
    const saveId = await runSave();
    const record = { id: '7', type: 'AAAA', name: 'photos.example.com', content: '2001:db8::99', ttl: '600' };
    porkbun.records.push({ ...record, prio: '0' });
    await read();
    expect(undo(saveId)).toMatchObject({ ok: false, problem: expect.stringContaining('a different entry') as string });
  });

  /** Changes a record at Porkbun and settles it on the page. */
  async function changeOutside(type: string, change: { name?: string; content?: string }, choice: 'keep' | 'restore') {
    const record = porkbun.records.find((candidate) => candidate.type === type);
    if (!record) throw new Error('There is no record');
    Object.assign(record, change);
    await read();
    const shown = nameOf('photos.example.com').records.find((candidate) => candidate.type === type);
    if (shown?.outside?.state !== 'changed') throw new Error('Nothing was noticed');
    const { state: _, ...values } = shown.outside;
    const input = { recordId: shown.id, choice, seen: values, isEmailConfirmed: false };
    expect(settleOutsideChange(database, input, actor)).toMatchObject({ ok: true });
  }

  it('can be undone after the value of Fleet was put back over one from outside', async () => {
    await point();
    await changeOutside('A', { content: '203.0.113.9' }, 'restore');
    const saveId = await runSave();
    expect(present()).toContain('A photos.example.com 192.0.2.20');
    expect(undo(saveId)).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toContain('A photos.example.com 203.0.113.9');
    // The record follows no machine now, and that is no word about Tailscale.
    expect(nameOf('photos.example.com').findings).not.toContain('mixed_reach');
  });

  it.each(['a creation', 'a move'])('are not undone when a record was taken over into the entry: %s', async (kind) => {
    let saveId = await point({ addresses: ipv4Only });
    if (kind === 'a move') saveId = await point({ seen: seen(), machineId: silverId, addresses: ipv4Only });
    const record = { id: '7', type: 'AAAA', name: 'photos.example.com', content: '2001:db8::30', ttl: '600' };
    porkbun.records.push({ ...record, prio: '0' });
    await read();
    const found = page().names.flatMap(({ records }) => records.filter(({ owner }) => owner === 'external'));
    takeOverRecords(
      database,
      found.map(({ id }) => id),
      actor,
    );
    expect(nameOf('photos.example.com').records).toHaveLength(2);
    expect(undo(saveId)).toMatchObject({ ok: false, problem: expect.stringContaining('Another record') as string });
  });

  it('can be undone after a renamed record got its name back', async () => {
    await point();
    await changeOutside('A', { name: 'photos2.example.com' }, 'restore');
    const saveId = await runSave();
    expect(undo(saveId)).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toEqual(['A photos2.example.com 192.0.2.20', 'AAAA photos.example.com 2001:db8::20']);
  });

  it.each(['moved', 'made again'])('are not undone for a kept rename after the name was %s', async (kind) => {
    await point();
    await changeOutside('AAAA', { name: 'photos2.example.com' }, 'keep');
    const renamed = () => page().history.find(({ reason }) => reason.endsWith('and kept'));
    expect(renamed()?.undoProblem).toBeNull();
    if (kind === 'made again') {
      deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor);
      await runSave();
    }
    const shown = kind === 'made again' ? [] : seen();
    await point({ seen: shown, machineId: silverId, addresses: ipv4Only });
    expect(undo(renamed()?.saveId ?? '')).toMatchObject({ ok: false });
  });

  it('can be undone for an added record after the other one followed a new address', async () => {
    await point({ addresses: ipv4Only });
    const added = await point({ seen: seen() });
    database
      .update(machineAddress)
      .set({ address: '192.0.2.40' })
      .where(eq(machineAddress.address, '192.0.2.20'))
      .run();
    const records = listOutdatedRecords(database).map(({ recordId, newAddress }) => ({ recordId, newAddress }));
    updateAddresses(database, { records }, actor);
    await runSave();
    expect(undo(added)).toMatchObject({ ok: true });
  });

  it('leave a record alone that was renamed at Porkbun, and kept', async () => {
    await point();
    await changeOutside('AAAA', { name: 'photos2.example.com' }, 'keep');
    expect(deleteRecords(database, { records: seen(), isEmailConfirmed: false }, actor)).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toEqual(['AAAA photos2.example.com 2001:db8::20']);
  });

  it('are not undone while the job still runs', async () => {
    await point();
    pointName(database, pointing({ seen: seen(), machineId: silverId }), actor);
    let looks = 0;
    const answers: ReturnType<typeof undo>[] = [];
    porkbun.beforeRetrieve = () => {
      looks += 1;
      const saveId = page().history[0]?.saveId;
      // Before the second change, when the first one is in the history already.
      if (looks === 3 && saveId) answers.push(undo(saveId));
    };
    await runSave();
    expect(answers).toMatchObject([{ ok: false, problem: expect.stringContaining('not finished') as string }]);
    expect(present()).toEqual(['A photos.example.com 192.0.2.30', 'AAAA photos.example.com 2001:db8::30']);
  });

  it('are not made again after they were undone', async () => {
    await point();
    const saveId = await point({ seen: seen(), machineId: silverId });
    const jobId = database.select().from(job).where(inArray(job.type, savingTypes)).all().at(-1)?.id ?? '';
    const again = () =>
      runJobAgain(
        database,
        { jobId, login: null, tryAnyway: false },
        { actor, settings: parseWebSettings(process.env) },
      );
    // An undo that never began leaves everything as it was.
    const cancelled = undo(saveId);
    if (!cancelled.ok) throw new Error(cancelled.problem);
    database.update(job).set({ status: 'cancelled' }).where(eq(job.id, cancelled.jobId)).run();
    expect(again()).toMatchObject({ ok: true });
    await runSave();
    undo(saveId);
    await runSave();
    expect(again()).toMatchObject({
      ok: false,
      problem: expect.stringContaining('You undid') as string,
    });
  });

  it('say so when one record is for the internet and the other for Tailscale only', async () => {
    await point();
    pointName(database, pointing({ seen: seen(), reach: 'tailnet' }), actor);
    let made = 0;
    porkbun.beforeAnswer = () => {
      made += 1;
      if (made === 1) porkbun.changesAre = 'refused';
    };
    await expect(runSave()).rejects.toThrow();
    expect(present()).toEqual(['A photos.example.com 100.64.0.20', 'AAAA photos.example.com 2001:db8::20']);
    const { reach, findings } = nameOf('photos.example.com');
    expect(reach).toBeNull();
    expect(findings).toContain('mixed_reach');
  });

  it('are not undone to an address that the machine has lost', async () => {
    await point({ addresses: { ipv4: addressIdOf('192.0.2.21'), ipv6: null } });
    const saveId = await point({ seen: seen(), machineId: silverId, addresses: ipv4Only });
    database.delete(machineAddress).where(eq(machineAddress.address, '192.0.2.21')).run();
    expect(undo(saveId)).toMatchObject({ ok: false, problem: expect.stringContaining('192.0.2.21') as string });
  });
});

describe('other records', () => {
  const save = (values: Partial<OtherRecordInput>) =>
    saveOtherRecord(
      database,
      saveOtherRecordSchema.parse({
        domainId,
        seen: null,
        type: 'TXT',
        name: 'hello',
        content: 'some text',
        prio: null,
        ttl: 600,
        isEmailConfirmed: false,
        ...values,
      }),
      actor,
    );
  const other = () => {
    const [record] = page().others;
    if (!record) throw new Error('There is no record');
    return record;
  };

  it('are added, changed, deleted and brought back', async () => {
    expect(save({})).toMatchObject({ ok: true });
    await runSave();
    expect(save({ seen: asSeen(other()), content: 'other text', ttl: 3600 })).toMatchObject({ ok: true });
    await runSave();
    expect(porkbun.records).toMatchObject([{ type: 'TXT', content: 'other text', ttl: '3600' }]);
    deleteRecords(database, { records: [asSeen(other())], isEmailConfirmed: false }, actor);
    const saveId = await runSave();
    expect(porkbun.records).toEqual([]);
    undo(saveId);
    await runSave();
    expect(porkbun.records).toMatchObject([{ type: 'TXT', content: 'other text', ttl: '3600' }]);
  });

  it.each([
    { type: 'MX', name: '', content: 'mail.example.net', prio: 10 },
    { type: 'TXT', name: '', content: 'v=spf1 -all' },
    { type: 'TXT', name: '_dmarc', content: 'anything' },
  ] as const)('ask once more when they are for email: $type $name', async (values) => {
    expect(save(values)).toMatchObject({ ok: false, problem: expect.stringContaining('email') as string });
    expect(save({ ...values, isEmailConfirmed: true })).toMatchObject({ ok: true });
    const saveId = await runSave();
    expect(deleteRecords(database, { records: [asSeen(other())], isEmailConfirmed: false }, actor)).toMatchObject({
      ok: false,
    });
    expect(undo(saveId)).toMatchObject({ ok: false });
  });

  it('are refused when the TTL was changed at Porkbun since the page was loaded', async () => {
    save({});
    await runSave();
    const seen = asSeen(other());
    porkbun.records.forEach((record) => (record.ttl = '7200'));
    await read();
    expect(save({ seen, content: 'other text' })).toMatchObject({ ok: false });
  });

  it('are refused when the TTL was changed at Porkbun and not read yet, and only when the TTL is what changes', async () => {
    save({});
    await runSave();
    const seen = asSeen(other());
    porkbun.records.forEach((record) => (record.ttl = '7200'));
    save({ seen, ttl: 3600 });
    await expect(runSave()).rejects.toThrow(
      'The TTL of TXT hello.example.com was changed outside Fleet: it was 600, and now it is 7200',
    );
    expect(porkbun.records).toMatchObject([{ ttl: '7200' }]);
    save({ seen, content: 'other text' });
    await runSave();
    expect(porkbun.records).toMatchObject([{ content: 'other text', ttl: '7200' }]);
  });

  it('show in the history and the events what changed besides the value', async () => {
    save({});
    await runSave();
    save({ seen: asSeen(other()), ttl: 3600 });
    const saveId = await runSave();
    save({ seen: asSeen(other()), name: 'welcome', ttl: 3600 });
    await runSave();
    save({ type: 'MX', name: '', content: 'mail.example.net', prio: 10, isEmailConfirmed: true });
    await runSave();
    const mail = page().others.find(({ type }) => type === 'MX');
    if (!mail) throw new Error('There is no MX record');
    save({ seen: asSeen(mail), type: 'MX', name: '', content: 'mail.example.net', prio: 20, isEmailConfirmed: true });
    await runSave();
    expect(page().history.map(({ changes }) => changes[0])).toMatchObject([
      { before: '10 mail.example.net', after: '20 mail.example.net', ttls: null },
      { before: null, after: '10 mail.example.net' },
      { name: 'welcome.example.com', formerName: 'hello.example.com', ttls: null },
      { before: 'some text', after: 'some text', ttls: { before: 600, after: 3600 }, formerName: null },
      { before: null, after: 'some text', ttls: null },
    ]);
    const messages = database.select().from(event).where(eq(event.type, 'dns_changed')).all();
    expect(messages.map(({ message }) => message)).toEqual(
      expect.arrayContaining([
        'TXT hello.example.com: some text (TTL 600) → some text (TTL 3600)',
        'TXT welcome.example.com, before hello.example.com: some text → some text',
        'MX example.com: 10 mail.example.net → 20 mail.example.net',
      ]),
    );
    porkbun.records.forEach((record) => (record.ttl = '7200'));
    await read();
    expect(undo(saveId)).toMatchObject({ ok: false, problem: expect.stringContaining('changed again') as string });
  });

  it('say what differs when only the priority or the name was changed at Porkbun', async () => {
    const mail = { type: 'MX', name: '', content: 'mail.example.net', prio: 10, isEmailConfirmed: true } as const;
    save(mail);
    await runSave();
    const seen = asSeen(other());
    const change = (values: { prio?: string; name?: string }) => Object.assign(porkbun.records[0] ?? {}, values);
    change({ prio: '20' });
    save({ ...mail, seen, content: 'other.example.net' });
    await expect(runSave()).rejects.toThrow(
      'it was 10 mail.example.net, and now it is MX example.com with the value 20 mail',
    );
    await read();
    change({ name: 'sub.example.com' });
    await read();
    const outside = page().others[0]?.outside;
    if (outside?.state !== 'changed') throw new Error('Nothing was noticed');
    const { state: _, ...now } = outside;
    settleOutsideChange(database, { recordId: other().id, choice: 'keep', seen: now, isEmailConfirmed: true }, actor);
    const messages = database.select().from(event).where(eq(event.type, 'dns_changed')).all();
    expect(messages.map(({ message }) => message)).toEqual(
      expect.arrayContaining([
        'MX example.com was changed outside Fleet: 10 mail.example.net → 20 mail.example.net',
        'MX example.com was changed outside Fleet: 10 mail.example.net → MX sub.example.com with 20 mail.example.net',
        'MX example.com: kept MX sub.example.com with 20 mail.example.net, which was set outside Fleet',
      ]),
    );
  });

  it('cannot be an alias of themselves', () => {
    const problem = expect.stringContaining('alias of itself') as string;
    expect(save({ type: 'CNAME', content: 'Hello.example.com.' })).toMatchObject({ ok: false, problem });
    expect(save({ type: 'ALIAS', name: '', content: 'example.com' })).toMatchObject({ ok: false, problem });
  });

  it('get what the last of two saves says, when the first one was cut off', async () => {
    save({});
    await runSave();
    const seen = asSeen(other());
    // The TTL only, by both.
    save({ seen, ttl: 3600 });
    await cutOff();
    save({ seen, ttl: 1800 });
    await runSave();
    expect(porkbun.records.find(({ type }) => type === 'TXT')).toMatchObject({ content: 'some text', ttl: '1800' });
    // The value by both, and the TTL by the second one.
    const now = { ...seen, ttl: 1800 };
    save({ seen: now, content: 'new text', ttl: 1800 });
    await cutOff();
    save({ seen: now, content: 'new text', ttl: 7200 });
    await runSave();
    expect(porkbun.records.find(({ type }) => type === 'TXT')).toMatchObject({ content: 'new text', ttl: '7200' });
  });

  it('cannot lead back to themselves over a wildcard', async () => {
    const refused = { ok: false, problem: expect.stringContaining('would point back to itself') as string };
    const alias = (name: string, target: string, seen: SeenRecord | null = null) =>
      save({ type: 'CNAME', name, content: target, seen });
    // Nothing has this name, so the wildcard itself answers for it.
    expect(alias('*', 'one.example.com')).toMatchObject(refused);
    expect(alias('*', 'one.example.com')).toMatchObject({
      problem: expect.stringContaining('Fleet does not know of a record for one.example.com') as string,
    });
    expect(alias('one', 'example.net')).toMatchObject({ ok: true });
    await runSave();
    const one = asSeen(other());
    expect(alias('*', 'one.example.com')).toMatchObject({ ok: true });
    await runSave();
    expect(alias('one', 'two.example.com', one)).toMatchObject(refused);
    // A record of its own is given instead of the wildcard.
    expect(save({ name: 'two' })).toMatchObject({ ok: true });
    await runSave();
    expect(alias('one', 'two.example.com', one)).toMatchObject({ ok: true });
    // The name above exists when only one below it has a record.
    expect(save({ name: 'text.three' })).toMatchObject({ ok: true });
    await runSave();
    expect(alias('one', 'four.three.example.com', one)).toMatchObject({ ok: true });
  });

  it('cannot lead back to themselves over other aliases, also in another domain', async () => {
    const add = async (name: string, content: string) => {
      expect(save({ type: 'CNAME', name, content })).toMatchObject({ ok: true });
      await runSave();
    };
    await add('a', 'b.example.com');
    await add('b', 'c.example.com');
    expect(save({ type: 'CNAME', name: 'c', content: 'A.example.com.' })).toEqual({
      ok: false,
      problem:
        'c.example.com would point back to itself: c.example.com → a.example.com → b.example.com → c.example.com',
    });
    setDomainManaged(database, { domainId: findDomainId('example.dev'), managed: true }, actor);
    porkbun.records.push({ id: '8', type: 'CNAME', name: 'there.example.dev', content: 'c.example.com', ttl: '600' });
    await read();
    expect(save({ type: 'ALIAS', name: 'c', content: 'there.example.dev' })).toMatchObject({ ok: false });
    // Both were queued before either was there.
    save({ type: 'CNAME', name: 'x', content: 'y.example.com' });
    save({ type: 'CNAME', name: 'y', content: 'x.example.com' });
    await runSave(-2);
    await expect(runSave(-1)).rejects.toThrow('would point back to itself');
  });

  it('of type SRV that have no service in their name can be given one', async () => {
    const content = '5 5060 sip.example.net';
    porkbun.records.push({ id: '9', type: 'SRV', name: 'sip.example.com', content, ttl: '600', prio: '1' });
    await read();
    takeOverRecords(database, [other().id], actor);
    expect(save({ seen: asSeen(other()), type: 'SRV', name: '_sip._tcp', content, prio: 1 })).toMatchObject({
      ok: true,
    });
    await runSave();
    expect(present()).toEqual([`SRV _sip._tcp.example.com ${content}`]);
  });

  it('can say that the domain receives no email', () => {
    expect(save({ type: 'MX', name: '', content: '.', prio: 0, isEmailConfirmed: true })).toMatchObject({ ok: true });
  });

  it('cannot be a CNAME beside another record or on the bare domain', async () => {
    save({});
    await runSave();
    expect(save({ type: 'CNAME', content: 'shop.example.net' })).toMatchObject({ ok: false });
    expect(save({ type: 'CNAME', name: '', content: 'shop.example.net' })).toMatchObject({ ok: false });
    expect(save({ type: 'ALIAS', name: '', content: 'shop.example.net' })).toMatchObject({ ok: true });
  });

  it.each([
    { type: 'NS' },
    { type: 'A', content: '192.0.2.20' },
    { type: 'MX', content: 'mail.example.net' },
    { type: 'TXT', prio: 10 },
    { type: 'CAA', content: 'letsencrypt.org' },
    { type: 'SRV', name: '_sip._tcp', content: 'sip.example.net', prio: 1 },
    { type: 'SRV', name: 'sip', content: '5 5060 sip.example.net', prio: 1 },
    { type: 'SRV', name: '_sip', content: '5 5060 sip.example.net', prio: 1 },
    { type: 'SRV', name: '_sip._tcp', content: '5 65536 sip.example.net', prio: 1 },
    { type: 'SRV', name: '_sip._tcp', content: '65536 5060 sip.example.net', prio: 1 },
    { type: 'CAA', content: '256 issue "letsencrypt.org"' },
    { type: 'CNAME', content: 'not a name' },
    { type: 'CNAME', content: '192.0.2.1' },
    { type: 'MX', content: '192.0.2.1', prio: 10 },
    { type: 'SRV', name: '_sip._tcp', content: '5 5060 192.0.2.1', prio: 1 },
    { name: 'a..b' },
    { ttl: 60 },
  ])('are not saved when they make no sense: %o', (values) => {
    expect(() => save(values as Partial<OtherRecordInput>)).toThrow();
    expect(porkbun.changes).toEqual([]);
  });
});

describe('an extra address record of others', () => {
  const addForeign = (id: string, content: string) =>
    porkbun.records.push({ id, type: 'A', name: 'photos.example.com', content, ttl: '600', prio: '0' });
  const foreign = () =>
    page()
      .names.filter(({ owner }) => owner === 'external')
      .flatMap(({ records }) => records);
  const remove = (record: ShownRecord | undefined) =>
    deleteRecords(database, { records: record ? [asSeen(record)] : [], isEmailConfirmed: false }, actor);

  it('can be deleted beside a name of Fleet, which can move again then', async () => {
    await point({ addresses: { ipv4: 'primary', ipv6: null } });
    addForeign('7', '203.0.113.9');
    await read();
    const own = page().names.find(({ owner }) => owner === 'fleet');
    const change = pointing({
      seen: own?.records.map(asSeen),
      machineId: silverId,
      addresses: { ipv4: 'primary', ipv6: null },
    });
    expect(pointName(database, change, actor)).toMatchObject({
      ok: false,
      problem: expect.stringContaining('First delete the records that should not be there') as string,
    });
    expect(remove(foreign()[0])).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.20']);
    expect(pointName(database, change, actor)).toMatchObject({ ok: true });
  });

  it('can be deleted when Fleet manages none of them, and the other one taken over', async () => {
    addForeign('7', '203.0.113.9');
    addForeign('8', '192.0.2.20');
    await read();
    expect(nameOf('photos.example.com').takeOverProblem).toContain('Delete the ones that should not be there');
    remove(foreign().find(({ content }) => content === '203.0.113.9'));
    await runSave();
    expect(present()).toEqual(['A photos.example.com 192.0.2.20']);
    expect(
      takeOverRecords(
        database,
        foreign().map(({ id }) => id),
        actor,
      ),
    ).toEqual({ ok: true });
  });

  it('can be deleted right after another one, or after the name of Fleet', async () => {
    await point({ addresses: { ipv4: 'primary', ipv6: null } });
    addForeign('7', '203.0.113.7');
    addForeign('8', '203.0.113.8');
    await read();
    const [first, second] = foreign();
    expect(remove(first)).toMatchObject({ ok: true });
    expect(remove(page().names.find(({ owner }) => owner === 'fleet')?.records[0])).toMatchObject({ ok: true });
    expect(remove(second)).toMatchObject({ ok: true });
    for (const position of [-3, -2, -1]) await runSave(position);
    expect(present()).toEqual([]);
  });

  it('can be deleted beside a half move, which goes on then', async () => {
    await point();
    addAddress(silverId, '2001:db8::30');
    const seen = nameOf('photos.example.com').records.map(asSeen);
    expect(pointName(database, pointing({ seen, machineId: silverId }), actor)).toMatchObject({ ok: true });
    await cutOff();
    addForeign('7', '203.0.113.9');
    await read();
    expect(remove(foreign()[0])).toMatchObject({ ok: true });
    await runSave(-1);
    await runSave(-2);
    expect(present()).toEqual(['A photos.example.com 192.0.2.30', 'AAAA photos.example.com 2001:db8::30']);
  });

  it('is not deleted by a job from before the owner took it over', async () => {
    addForeign('7', '203.0.113.9');
    await read();
    remove(foreign()[0]);
    expect(takeOverRecords(database, [foreign()[0]?.id ?? ''], actor)).toEqual({ ok: true });
    await expect(runSave()).rejects.toThrow('You made a different choice');
    expect(present()).toHaveLength(1);
  });

  it('is settled after Managed was turned off and on while the answer was missing', async () => {
    addForeign('7', '203.0.113.9');
    await read();
    remove(foreign()[0]);
    porkbun.beforeAnswer = () => {
      throw new Error('The answer is lost');
    };
    await expect(runSave()).rejects.toThrow('cannot be reached');
    setDomainManaged(database, { domainId, managed: false }, actor);
    setDomainManaged(database, { domainId, managed: true }, actor);
    await read();
    expect(page().history[0]?.changes).toMatchObject([{ result: 'succeeded', after: null }]);
    expect(foreign()).toEqual([]);
  });

  it('is not deleted when it is another one by now, and a nameserver never', async () => {
    addForeign('7', '203.0.113.9');
    porkbun.records.push({ id: '9', type: 'NS', name: 'example.com', content: 'maceio.porkbun.com', ttl: '86400' });
    await read();
    remove(foreign()[0]);
    porkbun.records.forEach((record) => {
      if (record.id === '7') record.content = '203.0.113.10';
    });
    await expect(runSave()).rejects.toThrow('was changed outside Fleet');
    await read();
    porkbun.records.forEach((record) => {
      if (record.id === '7') record.content = '203.0.113.9';
    });
    // The row is behind, and the history would get its value.
    await expect(runSave()).rejects.toThrow('was changed outside Fleet after this job was queued');
    expect(remove(page().others.find(({ type }) => type === 'NS'))).toMatchObject({ ok: false });
    expect(present()).toHaveLength(2);
  });
});

describe('two managed domains', () => {
  let otherId: string;
  beforeEach(async () => {
    otherId = findDomainId('example.dev');
    setDomainManaged(database, { domainId: otherId, managed: true }, actor);
    porkbun.records.push({
      id: '5',
      type: 'TXT',
      name: 'hello.example.dev',
      content: 'a text',
      ttl: '600',
      prio: null,
    });
    await read();
  });
  const foreignRow = () => {
    const row = readDomainList(database, settings).domains.find(({ id }) => id === otherId)?.others[0];
    if (!row) throw new Error('There is no record');
    return row;
  };

  it('keep their records apart, also when an ID of one is sent with the other', async () => {
    expect(takeOverRecords(database, [foreignRow().id], actor)).toEqual({ ok: true });
    const seen = asSeen(foreignRow());
    const record = { seen, type: 'TXT', content: 'other', prio: null, ttl: 600, isEmailConfirmed: false } as const;
    expect(saveOtherRecord(database, { ...record, domainId, name: 'hello' }, actor)).toMatchObject({ ok: false });
    await point({ addresses: { ipv4: 'primary', ipv6: null } });
    const mixed = [seen, ...nameOf('photos.example.com').records.map(asSeen)];
    expect(deleteRecords(database, { records: mixed, isEmailConfirmed: false }, actor)).toMatchObject({ ok: false });
    expect(
      takeOverRecords(
        database,
        mixed.map(({ recordId }) => recordId),
        actor,
      ),
    ).toMatchObject({ ok: false });
    expect(pointName(database, pointing({ domainId: otherId, seen: mixed.slice(1) }), actor)).toMatchObject({
      ok: false,
    });
  });

  it('get the record that was made for each of them', async () => {
    const add = (id: string) =>
      saveOtherRecord(
        database,
        {
          domainId: id,
          seen: null,
          type: 'TXT',
          name: 'both',
          content: 'x',
          prio: null,
          ttl: 600,
          isEmailConfirmed: false,
        },
        actor,
      );
    add(otherId);
    await runSave();
    expect(porkbun.records.map(({ name }) => name)).toEqual(['hello.example.dev', 'both.example.dev']);
    add(domainId);
    await runSave();
    expect(porkbun.records.map(({ name }) => name)).toContain('both.example.com');
    expect(readDomainList(database, settings).history).toHaveLength(2);
  });
});

it('neither edits, deletes nor undoes the names of a machine', async () => {
  const base = findDomainId('example.dev');
  expect(await publishMachineNames(database, settings, { machineId: copperId, actor, signal })).toMatchObject({
    status: 'succeeded',
  });
  await read();
  const shown = readDomainList(database, settings);
  const row = shown.domains.find(({ id }) => id === base);
  const seen = row?.names.find(({ name }) => name === 'copper.example.dev')?.records.map(asSeen) ?? [];
  expect(seen).toHaveLength(2);
  const before = porkbun.records.map((record) => ({ ...record }));
  const jobs = database.select().from(job).all().length;
  expect(
    pointName(database, pointing({ domainId: base, name: 'copper', seen, machineId: silverId }), actor),
  ).toMatchObject({
    ok: false,
    problem: expect.stringContaining('follow the machine') as string,
  });
  expect(deleteRecords(database, { records: seen, isEmailConfirmed: false }, actor)).toMatchObject({ ok: false });
  const alias = row?.others.find(({ type }) => type === 'CNAME');
  expect(
    deleteRecords(database, { records: alias ? [asSeen(alias)] : [], isEmailConfirmed: false }, actor),
  ).toMatchObject({ ok: false });
  expect(undo(shown.history[0]?.saveId ?? '')).toMatchObject({
    ok: false,
    problem: 'Machine names follow the machine and cannot be undone here',
  });
  expect(porkbun.records).toEqual(before);
  expect(database.select().from(job).all()).toHaveLength(jobs);
});

describe('an address that changed', () => {
  const changeAddress = (from: string, to: string) =>
    database.update(machineAddress).set({ address: to }).where(eq(machineAddress.address, from)).run();

  it('is offered for every record that uses it, and changed in one step', async () => {
    await point();
    await point({ name: 'music', addresses: { ipv4: 'primary', ipv6: null } });
    await point({ name: 'client', addresses: { ipv4: addressIdOf('192.0.2.21'), ipv6: null } });
    expect(listOutdatedRecords(database)).toEqual([]);
    changeAddress('192.0.2.20', '192.0.2.40');
    const outdated = listOutdatedRecords(database);
    expect(outdated.map(({ name, content, newAddress }) => [name, content, newAddress])).toEqual([
      ['music.example.com', '192.0.2.20', '192.0.2.40'],
      ['photos.example.com', '192.0.2.20', '192.0.2.40'],
    ]);
    const records = outdated.map(({ recordId, newAddress }) => ({ recordId, newAddress }));
    expect(updateAddresses(database, { records }, actor)).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toEqual([
      'A client.example.com 192.0.2.21',
      'A music.example.com 192.0.2.40',
      'A photos.example.com 192.0.2.40',
      'AAAA photos.example.com 2001:db8::20',
    ]);
    expect(listOutdatedRecords(database)).toEqual([]);
    expect(updateAddresses(database, { records }, actor)).toMatchObject({ ok: false });
  });
});

describe('the history', () => {
  it('has a change of several domains once, and keeps the changes of a quiet domain beside a busy one', () => {
    const otherId = findDomainId('example.dev');
    const add = (ofDomain: string, saveId: string, minute: number) =>
      database
        .insert(dnsChange)
        .values({
          domainId: ofDomain,
          saveId,
          after: { type: 'TXT', name: '', content: saveId, ttl: 600, prio: null },
          reason: saveId,
          actor,
          result: 'succeeded',
          changedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
        })
        .run();
    add(otherId, 'quiet', 0);
    add(domainId, 'both', 1);
    add(otherId, 'both', 1);
    for (let index = 0; index < 59; index += 1) add(domainId, `busy ${index}`, 2 + index);
    const { history } = readDomainList(database, settings);
    expect(history).toHaveLength(61);
    expect(history.at(0)).toMatchObject({ reason: 'busy 58', domainNames: ['example.com'] });
    expect(history.at(-2)).toMatchObject({
      reason: 'both',
      changes: [{ name: 'example.com' }, { name: 'example.dev' }],
    });
    expect(history.at(-1)).toMatchObject({ reason: 'quiet', domainNames: ['example.dev'] });
  });

  it('keeps before and after of everything, and says when it cannot be undone', async () => {
    porkbun.records.push({
      id: '1',
      type: 'A',
      name: 'old.example.com',
      content: '192.0.2.20',
      ttl: '600',
      prio: '0',
    });
    await read();
    const old = nameOf('old.example.com');
    takeOverRecords(
      database,
      old.records.map(({ id }) => id),
      actor,
    );
    await point({
      name: 'old',
      seen: nameOf('old.example.com').records.map(asSeen),
      machineId: silverId,
      addresses: { ipv4: 'primary', ipv6: null },
    });
    await point({
      name: 'old',
      seen: nameOf('old.example.com').records.map(asSeen),
      addresses: { ipv4: 'primary', ipv6: null },
    });
    const [last, first] = page().history;
    expect(last).toMatchObject({
      reason: 'Point old.example.com at copper',
      actor,
      undoProblem: null,
      changes: [{ before: '192.0.2.30', after: '192.0.2.20', result: 'succeeded' }],
    });
    expect(first?.undoProblem).toContain('changed again');
  });

  it('does not undo a change whose answer was lost before it is known what happened', async () => {
    pointName(database, pointing({ addresses: { ipv4: 'primary', ipv6: null } }), actor);
    porkbun.beforeAnswer = () => {
      throw new Error('The answer is lost');
    };
    await expect(runSave()).rejects.toThrow('cannot be reached');
    const saveId = database.select().from(dnsChange).get()?.saveId ?? '';
    expect(undo(saveId)).toMatchObject({ ok: false, problem: expect.stringContaining('Read now') as string });
    porkbun.beforeAnswer = () => undefined;
    await read();
    expect(undo(saveId)).toMatchObject({ ok: true });
    await runSave();
    expect(present()).toEqual([]);
  });

  it('does not undo in a domain that Fleet does not manage any more', async () => {
    const saveId = await point();
    setDomainManaged(database, { domainId, managed: false }, actor);
    expect(undo(saveId)).toMatchObject({ ok: false });
  });
});
