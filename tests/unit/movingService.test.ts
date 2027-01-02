import { and, eq, ne } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsRecord, domain, job, jobStep, machine } from '../../src/server/database/schema';
import { applyChanges } from '../../src/server/dns/applyChanges';
import { setDomainManaged } from '../../src/server/dns/changeDomains';
import { pointName, saveOtherRecord, undoSave } from '../../src/server/dns/changeNames';
import { readDomainList } from '../../src/server/dns/domainPages';
import { readDomains } from '../../src/server/dns/readDomains';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { cancelJob, runJobAgain } from '../../src/server/jobs/changeJobs';
import { claimJob, endInterruptedJobs, type Job } from '../../src/server/jobs/claimJob';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { addAddressTo } from '../../src/server/machines/addresses';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { jobStepKeys, pointNameSchema, type Pointing } from '../../src/shared';
import { askDnsServer, findNameserver, publicDnsServers } from '../../src/worker/domains/askDns';
import { askSite, type SiteAnswer } from '../../src/worker/domains/askSite';
import { testSite } from '../../src/worker/domains/testSite';
import type { JobContext } from '../../src/worker/jobContext';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { probePort } from '../../src/worker/ssh';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));
vi.mock('../../src/worker/domains/askDns', async (load) => ({
  ...(await load<typeof import('../../src/worker/domains/askDns')>()),
  askDnsServer: vi.fn(),
  findNameserver: vi.fn(),
}));
vi.mock('../../src/worker/domains/askSite', () => ({ askSite: vi.fn() }));
vi.mock('../../src/worker/ssh', async (load) => ({
  ...(await load<typeof import('../../src/worker/ssh')>()),
  probePort: vi.fn(),
}));

const actor = 'owner@example.dev';
const minute = 60_000;
const working: SiteAnswer = { protocol: 'https', status: 200, certificateProblem: null };
let database: Database;
let settings: WorkerSettings;
let porkbun: FakePorkbun;
/** Has IPv4 and IPv6. */
let copperId: string;
/** Has IPv4 only. */
let silverId: string;
let domainId: string;
/** What each public DNS server gives, or null when it does not answer. By default what is at Porkbun. */
let publicDns: (server: string, type: string) => string[] | null;
/** The same for the nameservers of the domain. */
let ownDns: (server: string, type: string) => string[] | null;
const nameservers: Record<string, string> = {
  'curitiba.porkbun.com': '192.0.2.53',
  'maceio.porkbun.com': '192.0.2.54',
};
/** What each address answers when it is asked for the site. */
let sites: Record<string, SiteAnswer>;

const isPublic = (server: string) => publicDnsServers.some((one) => one === server);
const wereAskedInPublic = () => vi.mocked(askDnsServer).mock.calls.some(([server]) => isPublic(server));
const atPorkbun = (type: string) =>
  porkbun.records.filter((record) => record.type === type).map(({ content }) => content);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  porkbun = await startFakePorkbun();
  onTestFinished(() => porkbun.stop());
  porkbun.domains.push({ name: 'example.com', apiAccess: 1 });
  settings = parseWorkerSettings({
    NODE_ENV: 'production',
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_PORKBUN_ADDRESS: porkbun.address,
  });
  await savePorkbunKeys(database, settings, exampleKeys, actor);
  const { addMachine } = prepareMachines(database);
  copperId = addMachine({ name: 'copper', identifier: 'app01.nyc', sequence: 1, lifecycle: 'active' }).id;
  silverId = addMachine({ name: 'silver', identifier: 'app02.nyc', sequence: 2, lifecycle: 'active' }).id;
  const addresses = { [copperId]: ['203.0.113.20', '2001:db8::20'], [silverId]: ['203.0.113.30'] };
  database.transaction((transaction) => {
    for (const [machineId, ofMachine] of Object.entries(addresses)) {
      for (const address of ofMachine) {
        addAddressTo(transaction, { machineId, address, label: null, hosting: 'provider' });
      }
    }
  });
  for (const content of Object.keys(nameservers)) {
    porkbun.records.push({ id: content, name: 'example.com', type: 'NS', content, ttl: '86400', prio: null });
  }
  const { signal } = new AbortController();
  await readDomains(database, settings, signal);
  domainId = database.select().from(domain).where(eq(domain.name, 'example.com')).get()?.id ?? '';
  setDomainManaged(database, { domainId, managed: true }, actor);
  publicDns = (_, type) => atPorkbun(type);
  ownDns = (_, type) => atPorkbun(type);
  sites = { '203.0.113.20': working, '2001:db8::20': working, '203.0.113.30': working };
  vi.mocked(askDnsServer).mockImplementation((server, { type }) =>
    Promise.resolve((isPublic(server) ? publicDns : ownDns)(server, type)),
  );
  vi.mocked(findNameserver).mockImplementation((host) => Promise.resolve([nameservers[host] ?? '192.0.2.55']));
  vi.mocked(askSite).mockImplementation((_, address) => Promise.resolve(sites[address] ?? null));
  vi.mocked(probePort).mockResolvedValue('open');
  // The first reading of the records, which is a job too.
  await work();
});

const textRecord = { type: 'TXT' as const, seen: null, prio: null, ttl: 600, isEmailConfirmed: false };
const photos = () =>
  readDomainList(database, settings)
    .domains.flatMap(({ names }) => names)
    .find(({ name }) => /photos/.test(name));
function point(values: Partial<Pointing> = {}) {
  const seen = (photos()?.records ?? []).map(({ id, type, name, content, prio, ttl }) => ({
    recordId: id,
    type,
    name,
    content,
    prio,
    ttl,
  }));
  const pointing = pointNameSchema.parse({
    domainId,
    seen,
    name: 'photos',
    machineId: copperId,
    runsOnMachineId: null,
    reach: 'internet',
    addresses: { ipv4: 'primary', ipv6: 'primary' },
    ...values,
  });
  const result = pointName(database, pointing, actor);
  if (!result.ok) throw new Error(result.problem);
  return result.jobId;
}
const move = () => point({ machineId: silverId, addresses: { ipv4: 'primary', ipv6: null } });

async function work(stopping = new AbortController().signal) {
  const claimed = claimJob(database, Object.keys(jobStepKeys));
  if (!claimed) return false;
  await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping });
  return true;
}
const read = (jobId: string) => {
  const page = readJob(database, jobId, settings);
  if (!page) throw new Error('There is no job');
  return page;
};
const stepOf = (jobId: string, key: string) =>
  read(jobId).steps[jobStepKeys.point_name.findIndex((one) => one === key)];
/** Until the job has asked public DNS for the first time, after two looks at the nameservers. */
async function workAndLook() {
  await work();
  for (let look = 0; look < 2; look += 1) {
    pass(5000);
    await work();
  }
  // The site is asked in a place of its own.
  await work();
}
const pass = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);
/** Lets time go by until the job has ended, and returns how many minutes that took. */
async function finish(jobId: string) {
  const begin = Date.now();
  while (read(jobId).isActive) {
    await work();
    pass(15_000);
    if (Date.now() - begin > 60 * minute) throw new Error('The job does not end');
  }
  return Math.round((Date.now() - begin) / minute);
}

describe('moving a service', () => {
  it('changes both records, sees them in public DNS and tests the site', async () => {
    await finish(point());
    const jobId = move();
    await workAndLook();
    expect([atPorkbun('A'), atPorkbun('AAAA')]).toEqual([['203.0.113.30'], []]);
    expect(read(jobId)).toMatchObject({ state: 'succeeded', move: { machineName: 'copper', problem: null } });
    expect(stepOf(jobId, 'wait_for_dns')?.note).toContain('agree');
    expect(stepOf(jobId, 'test_site')?.note).toBe(
      '203.0.113.30 responds for photos.example.com with 200 over HTTPS, and 203.0.113.20 with 200 over HTTPS',
    );
  });

  it('waits outside the queue until all servers agree, and asks no public one about the removed AAAA record', async () => {
    await finish(point());
    let hasChange = false;
    publicDns = (server, type) => (server === '9.9.9.9' && !hasChange ? ['203.0.113.20'] : atPorkbun(type));
    vi.mocked(askDnsServer).mockClear();
    const jobId = move();
    await workAndLook();
    expect(read(jobId)).toMatchObject({ state: 'running', isActive: true });
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'running',
      note: "Porkbun's nameservers have it; waiting for public DNS. 9.9.9.9 still returns 203.0.113.20 for A",
    });
    expect(stepOf(jobId, 'test_site')?.state).toBe('pending');
    expect(await work()).toBe(false);
    pass(3 * minute);
    await work();
    expect(read(jobId).isActive).toBe(true);
    hasChange = true;
    pass(minute);
    await work();
    await work();
    const asked = vi.mocked(askDnsServer).mock.calls.map(([server, { type }]) => `${isPublic(server)} ${type}`);
    expect(new Set(asked)).toEqual(new Set(['true A', 'false A', 'false AAAA']));
    expect(read(jobId).state).toBe('succeeded');
    expect(readJobLog(database, jobId, null).lines.map(({ text }) => text)).toEqual(
      expect.arrayContaining([expect.stringContaining('After 3 minutes: Porkbun')]),
    );
  });

  it('asks no public server before all nameservers of the domain have the new addresses', async () => {
    let isPublished = false;
    ownDns = (server, type) => (server === '192.0.2.54' && !isPublished ? [] : atPorkbun(type));
    const jobId = point();
    await work();
    // Not even the nameservers are asked right after the change.
    expect(askDnsServer).not.toHaveBeenCalled();
    pass(5000);
    await work();
    expect(stepOf(jobId, 'wait_for_dns')?.note).toBe(
      "Waiting for Porkbun's nameservers. maceio.porkbun.com still returns no address for A. " +
        'maceio.porkbun.com still returns no address for AAAA',
    );
    expect(wereAskedInPublic()).toBe(false);
    isPublished = true;
    await finish(jobId);
    expect(wereAskedInPublic()).toBe(true);
    expect(read(jobId).state).toBe('succeeded');
  });

  it('asks public servers only after two looks in a row with the new addresses, at least 5 seconds apart', async () => {
    let isOld = false;
    ownDns = (server, type) => (server === '192.0.2.54' && isOld ? [] : atPorkbun(type));
    const jobId = point();
    await work();
    pass(5000);
    const lookAfter = async (milliseconds: number) => {
      vi.mocked(askDnsServer).mockClear();
      expect(await work()).toBe(true);
      expect(askDnsServer).toHaveBeenCalled();
      const wasPublicAsked = wereAskedInPublic();
      // Nothing happens before its time.
      pass(milliseconds - 1);
      expect(await work()).toBe(false);
      pass(1);
      return wasPublicAsked;
    };
    expect(await lookAfter(5000)).toBe(false);
    expect(stepOf(jobId, 'wait_for_dns')?.note).toContain('queries them once more before public DNS');
    // One of them gives the old answer again, so the count starts anew.
    isOld = true;
    expect(await lookAfter(15_000)).toBe(false);
    isOld = false;
    expect(await lookAfter(5000)).toBe(false);
    await work();
    expect(wereAskedInPublic()).toBe(true);
    await finish(jobId);
    expect(read(jobId).state).toBe('succeeded');
  });

  it('counts the 5 seconds also when the worker looks again earlier, and looks once more after 20 minutes', async () => {
    ownDns = () => [];
    const jobId = point();
    await work();
    for (let look = 0; look < 79; look += 1) {
      pass(15_000);
      await work();
    }
    pass(20_000);
    expect(read(jobId).isActive).toBe(true);
    ownDns = (_, type) => atPorkbun(type);
    await work();
    expect(read(jobId).isActive).toBe(true);
    pass(2000);
    const row = database.select().from(job).where(eq(job.id, jobId)).get();
    const { notBefore: _, ...parameters } = jobParametersSchema.parse(row?.parameters);
    database.update(job).set({ parameters }).where(eq(job.id, jobId)).run();
    await work();
    expect(wereAskedInPublic()).toBe(false);
    pass(3000);
    await work();
    expect(wereAskedInPublic()).toBe(true);
    expect(stepOf(jobId, 'wait_for_dns')?.state).toBe('succeeded');
  });

  it.each(['killed', 'run again'])('starts to count the looks again after the job was %s', async (how) => {
    const jobId = point();
    await work();
    pass(5000);
    await work();
    expect(stepOf(jobId, 'wait_for_dns')?.note).toContain('queries them once more');
    if (how === 'killed') {
      database.update(job).set({ status: 'running' }).where(eq(job.id, jobId)).run();
      const isWait = and(eq(jobStep.jobId, jobId), eq(jobStep.key, 'wait_for_dns'));
      database.update(jobStep).set({ status: 'running' }).where(isWait).run();
      expect(endInterruptedJobs(database, () => undefined)).toBe(1);
    } else {
      cancelJob(database, jobId, { actor, settings });
      const again = { jobId, login: null, tryAnyway: false };
      expect(runJobAgain(database, again, { actor, settings })).toMatchObject({ ok: true });
    }
    expect(read(jobId).state).toBe('queued');
    for (let look = 0; look < 2; look += 1) {
      await work();
      pass(5000);
    }
    expect(wereAskedInPublic()).toBe(false);
    await work();
    expect(wereAskedInPublic()).toBe(true);
  });

  it('counts the 5 seconds from the last answer of the first look', async () => {
    const jobId = point();
    await work();
    pass(5000);
    vi.mocked(askDnsServer).mockImplementationOnce((_, { type }) => {
      pass(4000);
      return Promise.resolve(atPorkbun(type));
    });
    await work();
    // The worker looks again early, 6 seconds after the first look began.
    pass(2000);
    const row = database.select().from(job).where(eq(job.id, jobId)).get();
    const { notBefore: _, ...parameters } = jobParametersSchema.parse(row?.parameters);
    database.update(job).set({ parameters }).where(eq(job.id, jobId)).run();
    await work();
    expect(wereAskedInPublic()).toBe(false);
    pass(3000);
    await work();
    expect(wereAskedInPublic()).toBe(true);
  });

  it('does not count the time that the second look takes', async () => {
    const jobId = point();
    await work();
    pass(5000);
    await work();
    // Early, and slow.
    pass(2000);
    const row = database.select().from(job).where(eq(job.id, jobId)).get();
    const { notBefore: _, ...parameters } = jobParametersSchema.parse(row?.parameters);
    database.update(job).set({ parameters }).where(eq(job.id, jobId)).run();
    vi.mocked(askDnsServer).mockImplementationOnce((_server, { type }) => {
      pass(4000);
      return Promise.resolve(atPorkbun(type));
    });
    await work();
    expect(wereAskedInPublic()).toBe(false);
  });

  it('asks no public server about a name that was changed again during the look', async () => {
    const jobId = point();
    await work();
    pass(5000);
    await work();
    pass(5000);
    vi.mocked(askDnsServer).mockImplementationOnce((_, { type }) => {
      const given = atPorkbun(type);
      database.update(dnsRecord).set({ content: '203.0.113.30' }).where(eq(dnsRecord.type, 'A')).run();
      return Promise.resolve(given);
    });
    await work();
    expect(wereAskedInPublic()).toBe(false);
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'skipped',
      note: expect.stringContaining('have changed since this job set them') as string,
    });
  });

  it.each(['silent', 'unknown', 'not read'])('asks no public server when the nameservers are %s', async (state) => {
    if (state === 'silent') ownDns = () => null;
    if (state === 'unknown') vi.mocked(findNameserver).mockResolvedValue([]);
    if (state === 'not read') database.delete(dnsRecord).where(eq(dnsRecord.type, 'NS')).run();
    const jobId = point();
    await finish(jobId);
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'skipped',
      note: expect.stringMatching(/do not agree yet after 20 minutes.*does not respond|no nameservers/) as string,
    });
    expect(wereAskedInPublic()).toBe(false);
  });

  it('goes on without a nameserver that stays silent, when two others have the change', async () => {
    const four = ['curitiba', 'fortaleza', 'maceio', 'salvador'].map((host, index) => ({
      host: `${host}.porkbun.com`,
      address: `192.0.2.${53 + index}`,
    }));
    porkbun.records = porkbun.records.filter(({ type }) => type !== 'NS');
    for (const { host } of four) {
      porkbun.records.push({ id: host, name: 'example.com', type: 'NS', content: host, ttl: '86400', prio: null });
    }
    await readDomains(database, settings, new AbortController().signal);
    vi.mocked(findNameserver).mockImplementation((host) =>
      Promise.resolve([four.find((one) => one.host === host)?.address ?? '']),
    );
    let isOldAt = '192.0.2.54';
    let isSilent = true;
    ownDns = (server, type) => (server === '192.0.2.56' && isSilent ? null : server === isOldAt ? [] : atPorkbun(type));
    const jobId = point();
    await work();
    pass(5000);
    for (let look = 0; look < 6; look += 1) {
      await work();
      pass(15_000);
    }
    // One that answers with the old value is waited for, however long another one is silent.
    expect(wereAskedInPublic()).toBe(false);
    isOldAt = '';
    await work();
    pass(5000);
    expect(stepOf(jobId, 'wait_for_dns')?.note).toMatch(/queries them once more.*Without salvador/);
    // One that was given up and answers again has to give the new addresses twice too.
    isSilent = false;
    await work();
    expect(wereAskedInPublic()).toBe(false);
    isSilent = true;
    pass(5000);
    await work();
    expect(wereAskedInPublic()).toBe(false);
    for (let look = 0; look < 2; look += 1) {
      pass(15_000);
      await work();
    }
    expect(wereAskedInPublic()).toBe(true);
    await finish(jobId);
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'succeeded',
      note: expect.stringContaining('Without salvador.porkbun.com, which did not respond 3 times') as string,
    });

    const soon = move();
    expect(await finish(soon)).toBeLessThanOrEqual(2);
    // Two that say nothing leave two, and three leave too few.
    ownDns = (server, type) => (server === '192.0.2.53' ? atPorkbun(type) : null);
    const alone = point();
    expect(await finish(alone)).toBeGreaterThanOrEqual(20);
    expect(stepOf(alone, 'wait_for_dns')?.state).toBe('skipped');
  });

  it('waits for the reading after Managed was turned off and on', async () => {
    const jobId = point();
    await work();
    setDomainManaged(database, { domainId, managed: false }, actor);
    setDomainManaged(database, { domainId, managed: true }, actor);
    // The reading comes later than the look.
    const reading = database.select().from(job).where(eq(job.status, 'queued')).all();
    const { id = '' } = reading.find(({ type }) => type === 'read_domains') ?? {};
    database.update(job).set({ status: 'cancelled' }).where(eq(job.id, id)).run();
    pass(5000);
    await work();
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'running',
      note: 'Fleet has to read the domain first to learn its nameservers',
    });
    database.update(job).set({ status: 'queued' }).where(eq(job.id, id)).run();
    await finish(jobId);
    expect(stepOf(jobId, 'wait_for_dns')?.state).toBe('succeeded');
  });

  it('asks a site while another job looks at DNS, and one site at a time', async () => {
    const claim = () => claimJob(database, Object.keys(jobStepKeys));
    publicDns = (_, type) => atPorkbun(type).slice(0, 1);
    ownDns = publicDns;
    const [first, second, third] = ['one', 'two', 'three'].map((name) => {
      pass(10);
      return point({ name, seen: [] });
    });
    for (let round = 0; round < 3; round += 1) await work();
    for (let look = 0; look < 2; look += 1) {
      pass(5000);
      for (let round = 0; round < (look === 0 ? 3 : 1); round += 1) await work();
    }
    // The first one keeps the place of the sites, such as when its site says nothing.
    expect(claim()?.id).toBe(first);
    await work();
    expect(stepOf(second ?? '', 'wait_for_dns')?.state).toBe('succeeded');
    expect(claim()?.id).toBe(third);
    expect(claim()).toBeUndefined();
  });

  it('needs an answer from one address of each nameserver, and looks less often while nobody answers', async () => {
    vi.mocked(findNameserver).mockResolvedValue(['192.0.2.53', '192.0.2.54']);
    ownDns = (server, type) => (server === '192.0.2.54' ? null : atPorkbun(type));
    const answered = point();
    await finish(answered);
    expect(read(answered).state).toBe('succeeded');

    ownDns = () => null;
    const silent = move();
    await work();
    const pauses: number[] = [];
    for (let look = 0; look < 6; look += 1) {
      const row = database.select().from(job).where(eq(job.id, silent)).get();
      const until = jobParametersSchema.parse(row?.parameters).notBefore ?? 0;
      pauses.push((until - Date.now()) / 1000);
      vi.setSystemTime(until);
      await work();
    }
    expect(pauses).toEqual([5, 15, 20, 40, 60, 60]);
  });

  it('stops waiting after 20 minutes, and never calls that agreement', async () => {
    publicDns = (server) => (server === publicDnsServers[0] ? null : []);
    const jobId = point();
    expect(await finish(jobId)).toBeLessThanOrEqual(21);
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'skipped',
      note: expect.stringMatching(/do not agree yet after 20 minutes.*1\.1\.1\.1 does not respond/) as string,
    });
    expect(stepOf(jobId, 'test_site')?.state).toBe('succeeded');
  });

  it('gives the site some minutes, then says that the records are changed and it does not work', async () => {
    await finish(point());
    delete sites['203.0.113.30'];
    const jobId = move();
    expect(await finish(jobId)).toBeGreaterThanOrEqual(5);
    expect(read(jobId).state).toBe('failed');
    expect(stepOf(jobId, 'test_site')?.note).toMatch(
      /The records have been changed, but.*203\.0\.113\.30 does not respond/,
    );
    sites['203.0.113.30'] = working;
    const changes = porkbun.changes.length;
    const options = { actor, settings };
    expect(runJobAgain(database, { jobId, login: null, tryAnyway: false }, options)).toMatchObject({ ok: true });
    await finish(jobId);
    expect(read(jobId).state).toBe('succeeded');
    expect(porkbun.changes).toHaveLength(changes);
  });

  it('counts a certificate that became wrong as broken, and one that was wrong before as a remark', async () => {
    await finish(point());
    const wrong = { ...working, certificateProblem: 'self-signed' };
    sites['203.0.113.30'] = wrong;
    const broken = move();
    await finish(broken);
    expect(stepOf(broken, 'test_site')).toMatchObject({
      state: 'failed',
      note: expect.stringContaining('self-signed') as string,
    });
    sites['203.0.113.20'] = wrong;
    runJobAgain(database, { jobId: broken, login: null, tryAnyway: false }, { actor, settings });
    await finish(broken);
    expect(stepOf(broken, 'test_site')).toMatchObject({
      state: 'succeeded',
      note: expect.stringContaining('self-signed') as string,
    });
  });

  it('never takes an error for a working site, also when the old machine gives the same one', async () => {
    await finish(point());
    const missing = { ...working, status: 404 };
    sites['203.0.113.20'] = missing;
    sites['203.0.113.30'] = missing;
    const same = move();
    await finish(same);
    expect(stepOf(same, 'test_site')).toMatchObject({
      state: 'skipped',
      note: expect.stringContaining('does not show that the service works') as string,
    });
  });

  it.each([
    { status: 403, state: 'failed' },
    { status: 302, state: 'succeeded' },
  ])('says that the answer $status is another one than before', async ({ status, state }) => {
    await finish(point());
    sites['203.0.113.30'] = { ...working, status };
    const jobId = move();
    await finish(jobId);
    expect(stepOf(jobId, 'test_site')).toMatchObject({
      state,
      note: expect.stringContaining('differs from the one before') as string,
    });
  });

  it('counts HTTPS that is gone as broken', async () => {
    await finish(point());
    sites['203.0.113.30'] = { ...working, protocol: 'http' };
    const jobId = move();
    await finish(jobId);
    const note = expect.stringContaining('does not respond over HTTPS') as string;
    expect(stepOf(jobId, 'test_site')).toMatchObject({ state: 'failed', note });
  });

  it('does not count that after an undo, because the site may never have had it', async () => {
    const plain: SiteAnswer = { ...working, protocol: 'http' };
    sites['203.0.113.20'] = plain;
    sites['2001:db8::20'] = plain;
    await finish(point());
    await finish(move());
    const back = undoSave(database, { saveId: photos()?.lastMove?.saveId ?? '', isEmailConfirmed: false }, actor);
    if (!back.ok) throw new Error(back.problem);
    await finish(back.jobId);
    expect(read(back.jobId).state).toBe('succeeded');
    expect(stepOf(back.jobId, 'test_site')?.note).toContain('does not respond over HTTPS');
  });

  it('fails after an undo when the old machine gives an error now', async () => {
    await finish(point());
    await finish(move());
    const back = undoSave(database, { saveId: photos()?.lastMove?.saveId ?? '', isEmailConfirmed: false }, actor);
    if (!back.ok) throw new Error(back.problem);
    sites['203.0.113.20'] = { ...working, protocol: 'http', status: 502 };
    await finish(back.jobId);
    expect(stepOf(back.jobId, 'test_site')).toMatchObject({ state: 'failed' });
  });

  it('does not count a redirect over HTTP as broken after an undo', async () => {
    await finish(point());
    await finish(move());
    const back = undoSave(database, { saveId: photos()?.lastMove?.saveId ?? '', isEmailConfirmed: false }, actor);
    if (!back.ok) throw new Error(back.problem);
    sites['203.0.113.20'] = { ...working, protocol: 'http', status: 302 };
    await finish(back.jobId);
    expect(read(back.jobId).state).toBe('succeeded');
  });

  it('fails when only one address of the new machine has the site', async () => {
    const missing = { ...working, status: 404 };
    sites = { '203.0.113.20': missing, '2001:db8::20': missing, '203.0.113.30': working, '2001:db8::30': missing };
    await finish(point());
    database.transaction((transaction) =>
      addAddressTo(transaction, { machineId: silverId, address: '2001:db8::30', label: null, hosting: 'provider' }),
    );
    const jobId = point({ machineId: silverId });
    await finish(jobId);
    expect(stepOf(jobId, 'test_site')).toMatchObject({
      state: 'failed',
      note: expect.stringContaining('2001:db8::30 responds for photos.example.com with 404') as string,
    });
  });

  it('does not call a refusal fine when nothing worked before, or after an undo', async () => {
    await finish(point());
    sites['203.0.113.20'] = { ...working, status: 404 };
    sites['203.0.113.30'] = { ...working, status: 403 };
    const jobId = move();
    await finish(jobId);
    const refusal = { state: 'skipped', note: expect.stringContaining('check the site yourself') as string };
    expect(stepOf(jobId, 'test_site')).toMatchObject(refusal);
    sites = { '203.0.113.20': { ...working, status: 401 }, '203.0.113.30': working };
    sites['2001:db8::20'] = { ...working, status: 401 };
    const back = undoSave(database, { saveId: photos()?.lastMove?.saveId ?? '', isEmailConfirmed: false }, actor);
    if (!back.ok) throw new Error(back.problem);
    await finish(back.jobId);
    expect(stepOf(back.jobId, 'test_site')).toMatchObject(refusal);
  });

  it('stops looking when a record joined the name', async () => {
    await finish(point());
    publicDns = () => ['203.0.113.20'];
    const jobId = move();
    await workAndLook();
    database.transaction((transaction) =>
      addAddressTo(transaction, { machineId: silverId, address: '2001:db8::30', label: null, hosting: 'provider' }),
    );
    publicDns = (_, type) => atPorkbun(type);
    await finish(point({ machineId: silverId }));
    await finish(jobId);
    expect(stepOf(jobId, 'wait_for_dns')?.note).toContain('have changed since this job set them');
  });

  it('does not speak of a move that was not made', async () => {
    await finish(point());
    porkbun.records.forEach((record) => {
      if (record.type === 'A') record.content = '203.0.113.99';
    });
    const jobId = move();
    await finish(jobId);
    expect(read(jobId)).toMatchObject({ state: 'failed', move: null });
  });

  it('does not say that an address works that Fleet cannot reach', async () => {
    vi.mocked(probePort).mockImplementation((address) => Promise.resolve(address.includes(':') ? 'no_route' : 'open'));
    const both = point();
    await finish(both);
    expect(stepOf(both, 'test_site')?.note).toContain('2001:db8::20: not checked');
    vi.mocked(probePort).mockResolvedValue('no_route');
    const none = move();
    await finish(none);
    expect(stepOf(none, 'test_site')?.state).toBe('skipped');
  });

  it('never asks an address in the network of Fleet itself', async () => {
    // Taken over from Porkbun, where a record can say anything.
    await finish(point());
    database.update(dnsRecord).set({ content: '10.0.0.5' }).where(eq(dnsRecord.type, 'A')).run();
    const row = database.select().from(job).where(eq(job.type, 'point_name')).get() as Job;
    const { save } = jobParametersSchema.parse(row.parameters);
    const changes = save?.changes.map((change) =>
      change.after?.type === 'A' ? { ...change, after: { ...change.after, content: '10.0.0.5' } } : change,
    );
    const parameters = { save: { ...save, changes } };
    vi.mocked(probePort).mockClear();
    const context = { database, settings, signal: new AbortController().signal, log: () => undefined };
    const result = await testSite({
      ...context,
      job: { ...row, parameters },
      startedAt: new Date(),
      isLookingAgain: true,
    } as unknown as JobContext);
    expect(result).toMatchObject({ note: expect.stringContaining('10.0.0.5: not checked') as string });
    expect(probePort).not.toHaveBeenCalledWith('10.0.0.5', expect.anything(), expect.anything());
  });

  it('asks nobody about a wildcard site, or about a domain with other nameservers', async () => {
    const wildcard = point({ name: '*' });
    await finish(wildcard);
    expect(stepOf(wildcard, 'test_site')?.state).toBe('skipped');
    const checks = porkbun.preflight.checks.map((check) =>
      check.id === 'nameservers-ours' ? { ...check, ok: false } : check,
    );
    porkbun.preflight = { ...porkbun.preflight, checks };
    await readDomains(database, settings, new AbortController().signal);
    vi.mocked(askDnsServer).mockClear();
    const elsewhere = point();
    await finish(elsewhere);
    expect(stepOf(elsewhere, 'wait_for_dns')).toMatchObject({ state: 'skipped' });
    expect(askDnsServer).not.toHaveBeenCalled();
  });

  it('only changes the records for a save that is no pointing of one name', () => {
    const result = saveOtherRecord(
      database,
      {
        domainId,
        seen: null,
        isEmailConfirmed: false,
        type: 'CNAME',
        name: 'shop',
        content: 'shop.example.net',
        prio: null,
        ttl: 600,
      },
      actor,
    );
    expect(result.ok && read(result.jobId)).toMatchObject({ move: null, steps: [{ title: 'Change the records' }] });
  });

  it('looks again after the worker was stopped', async () => {
    const jobId = point();
    const stopping = new AbortController();
    vi.mocked(askDnsServer).mockImplementationOnce(() => {
      stopping.abort();
      return Promise.reject(new Error('Stopping'));
    });
    await work();
    pass(5000);
    await work(stopping.signal);
    expect(read(jobId)).toMatchObject({ state: 'running', isActive: true });
    await finish(jobId);
    expect(read(jobId).state).toBe('succeeded');
  });
});

describe('a worker that stops in the middle', () => {
  const outputOf = (jobId: string) => readJobLog(database, jobId, null).lines.map(({ text }) => text);
  /** Leaves the job as a worker that was killed after its first change, before the answer to the second one. */
  async function killDuringMove() {
    const jobId = move();
    const claimed = claimJob(database, Object.keys(jobStepKeys));
    const { save } = jobParametersSchema.parse(claimed?.parameters);
    if (claimed?.id !== jobId || !save) throw new Error('Another job was taken');
    database.update(jobStep).set({ status: 'running' }).where(eq(jobStep.jobId, jobId)).run();
    database.update(jobStep).set({ status: 'pending' }).where(ne(jobStep.key, 'change_records')).run();
    const present = porkbun.changes.length;
    porkbun.beforeAnswer = () => {
      if (porkbun.changes.length > present + 1) throw new Error('The answer is lost');
    };
    const { signal } = new AbortController();
    await expect(applyChanges(database, settings, save, { say: () => undefined, signal })).rejects.toThrow();
    porkbun.beforeAnswer = () => undefined;
    return jobId;
  }
  const restart = () => endInterruptedJobs(database, () => undefined);

  it('goes on by itself at the next start, so that no name stays at two machines', async () => {
    database.transaction((transaction) =>
      addAddressTo(transaction, { machineId: silverId, address: '2001:db8::30', label: null, hosting: 'provider' }),
    );
    await finish(point());
    const jobId = move();
    const stopping = new AbortController();
    // The answer to the first of the two changes.
    porkbun.beforeAnswer = () => stopping.abort();
    await work(stopping.signal);
    porkbun.beforeAnswer = () => undefined;
    expect([atPorkbun('A'), atPorkbun('AAAA')]).toEqual([['203.0.113.30'], ['2001:db8::20']]);
    expect(read(jobId)).toMatchObject({ state: 'queued', isActive: true });
    expect(outputOf(jobId).join('\n')).toContain('continues this step automatically');
    expect(outputOf(jobId).join('\n')).not.toContain('Run it again');
    await finish(jobId);
    expect(read(jobId).state).toBe('succeeded');
    expect(atPorkbun('AAAA')).toEqual([]);
  });

  it.each(['killed', 'stopped'])('makes only the later decision after it was %s', async (how) => {
    await finish(point());
    let moving: string;
    if (how === 'killed') {
      moving = await killDuringMove();
    } else {
      moving = move();
      const stopping = new AbortController();
      porkbun.beforeAnswer = () => stopping.abort();
      await work(stopping.signal);
      porkbun.beforeAnswer = () => undefined;
    }
    // Back to where it was, from a page that shows the half move.
    pass(1000);
    const back = point();
    if (how === 'killed') restart();
    await finish(moving);
    expect(stepOf(moving, 'change_records')).toMatchObject({
      state: 'skipped',
      note: expect.stringMatching(/^You changed this again.*Already done by this job: A photos/) as string,
    });
    await finish(back);
    expect(read(back).state).toBe('succeeded');
    expect([atPorkbun('A'), atPorkbun('AAAA')]).toEqual([['203.0.113.20'], ['2001:db8::20']]);
  });

  it('is not followed by an old job that is run again over the later decision', async () => {
    await finish(point());
    const moving = move();
    await finish(moving);
    pass(1000);
    const back = point();
    pass(1000);
    const again = runJobAgain(database, { jobId: moving, login: null, tryAnyway: false }, { actor, settings });
    if (!again.ok) throw new Error(again.problem);
    await finish(back);
    await finish(again.jobId);
    expect(stepOf(back, 'change_records')?.state).toBe('succeeded');
    expect(stepOf(again.jobId, 'change_records')?.state).toBe('skipped');
    expect([atPorkbun('A'), atPorkbun('AAAA')]).toEqual([['203.0.113.20'], ['2001:db8::20']]);
  });

  it('settles a change without an answer, and says so in the output of its own job only', async () => {
    await finish(point());
    const jobId = await killDuringMove();
    expect(restart()).toBe(1);
    expect(read(jobId).state).toBe('queued');
    // The reading or another job can be the first to find out.
    const other = saveOtherRecord(database, { ...textRecord, domainId, name: 'hello', content: 'some text' }, actor);
    if (!other.ok) throw new Error(other.problem);
    database
      .update(job)
      .set({ createdAt: new Date(0) })
      .where(eq(job.id, other.jobId))
      .run();
    await work();
    expect(read(other.jobId).state).toBe('succeeded');
    expect(outputOf(other.jobId)).toEqual(['TXT hello.example.com: none → some text']);
    expect(outputOf(jobId)).toEqual([
      'Fleet continues this step automatically after its worker stopped',
      'Found out later: AAAA photos.example.com: 2001:db8::20 → none',
    ]);
    await finish(jobId);
    expect(read(jobId).state).toBe('succeeded');
    expect([atPorkbun('A'), atPorkbun('AAAA')]).toEqual([['203.0.113.30'], []]);
  });

  it('changes nothing more when somebody else changed the record meanwhile', async () => {
    await finish(point());
    const jobId = move();
    const stopping = new AbortController();
    porkbun.beforeAnswer = () => stopping.abort();
    await work(stopping.signal);
    porkbun.beforeAnswer = () => undefined;
    porkbun.records.forEach((record) => {
      if (record.type === 'AAAA') record.content = '2001:db8::99';
    });
    await finish(jobId);
    expect(read(jobId).state).toBe('failed');
    const { note } = stepOf(jobId, 'change_records') ?? {};
    expect(note).toContain('was changed outside Fleet');
    expect(note).toContain(
      'Already done by this job: A photos.example.com was changed to 203.0.113.30. Not changed: AAAA photos.example.com',
    );
    expect(atPorkbun('AAAA')).toEqual(['2001:db8::99']);
  });

  it('leaves a job to the owner that waited for the next start for too long', async () => {
    const jobId = point();
    const stopping = new AbortController();
    porkbun.beforeAnswer = () => stopping.abort();
    await work(stopping.signal);
    porkbun.beforeAnswer = () => undefined;
    expect(restart()).toBe(0);
    expect(read(jobId).state).toBe('queued');
    const { id, ...waiting } = database.select().from(job).where(eq(job.id, jobId)).get() as Job;
    pass(61 * minute);
    // This one has made its changes, and only looks at DNS again.
    const parameters = { ...jobParametersSchema.parse(waiting.parameters), notBefore: Date.now() };
    database.update(job).set({ parameters }).where(eq(job.id, id)).run();
    expect(restart()).toBe(0);
    database.update(job).set({ parameters: waiting.parameters }).where(eq(job.id, id)).run();
    expect(restart()).toBe(1);
    expect(read(jobId).state).toBe('interrupted');
  });

  it.each(['long ago', 'unreadable'])('leaves a job to the owner that is %s', (kind) => {
    const jobId = point();
    claimJob(database, Object.keys(jobStepKeys));
    const change =
      kind === 'long ago' ? { startedAt: new Date(Date.now() - 61 * minute) } : { parameters: { save: 'something' } };
    database.update(job).set(change).where(eq(job.id, jobId)).run();
    expect(restart()).toBe(1);
    expect(database.select().from(job).where(eq(job.id, jobId)).get()?.status).toBe('failed');
  });

  it('leaves a job to the owner that ended the worker again and again, or was cancelled', async () => {
    const jobId = point();
    const running = () => {
      claimJob(database, Object.keys(jobStepKeys));
      return restart();
    };
    for (let start = 0; start < 3; start += 1) {
      running();
      expect(read(jobId).state).toBe('queued');
    }
    running();
    expect(read(jobId).state).toBe('interrupted');
    const again = { jobId, login: null, tryAnyway: false };
    expect(runJobAgain(database, again, { actor, settings })).toMatchObject({ ok: true });
    running();
    expect(read(jobId).state).toBe('queued');
    claimJob(database, Object.keys(jobStepKeys));
    database.update(jobStep).set({ status: 'running' }).where(eq(jobStep.key, 'change_records')).run();
    cancelJob(database, jobId, { actor, settings });
    restart();
    expect(read(jobId)).toMatchObject({ state: 'cancelled', isActive: false });
  });
});

it('does not call the site fine at an address of the Fleet host', async () => {
  database.update(machine).set({ isCentral: true }).where(eq(machine.id, copperId)).run();
  const jobId = point();
  await finish(jobId);
  expect(stepOf(jobId, 'test_site')).toMatchObject({
    state: 'skipped',
    note: expect.stringContaining('203.0.113.20: not checked, because this is the Fleet host') as string,
  });
  expect(askSite).not.toHaveBeenCalled();
});

describe('Point back', () => {
  const pointBack = (saveId: string) => {
    const result = undoSave(database, { saveId, isEmailConfirmed: false }, actor);
    if (!result.ok) throw new Error(result.problem);
    return result.jobId;
  };

  it('is offered for a move only, also while Fleet still waits, and ends that wait', async () => {
    const first = point();
    await finish(first);
    expect(read(first).move).toBeNull();
    expect(photos()?.lastMove).toBeNull();

    publicDns = () => ['203.0.113.20'];
    const moving = move();
    expect(read(moving).move).toBeNull();
    await workAndLook();
    const offered = photos()?.lastMove;
    expect(offered).toMatchObject({ name: 'photos.example.com', machineName: 'copper', problem: null });
    expect(read(moving)).toMatchObject({ isActive: true, move: offered });

    publicDns = (_, type) => atPorkbun(type);
    const back = pointBack(offered?.saveId ?? '');
    await finish(back);
    expect([atPorkbun('A'), atPorkbun('AAAA')]).toEqual([['203.0.113.20'], ['2001:db8::20']]);
    expect(read(back)).toMatchObject({ state: 'succeeded', move: null });
    expect(photos()?.lastMove).toBeNull();
    await finish(moving);
    expect(stepOf(moving, 'wait_for_dns')).toMatchObject({
      state: 'skipped',
      note: expect.stringContaining('have changed since this job set them') as string,
    });
    expect(read(moving).move?.problem).not.toBeNull();

    // Undoing that in the history makes the move again.
    const { parameters } = database.select().from(job).where(eq(job.id, back)).get() ?? {};
    const again = pointBack(jobParametersSchema.parse(parameters).save?.saveId ?? '');
    await finish(again);
    expect(read(again).move).toMatchObject({ machineName: 'copper', problem: null });
  });

  it('is refused while another undo of the same move waits or runs', async () => {
    await finish(point());
    await finish(move());
    const saveId = photos()?.lastMove?.saveId ?? '';
    const back = pointBack(saveId);
    const problem = 'A job is already undoing it';
    expect(undoSave(database, { saveId, isEmailConfirmed: false }, actor)).toEqual({ ok: false, problem });
    expect(photos()?.lastMove).toBeNull();
    expect(database.select().from(job).where(eq(job.status, 'queued')).all()).toHaveLength(1);
    await finish(back);
    expect(undoSave(database, { saveId, isEmailConfirmed: false }, actor)).toMatchObject({ ok: false });
    expect(atPorkbun('A')).toEqual(['203.0.113.20']);
  });

  it('still works when the wait was cancelled', async () => {
    await finish(point());
    publicDns = () => [];
    const moving = move();
    await workAndLook();
    expect(cancelJob(database, moving, { actor, settings })).toEqual({ ok: true });
    expect(read(moving)).toMatchObject({ state: 'cancelled', move: { problem: null } });
    const back = pointBack(photos()?.lastMove?.saveId ?? '');
    publicDns = (_, type) => atPorkbun(type);
    await finish(back);
    expect(photos()?.machineId).toBe(copperId);
    expect(database.select().from(job).where(eq(job.status, 'queued')).all()).toEqual([]);
  });
});
