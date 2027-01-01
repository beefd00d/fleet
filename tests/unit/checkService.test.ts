import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import type { Job } from '../../src/server/jobs/claimJob';
import { queueServiceCheck } from '../../src/server/jobs/changeJobs';
import { readServiceCheck } from '../../src/server/jobs/readJobs';
import { checkResult, job, machine } from '../../src/server/database/schema';
import { addAddressTo } from '../../src/server/machines/addresses';
import { saveRegistration } from '../../src/server/dokploy/registration';
import { dokployReadAccess } from '../../src/server/dokploy/dokployAccess';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import type { CheckRequest } from '../../src/shared';
import { askSite, type SiteAnswer } from '../../src/worker/domains/askSite';
import { checkService } from '../../src/worker/domains/checkService';
import type { JobContext } from '../../src/worker/jobContext';
import { probePort, type PortAnswer } from '../../src/worker/ssh';
import { dokployAnswers, startFakeDokploy, type FakeDokploy } from '../fakeDokploy';
import { addTailscaleReading, createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('../../src/worker/ssh', async (load) => ({
  ...(await load<typeof import('../../src/worker/ssh')>()),
  probePort: vi.fn(),
}));
vi.mock('../../src/worker/domains/askSite', async (load) => {
  const present = await load<typeof import('../../src/worker/domains/askSite')>();
  return { ...present, askSite: vi.fn(present.askSite) };
});

const { signal } = new AbortController();
const localhost = '127.0.0.1';
/** Nothing listens there. */
const closedPort = 1;

describe('asking an address for a site by its name', () => {
  async function serve(listener: RequestListener) {
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, localhost, resolve));
    onTestFinished(() => void server.close());
    return (server.address() as AddressInfo).port;
  }

  it('sends the name, follows no redirect and falls back to HTTP', async () => {
    const asked: (string | undefined)[] = [];
    const http = await serve(({ headers }, response) => {
      asked.push(headers.host);
      response.writeHead(301, { Location: 'https://elsewhere.example.net/' }).end();
    });
    const answer = await askSite('photos.example.com', localhost, signal, { https: closedPort, http });
    expect(answer).toEqual({ protocol: 'http', status: 301, certificateProblem: null });
    expect(asked).toEqual(['photos.example.com']);
  });

  it('is null when nothing answers, and stops with the job', async () => {
    const ports = { https: closedPort, http: closedPort };
    expect(await askSite('photos.example.com', localhost, signal, ports)).toBeNull();
    const stopping = new AbortController();
    const http = await serve(() => stopping.abort(new Error('Stopping')));
    await expect(
      askSite('photos.example.com', localhost, stopping.signal, { https: closedPort, http }),
    ).rejects.toThrow('Stopping');
  });
});

describe('the check before a name points at a machine', () => {
  let database: Database;
  let settings: WorkerSettings;
  let machineId: string;
  let addMachine: ReturnType<typeof prepareMachines>['addMachine'];
  beforeEach(async () => {
    database = await createDatabase(createTemporaryDirectory());
    settings = parseWorkerSettings({
      FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
      FLEET_SECRET_KEY: 'a1'.repeat(32),
    });
    ({ addMachine } = prepareMachines(database));
    machineId = addMachine({ name: 'silver', identifier: 'app02.nyc', sequence: 2, lifecycle: 'active' }).id;
  });

  const working: SiteAnswer = { protocol: 'https', status: 200, certificateProblem: null };
  async function check(
    values: Partial<CheckRequest>,
    ports: Record<string, PortAnswer>,
    sites: Record<string, SiteAnswer> = {},
  ) {
    vi.mocked(probePort).mockImplementation((address) => Promise.resolve(ports[address] ?? 'silent'));
    vi.mocked(askSite).mockImplementation((_, address) => Promise.resolve(sites[address] ?? null));
    const request = {
      domainId: machineId,
      name: 'photos.example.com',
      machineId,
      targets: [{ family: 'ipv4' as const, address: '203.0.113.30' }],
      current: [],
      ...values,
    };
    const jobId = database.transaction((transaction) => queueServiceCheck(transaction, request));
    const row = database.select().from(job).all().at(-1) as Job;
    await checkService({ database, settings, job: row, signal, log: () => undefined } as unknown as JobContext);
    const result = readServiceCheck(database, jobId);
    if (!result) throw new Error('Nothing was saved');
    return result;
  }
  const linesOf = (result: Awaited<ReturnType<typeof check>>, state: string) =>
    result.lines.filter((line) => line.state === state).map(({ text }) => text);

  it('never says that something is fine that it did not look at', async () => {
    const result = await check({}, { '203.0.113.30': 'open' }, { '203.0.113.30': working });
    expect(result.answers).toEqual({ ipv4: true, ipv6: null });
    expect(linesOf(result, 'passed')).toHaveLength(3);
    expect(linesOf(result, 'unchecked').join()).toMatch(
      /silver is healthy is not known\. Not monitored yet.*Dokploy.*certificate/,
    );
    expect(linesOf(result, 'warning')).toEqual([]);
  });

  describe('whether Dokploy has the name on the machine', () => {
    let dokploy: FakeDokploy;
    const application = dokployAnswers.readKey['application.one'];
    const compose = dokployAnswers.readKey['compose.one'];
    const serveDomains = (hosts: unknown[], serverId: string | null = application.serverId) => {
      const domains = hosts.map((host) => ({ host, https: true, certificateType: 'none' }));
      dokploy.answerWith('application.one', { ...application, serverId, domains });
      dokploy.answerWith('compose.one', { ...compose, domains: [] });
    };
    const lineOf = async (values: Partial<CheckRequest> = {}) => {
      const { lines } = await check(values, {});
      const found = lines.filter(({ text }) => text.includes('Dokploy'));
      expect(found).toHaveLength(1);
      return found[0];
    };
    const addAddress = (id: string, address: string) =>
      database.transaction((transaction) =>
        addAddressTo(transaction, { machineId: id, address, label: null, hosting: 'provider' }),
      );

    beforeEach(async () => {
      dokploy = await startFakeDokploy();
      onTestFinished(() => dokploy.stop());
      dokployReadAccess.save(settings, dokploy.readAccess);
      // The address of the only server in the recorded answers.
      addAddress(machineId, '100.64.0.7');
    });

    it('says that it does, also for a wildcard and another way to write the name', async () => {
      for (const host of ['photos.example.com', 'Photos.Example.com', '*.example.com']) {
        serveDomains([host]);
        expect(await lineOf()).toEqual({
          state: 'passed',
          text: 'Dokploy has photos.example.com set up on silver, for web',
        });
      }
      serveDomains(['bücher.example.com']);
      expect(await lineOf({ name: 'xn--bcher-kva.example.com' })).toMatchObject({ state: 'passed' });
    });

    it('knows the machine by its public address too', async () => {
      const [server] = dokployAnswers.readKey['server.withSSHKey'];
      dokploy.answerWith('server.withSSHKey', [{ ...server, ipAddress: '192.0.2.77' }]);
      serveDomains(['photos.example.com']);
      expect((await lineOf())?.text).toContain('is not registered there');
      addAddress(machineId, '192.0.2.77');
      expect(await lineOf()).toMatchObject({ state: 'passed' });
    });

    it('warns when it is nowhere, or only on another machine', async () => {
      serveDomains(['other.example.com', '*.photos.example.com']);
      expect(await lineOf()).toEqual({
        state: 'warning',
        text: 'Dokploy has no photos.example.com set up on silver',
      });
      serveDomains(['photos.example.com'], null);
      expect((await lineOf())?.text).toContain('It is on its own machine');
      const copper = addMachine({ name: 'copper', identifier: 'app03.nyc', sequence: 3, lifecycle: 'active' });
      expect(await lineOf({ machineId: copper.id })).toMatchObject({
        state: 'warning',
        text: expect.stringContaining('copper, because that machine is not registered there') as string,
      });
    });

    it('asks about the machine that the service runs on, and knows that the central one is no server', async () => {
      const central = addMachine({ name: 'atlas', isCentral: true, lifecycle: 'active' });
      serveDomains(['photos.example.com'], null);
      expect(await lineOf({ runsOnMachineId: central.id })).toMatchObject({
        state: 'passed',
        text: 'Dokploy has photos.example.com set up on atlas, for web',
      });
    });

    it('wants the wildcard itself for a wildcard', async () => {
      serveDomains(['one.example.com']);
      expect(await lineOf({ name: '*.example.com' })).toEqual({
        state: 'warning',
        text: 'Dokploy has no *.example.com set up on silver. It has only one.example.com',
      });
      serveDomains(['*.example.com']);
      expect(await lineOf({ name: '*.example.com' })).toMatchObject({ state: 'passed' });
    });

    it('does not know when a server could not be read, or is registered and not shown', async () => {
      const [server] = dokployAnswers.readKey['server.withSSHKey'];
      dokploy.answerWith('server.withSSHKey', [{ ...server, ipAddress: 7 }]);
      expect(await lineOf()).toMatchObject({ state: 'unchecked' });
      dokploy.answerWith('server.withSSHKey', []);
      expect(await lineOf()).toMatchObject({ state: 'warning' });
      saveRegistration(database, machineId, { serverId: 'gone', address: '100.64.0.7', loginKey: 'x' });
      expect(await lineOf()).toMatchObject({ state: 'unchecked' });
    });

    it('never says that it is missing when it could not read everything', async () => {
      serveDomains([42]);
      expect(await lineOf()).toMatchObject({ state: 'unchecked' });
      dokploy.answers.set('application.one', (response) => response.writeHead(400).end());
      expect(await lineOf()).toMatchObject({ state: 'unchecked' });
      dokploy.stop();
      expect((await lineOf())?.text).toContain('is not known: Dokploy cannot be reached');
    }, 30_000);
  });

  describe('the health of the machine', () => {
    interface Facts {
      isOnline?: boolean;
      readAt?: Date;
      finding?: 'critical' | 'warning';
      values?: Partial<typeof machine.$inferInsert>;
    }
    const yesterday = new Date(Date.now() - 86_400_000);

    it.each<[string, Facts, string, string]>([
      ['healthy', { isOnline: true }, 'passed', 'silver is healthy. Online, says Tailscale'],
      ['down', { isOnline: false }, 'warning', 'silver is down. Offline, says Tailscale'],
      ['with a finding', { isOnline: true, finding: 'warning' }, 'warning', 'silver has a warning. Finding: Firewall'],
      ['at risk', { isOnline: true, finding: 'critical' }, 'warning', 'silver is at risk. Critical finding: Firewall'],
      [
        'at risk and down',
        { isOnline: false, finding: 'critical' },
        'warning',
        'silver is at risk and down. Critical finding: Firewall',
      ],
      [
        'switched off',
        { isOnline: false, values: { alwaysOn: false } },
        'warning',
        'silver is offline. Switched off or not reachable. It is not always on',
      ],
      [
        'known from old data only',
        { isOnline: true, readAt: yesterday },
        'unchecked',
        'Whether silver is healthy is not known. Only old data from Tailscale',
      ],
      [
        'with a finding and old data only',
        { isOnline: true, readAt: yesterday, finding: 'critical' },
        'warning',
        'silver is at risk. Critical finding: Firewall. Only old data from Tailscale',
      ],
      ['not monitored', {}, 'unchecked', 'Whether silver is healthy is not known. Not monitored yet'],
      ['not set up', { values: { lifecycle: 'draft' } }, 'warning', 'silver is not set up yet'],
    ])('is said with the worst reason: %s', async (_, facts, state, text) => {
      const { isOnline, readAt = new Date(), finding, values } = facts;
      if (isOnline !== undefined) addTailscaleReading(database, machineId, isOnline, readAt);
      if (finding) {
        const times = { firstSeenAt: readAt, checkedAt: readAt };
        database
          .insert(checkResult)
          .values({ machineId, checkKey: 'firewall_on', status: 'changed', severity: finding, ...times })
          .run();
      }
      if (values) database.update(machine).set(values).where(eq(machine.id, machineId)).run();
      const { lines } = await check({}, { '203.0.113.30': 'open' }, { '203.0.113.30': working });
      expect(lines.filter(({ isAboutMachine }) => isAboutMachine)).toEqual([{ state, text, isAboutMachine: true }]);
    });
  });

  it('says the health of the machine behind the one that visitors reach too', async () => {
    const { id } = addMachine({ name: 'granite', lifecycle: 'draft' });
    const { lines } = await check({ runsOnMachineId: id }, { '203.0.113.30': 'open' }, { '203.0.113.30': working });
    expect(lines.slice(0, 2).map(({ text }) => text)).toEqual([
      'Whether silver is healthy is not known. Not monitored yet',
      'granite is not set up yet',
    ]);
  });

  it('does not check an address of the machine that Fleet runs on, because it asks from behind the firewall', async () => {
    const { id } = addMachine({ name: 'atlas', isCentral: true, lifecycle: 'active' });
    database.transaction((transaction) =>
      addAddressTo(transaction, { machineId: id, address: '203.0.113.10', label: null, hosting: 'provider' }),
    );
    const targets = [{ family: 'ipv4' as const, address: '203.0.113.10' }];
    const result = await check({ machineId: id, targets }, { '203.0.113.10': 'open' }, { '203.0.113.10': working });
    expect(result.answers).toEqual({ ipv4: null, ipv6: null });
    expect(linesOf(result, 'passed')).toEqual([]);
    expect(linesOf(result, 'unchecked').join()).toContain(
      '203.0.113.10: not checked, because Fleet runs on this machine',
    );
  });

  it('does not check IPv6 when Fleet has none', async () => {
    const targets = [{ family: 'ipv6' as const, address: '2001:db8::30' }];
    const result = await check({ targets }, { '2001:db8::30': 'no_route' });
    expect(result.answers).toEqual({ ipv4: null, ipv6: null });
    expect(linesOf(result, 'unchecked').join()).toContain('2001:db8::30: not checked');
    expect(askSite).not.toHaveBeenCalled();
  });

  it('warns about closed ports, no answer and an error of the site', async () => {
    const closed = await check({}, { '203.0.113.30': 'refused' });
    expect(linesOf(closed, 'warning')).toEqual([
      'Port 80 of 203.0.113.30 is closed',
      'Port 443 of 203.0.113.30 is closed',
    ]);
    const silent = await check({}, { '203.0.113.30': 'open' });
    expect(silent.answers.ipv4).toBe(false);
    const missing = await check({}, { '203.0.113.30': 'open' }, { '203.0.113.30': { ...working, status: 404 } });
    expect(missing.answers.ipv4).toBe(false);
    // The old one was stopped, and its proxy gives an error too.
    const error = { ...working, status: 404 };
    const same = await check(
      { current: [{ family: 'ipv4', address: '203.0.113.20' }] },
      { '203.0.113.30': 'open' },
      { '203.0.113.20': error, '203.0.113.30': error },
    );
    expect(same.answers.ipv4).toBe(false);
    expect(linesOf(same, 'warning').join()).toContain('does not show that the service works');
    expect(linesOf(missing, 'warning').join()).toContain('404');
  });

  it('compares with where the name points now, and reports a wrong certificate', async () => {
    const current = [{ family: 'ipv4' as const, address: '203.0.113.20' }];
    const ports = { '203.0.113.30': 'open' as const };
    const other = { ...working, status: 302, certificateProblem: 'DEPTH_ZERO_SELF_SIGNED_CERT' };
    const result = await check({ current }, ports, { '203.0.113.20': working, '203.0.113.30': other });
    const warnings = linesOf(result, 'warning').join();
    expect(warnings).toContain('302 over HTTPS, and 203.0.113.20 with 200 over HTTPS');
    expect(warnings).toContain('DEPTH_ZERO_SELF_SIGNED_CERT');
  });

  it('does not take plain HTTP for a site that works with HTTPS', async () => {
    const http = { ...working, protocol: 'http' as const };
    const redirect = await check({}, { '203.0.113.30': 'open' }, { '203.0.113.30': { ...http, status: 308 } });
    expect(redirect.answers.ipv4).toBe(false);
    const plain = await check({}, { '203.0.113.30': 'open' }, { '203.0.113.30': http });
    expect(plain.answers.ipv4).toBe(true);
    for (const result of [redirect, plain]) expect(linesOf(result, 'warning').join()).toContain('over HTTPS');
  });

  it('asks nobody about a name that stands for many', async () => {
    const result = await check({ name: '*.example.com' }, { '203.0.113.30': 'open' });
    expect(result.answers.ipv4).toBeNull();
    expect(askSite).not.toHaveBeenCalled();
  });
});
