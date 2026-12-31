import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { dnsRecord, domain, job } from '../../src/server/database/schema';
import { setDomainManaged } from '../../src/server/dns/changeDomains';
import { pointName, saveOtherRecord, undoSave } from '../../src/server/dns/changeNames';
import { readDomainList } from '../../src/server/dns/domainPages';
import { readDomains } from '../../src/server/dns/readDomains';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { cancelJob, runJobAgain } from '../../src/server/jobs/changeJobs';
import { claimJob, type Job } from '../../src/server/jobs/claimJob';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { addAddressTo } from '../../src/server/machines/addresses';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { jobStepKeys, pointNameSchema, type Pointing } from '../../src/shared';
import { askPublicDns, publicDnsServers } from '../../src/worker/domains/askPublicDns';
import { askSite, type SiteAnswer } from '../../src/worker/domains/askSite';
import { testSite } from '../../src/worker/domains/testSite';
import type { JobContext } from '../../src/worker/jobContext';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { probePort } from '../../src/worker/ssh';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));
vi.mock('../../src/worker/domains/askPublicDns', async (load) => ({
  ...(await load<typeof import('../../src/worker/domains/askPublicDns')>()),
  askPublicDns: vi.fn(),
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
/** What each address answers when it is asked for the site. */
let sites: Record<string, SiteAnswer>;

const atPorkbun = (type: string) =>
  porkbun.records.filter((record) => record.type === type).map(({ content }) => content);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  vi.stubEnv('FLEET_OWNER_LOGINS', actor);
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
  const { signal } = new AbortController();
  await readDomains(database, settings, signal);
  domainId = database.select().from(domain).where(eq(domain.name, 'example.com')).get()?.id ?? '';
  setDomainManaged(database, { domainId, managed: true }, actor);
  publicDns = (_, type) => atPorkbun(type);
  sites = { '203.0.113.20': working, '2001:db8::20': working, '203.0.113.30': working };
  vi.mocked(askPublicDns).mockImplementation((server, { type }) => Promise.resolve(publicDns(server, type)));
  vi.mocked(askSite).mockImplementation((_, address) => Promise.resolve(sites[address] ?? null));
  vi.mocked(probePort).mockResolvedValue('open');
  // The first reading of the records, which is a job too.
  await work();
});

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
  const page = readJob(database, jobId, 'alex');
  if (!page) throw new Error('There is no job');
  return page;
};
const stepOf = (jobId: string, key: string) =>
  read(jobId).steps[jobStepKeys.point_name.findIndex((one) => one === key)];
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
    await work();
    expect(porkbun.records.map(({ type, content }) => `${type} ${content}`)).toEqual(['A 203.0.113.30']);
    expect(read(jobId)).toMatchObject({ state: 'succeeded', move: { machineName: 'copper', problem: null } });
    expect(stepOf(jobId, 'wait_for_dns')?.note).toContain('agree');
    expect(stepOf(jobId, 'test_site')?.note).toBe(
      '203.0.113.30 answers for photos.example.com with 200 over HTTPS, and 203.0.113.20 with 200 over HTTPS',
    );
  });

  it('waits outside the queue until all servers agree, also about the removed AAAA record', async () => {
    await finish(point());
    let isAaaaGone = false;
    publicDns = (server, type) =>
      type === 'AAAA' && server === '9.9.9.9' && !isAaaaGone ? ['2001:db8::20'] : atPorkbun(type);
    const jobId = move();
    await work();
    expect(read(jobId)).toMatchObject({ state: 'running', isActive: true });
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'running',
      note: '9.9.9.9 still gives 2001:db8::20 for AAAA',
    });
    expect(stepOf(jobId, 'test_site')?.state).toBe('pending');
    expect(await work()).toBe(false);
    pass(3 * minute);
    await work();
    expect(read(jobId).isActive).toBe(true);
    isAaaaGone = true;
    pass(minute);
    await work();
    expect(read(jobId).state).toBe('succeeded');
    expect(readJobLog(database, jobId, null).lines.map(({ text }) => text)).toEqual(
      expect.arrayContaining([expect.stringContaining('After 3 minutes: 9.9.9.9 still gives')]),
    );
  });

  it('stops waiting after 20 minutes, and never calls that agreement', async () => {
    publicDns = (server) => (server === publicDnsServers[0] ? null : []);
    const jobId = point();
    expect(await finish(jobId)).toBeLessThanOrEqual(21);
    expect(stepOf(jobId, 'wait_for_dns')).toMatchObject({
      state: 'skipped',
      note: expect.stringMatching(/did not agree within 20 minutes.*1\.1\.1\.1 does not answer/) as string,
    });
    expect(stepOf(jobId, 'test_site')?.state).toBe('succeeded');
  });

  it('gives the site some minutes, then says that the records are changed and it does not work', async () => {
    await finish(point());
    delete sites['203.0.113.30'];
    const jobId = move();
    expect(await finish(jobId)).toBeGreaterThanOrEqual(5);
    expect(read(jobId).state).toBe('failed');
    expect(stepOf(jobId, 'test_site')?.note).toMatch(/The records are changed, but.*203\.0\.113\.30 gives no answer/);
    sites['203.0.113.30'] = working;
    const changes = porkbun.changes.length;
    const options = { actor, settings };
    expect(runJobAgain(database, { jobId, login: null, tryAnyway: false }, options)).toMatchObject({ ok: true });
    await work();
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
      note: expect.stringContaining('another answer than before') as string,
    });
  });

  it('counts HTTPS that is gone as broken', async () => {
    await finish(point());
    sites['203.0.113.30'] = { ...working, protocol: 'http' };
    const jobId = move();
    await finish(jobId);
    const note = expect.stringContaining('no answer over HTTPS') as string;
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
    expect(stepOf(back.jobId, 'test_site')?.note).toContain('no answer over HTTPS');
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
      note: expect.stringContaining('2001:db8::30 answers for photos.example.com with 404') as string,
    });
  });

  it('does not call a refusal fine when nothing worked before, or after an undo', async () => {
    await finish(point());
    sites['203.0.113.20'] = { ...working, status: 404 };
    sites['203.0.113.30'] = { ...working, status: 403 };
    const jobId = move();
    await finish(jobId);
    const refusal = { state: 'skipped', note: expect.stringContaining('look at the site yourself') as string };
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
    await work();
    database.transaction((transaction) =>
      addAddressTo(transaction, { machineId: silverId, address: '2001:db8::30', label: null, hosting: 'provider' }),
    );
    publicDns = (_, type) => atPorkbun(type);
    await finish(point({ machineId: silverId }));
    await finish(jobId);
    expect(stepOf(jobId, 'wait_for_dns')?.note).toContain('not as this job left them');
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
    vi.mocked(askPublicDns).mockClear();
    const elsewhere = point();
    await finish(elsewhere);
    expect(stepOf(elsewhere, 'wait_for_dns')).toMatchObject({ state: 'skipped' });
    expect(askPublicDns).not.toHaveBeenCalled();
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
    vi.mocked(askPublicDns).mockImplementationOnce(() => {
      stopping.abort();
      return Promise.reject(new Error('Stopping'));
    });
    await work(stopping.signal);
    expect(read(jobId)).toMatchObject({ state: 'running', isActive: true });
    await finish(jobId);
    expect(read(jobId).state).toBe('succeeded');
  });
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
    await work();
    const offered = photos()?.lastMove;
    expect(offered).toMatchObject({ name: 'photos.example.com', machineName: 'copper', problem: null });
    expect(read(moving)).toMatchObject({ isActive: true, move: offered });

    publicDns = (_, type) => atPorkbun(type);
    const back = pointBack(offered?.saveId ?? '');
    await finish(back);
    expect(porkbun.records.map(({ content }) => content).toSorted()).toEqual(['2001:db8::20', '203.0.113.20']);
    expect(read(back)).toMatchObject({ state: 'succeeded', move: null });
    expect(photos()?.lastMove).toBeNull();
    await finish(moving);
    expect(stepOf(moving, 'wait_for_dns')).toMatchObject({
      state: 'skipped',
      note: expect.stringContaining('not as this job left them') as string,
    });
    expect(read(moving).move?.problem).not.toBeNull();

    // Undoing that in the history makes the move again.
    const { parameters } = database.select().from(job).where(eq(job.id, back)).get() ?? {};
    const again = pointBack(jobParametersSchema.parse(parameters).save?.saveId ?? '');
    await finish(again);
    expect(read(again).move).toMatchObject({ machineName: 'copper', problem: null });
  });

  it('still works when the wait was cancelled', async () => {
    await finish(point());
    publicDns = () => [];
    const moving = move();
    await work();
    expect(cancelJob(database, moving, { actor, settings })).toEqual({ ok: true });
    expect(read(moving)).toMatchObject({ state: 'cancelled', move: { problem: null } });
    pointBack(photos()?.lastMove?.saveId ?? '');
    publicDns = (_, type) => atPorkbun(type);
    await work();
    expect(photos()?.machineId).toBe(copperId);
    expect(database.select().from(job).where(eq(job.status, 'queued')).all()).toEqual([]);
  });
});
