import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  integrationLink,
  machine,
  integrationState,
  machineAddress,
  monitor,
  schedule,
  service,
  snapshot,
  systemDetails,
} from '../../src/server/database/schema';
import { dokployReadAccess } from '../../src/server/dokploy/dokployAccess';
import { removeKeys } from '../../src/server/dokploy/dokployKeys';
import { savePulseAccess } from '../../src/server/integrations/pulseAccess';
import type { SeenContainer } from '../../src/server/integrations/pulseContainers';
import { listMachines } from '../../src/server/machines/listMachines';
import { listWarnings } from '../../src/server/machines/warnings';
import { readDiscovered, unlinkItem } from '../../src/server/matching/discovered';
import { addMissingSchedules, runScheduledTask } from '../../src/server/schedules/schedules';
import { saveContainers } from '../../src/server/services/containerReadings';
import { listServices } from '../../src/server/services/listServices';
import { listDokployServices, readDokployReading } from '../../src/server/services/saveDokployServices';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import type { TaskKey } from '../../src/shared';
import { readDokploy } from '../../src/worker/services/readDokploy';
import { readPulse } from '../../src/worker/tasks/readPulse';
import { dokployAnswers, startFakeDokploy, type FakeDokploy } from '../fakeDokploy';
import { atlasItem, startFakePulse, type FakePulse } from '../fakePulse';
import recorded from '../recorded/pulseContainers.json' with { type: 'json' };
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const { signal } = new AbortController();
const actor = 'owner@example.dev';
const minute = 60_000;
const hour = 60 * minute;
const [webApp, toolsApp, storeApp] = ['shop-web-j9fqef', 'shop-tools-w5cvpi', 'shop-store-infwqz'];

let database: Database;
let settings: WorkerSettings;
let dokploy: FakeDokploy;
let machines: ReturnType<typeof prepareMachines>;
let copperId: string;
let atlasId: string;
let written: { mock: { calls: unknown[][] } };

beforeEach(async () => {
  written = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  onTestFinished(() => void vi.restoreAllMocks());
  onTestFinished(() => void vi.useRealTimers());
  database = await createDatabase();
  addMissingSchedules(database);
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a'.repeat(64),
  });
  dokploy = await startFakeDokploy();
  onTestFinished(() => dokploy.stop());
  dokployReadAccess.save(settings, dokploy.readAccess);
  machines = prepareMachines(database);
  atlasId = machines.addMachine({ name: 'atlas', isCentral: true, lifecycle: 'active' }).id;
  copperId = machines.addMachine({ name: 'copper', lifecycle: 'active', manageLevel: 'manage' }).id;
});

const run = (taskKey: TaskKey, task: () => ReturnType<typeof readDokploy>) =>
  runScheduledTask(database, { taskKey, dueAt: new Date() }, task, signal);
const readAll = () => run('dokploy_read', () => readDokploy(database, settings, signal, []));
/** Only the time of Fleet: the requests to the small servers of the tests go on. */
const wait = (milliseconds: number) => {
  const now = Date.now() + milliseconds;
  vi.useFakeTimers({ toFake: ['Date'], now });
};
const rows = () => database.select().from(service).all();
const list = (machineId: string | null = null) => listServices(database, settings, machineId);
const find = (name: string) => list().services.find((one) => one.name === name);
const questions = () => dokploy.requests.filter(({ path }) => path.endsWith('.one')).length;

const container = (values: Partial<SeenContainer>): SeenContainer => ({
  name: 'x',
  project: null,
  swarmService: null,
  isRunning: true,
  cpuPercent: 1,
  memoryBytes: 1000,
  ...values,
});
const ofSwarm = (swarmService: string, values: Partial<SeenContainer> = {}) =>
  container({ name: `${swarmService}.1.abc`, swarmService, ...values });
const ofProject = (project: string, name: string, values: Partial<SeenContainer> = {}) =>
  container({ name: `${project}-${name}-1`, project, ...values });
const see = (machineId: string, containers: SeenContainer[], isComplete = true, seenAt = new Date()) =>
  database.transaction((transaction) =>
    saveContainers(transaction, machineId, { seenAt: seenAt.toISOString(), isComplete, containers }),
  );
const audit = (
  machineId: string,
  containers: { name: string; composeProject?: string; isSwarmService?: boolean; state: string }[],
  seenAt = new Date(),
  now: object = {},
) =>
  database
    .insert(systemDetails)
    .values({
      machineId,
      section: 'containers',
      data: {
        containers: containers.map(({ state, ...one }) => ({
          composeProject: null,
          isSwarmService: false,
          ...one,
          now: { state },
        })),
        now: { ...now },
      },
      hash: 'h',
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
    })
    .run();

describe('reading Dokploy', () => {
  it('finds the machine of each service, and takes a service without a server for one of the central machine', async () => {
    await readAll();
    const found = rows().map(({ name, machineId, appName, type, project, environment, domains, lastDeployStatus }) => ({
      name,
      machineId,
      appName,
      type,
      project,
      environment,
      domains,
      lastDeployStatus,
    }));
    const common = { project: 'shop', environment: 'production' };
    expect(found.toSorted((first, second) => first.name.localeCompare(second.name))).toEqual([
      {
        ...common,
        name: 'store',
        machineId: atlasId,
        appName: storeApp,
        type: 'database',
        domains: [],
        lastDeployStatus: 'idle',
      },
      {
        ...common,
        name: 'tools',
        machineId: copperId,
        appName: toolsApp,
        type: 'compose',
        domains: expect.any(Array),
        lastDeployStatus: 'done',
      },
      {
        ...common,
        name: 'web',
        machineId: copperId,
        appName: webApp,
        type: 'application',
        domains: ['shop.example.dev'],
        lastDeployStatus: 'done',
      },
    ]);
    expect(readDokployReading(database)).toEqual({ unreadable: 0, waiting: 0, elsewhere: [] });
  });

  it('links to the page of a service in the panel', async () => {
    const directory = createTemporaryDirectory();
    mkdirSync(join(directory, 'status'));
    const place = { address: dokploy.address, panelAddress: 'https://atlas.example.ts.net:8444' };
    writeFileSync(join(directory, 'status', 'dokploy.json'), JSON.stringify(place));
    settings = { ...settings, FLEET_HOST_DIRECTORY: directory };
    await readAll();
    expect(find('web')?.link).toBe(
      'https://atlas.example.ts.net:8444/project/MYDy6oeNUTvOHZlpzGtVM?environmentId=zF8P666gGCEGg7R6nBkrg&service=4abtu63dRCJBpXwLcOeYP',
    );
  });

  it('asks where a service runs once an hour, and for the list each time', async () => {
    await readAll();
    expect(questions()).toBe(3);
    await readAll();
    wait(50 * minute);
    await readAll();
    expect(questions()).toBe(3);
    wait(11 * minute);
    await readAll();
    expect(questions()).toBe(6);
  });

  it('changes rows in place, so that a monitor keeps its service', async () => {
    await readAll();
    const before = rows().find(({ name }) => name === 'web');
    database
      .insert(monitor)
      .values({
        reach: 'internet',
        name: 'Shop',
        type: 'http',
        target: 'https://shop.example.dev',
        serviceId: before?.id ?? null,
      })
      .run();
    const renamed = JSON.stringify(dokployAnswers.readKey['project.all']).replace('"name":"web"', '"name":"front"');
    dokploy.answerWith('project.all', renamed);
    await readAll();
    expect(rows().find(({ name }) => name === 'front')?.id).toBe(before?.id);
    expect(database.select().from(monitor).get()?.serviceId).toBe(before?.id);
  });

  it('removes a service only when a complete list is without it', async () => {
    await readAll();
    const [project] = structuredClone(dokployAnswers.readKey['project.all']);
    const [environment] = project?.environments ?? [];
    if (!project || !environment) throw new Error('The recorded answer has changed');
    dokploy.answerWith('project.all', '[{"projectId":');
    await expect(readAll()).rejects.toThrow('Dokploy');
    expect(rows()).toHaveLength(3);
    environment.applications = [{ applicationId: 'not an id /', name: 'web', applicationStatus: 'done' }];
    dokploy.answerWith('project.all', [project]);
    await readAll();
    expect(rows()).toHaveLength(3);
    expect(list().notes.join()).toContain('cannot read 1 entry');
    environment.applications = [];
    dokploy.answerWith('project.all', [project]);
    await readAll();
    expect(
      rows()
        .map(({ name }) => name)
        .toSorted(),
    ).toEqual(['store', 'tools']);
  });

  it('keeps everything while Dokploy is away, and says since when', async () => {
    await readAll();
    see(copperId, [ofSwarm(webApp), container({ name: 'by-hand' })]);
    const before = rows();
    dokploy.stop();
    wait(10 * minute);
    await expect(readAll()).rejects.toThrow('cannot be reached');
    expect(rows()).toEqual(before);
    expect(list().notes.join()).toMatch(/has not been able to read Dokploy since .*: Dokploy/);
    // It can be new in Dokploy.
    see(copperId, [ofSwarm(webApp), container({ name: 'by-hand' })]);
    expect(find('by-hand')?.keeper).toBe('unknown');
    expect(find('web')?.state).toBe('running');
  }, 30_000);

  it('lists a server that is no machine on Discovered, and its services once it is linked', async () => {
    const [server] = dokployAnswers.readKey['server.withSSHKey'];
    dokploy.answerWith('server.withSSHKey', [{ ...server, name: 'iron' }]);
    await readAll();
    expect(rows().map(({ name }) => name)).toEqual(['store']);
    expect(readDiscovered(database).found).toMatchObject([{ service: 'Dokploy', name: 'iron' }]);
    expect(list().notes.join()).toContain('2 services are not listed');
    expect(list().notes.join()).toContain('iron');
    // It can be one of the two.
    see(copperId, [container({ name: 'by-hand' })]);
    expect(find('by-hand')?.keeper).toBe('unknown');

    database
      .insert(machineAddress)
      .values({
        machineId: copperId,
        address: '100.64.0.7',
        family: 'ipv4',
        scope: 'tailnet',
        source: 'entered',
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      })
      .run();
    await readAll();
    expect(rows()).toHaveLength(3);
    expect(list().notes).toEqual([]);
    expect(find('by-hand')?.keeper).toBe('nobody');
  });

  it('keeps the row of a service whose server was unlinked, and shows it again afterwards', async () => {
    await readAll();
    const before = rows().find(({ name }) => name === 'web');
    const [server] = dokployAnswers.readKey['server.withSSHKey'];
    dokploy.answerWith('server.withSSHKey', [{ ...server, name: 'iron' }]);
    database.delete(integrationLink).run();
    await readAll();
    expect(find('web')).toBeUndefined();
    expect(list().notes.join()).toContain('2 services are not listed');
    // Also not as a name that needs a record or a monitor.
    expect(listDokployServices(database).map(({ name }) => name)).not.toContain('web');
    wait(2 * hour);
    await readAll();
    dokploy.answerWith('server.withSSHKey', [server]);
    await readAll();
    expect(find('web')?.id).toBe(before?.id);
    expect(list().notes).toEqual([]);
  });

  it('hides the services of an unlinked server at once, also while Dokploy is away or after its keys were removed', async () => {
    await readAll();
    database.delete(integrationLink).run();
    expect(list().services.map(({ name }) => name)).toEqual(['store']);
    expect(listDokployServices(database).map(({ name }) => name)).toEqual(['store']);
    expect(list().notes.join()).toContain('2 services are not listed');
    see(copperId, [ofSwarm(webApp)]);
    expect(find(webApp)?.keeper).toBe('unknown');
    removeKeys(database, settings, actor);
    await readAll();
    expect(list().services.map(({ name }) => name)).not.toContain('web');
  });

  it('hides the services beside Dokploy itself when no machine is the central one, and counts no link of another service', async () => {
    await readAll();
    const [link] = database.select().from(integrationLink).all();
    database.update(integrationLink).set({ integration: 'pulse' }).run();
    expect(listDokployServices(database).map(({ name }) => name)).toEqual(['store']);
    database
      .update(integrationLink)
      .set({ integration: link?.integration ?? '' })
      .run();
    database.update(machine).set({ isCentral: false }).run();
    expect(listDokployServices(database).map(({ name }) => name)).not.toContain('store');
    expect(listDokployServices(database)).toHaveLength(2);
  });

  it('asks again for the names of a service while its server is not linked', async () => {
    await readAll();
    const [link] = database.select().from(integrationLink).all();
    const [server] = dokployAnswers.readKey['server.withSSHKey'];
    dokploy.answerWith('server.withSSHKey', [{ ...server, name: 'iron' }]);
    database.delete(integrationLink).run();
    const answer = JSON.stringify(dokployAnswers.readKey['application.one']);
    dokploy.answerWith('application.one', answer.replaceAll('shop.example.dev', 'new.example.dev'));
    wait(2 * hour);
    await readAll();
    dokploy.answerWith('server.withSSHKey', [server]);
    if (link) database.insert(integrationLink).values(link).run();
    await readAll();
    expect(find('web')?.domains.join()).toContain('new.example.dev');
  });

  it('moves a service with its server to another machine', async () => {
    await readAll();
    const before = rows().find(({ name }) => name === 'web');
    const otherId = machines.addMachine({ name: 'iron', lifecycle: 'active' }).id;
    database.update(integrationLink).set({ machineId: otherId, matchMethod: 'manual' }).run();
    await readAll();
    expect(rows().find(({ name }) => name === 'web')).toMatchObject({ id: before?.id, machineId: otherId });
  });

  it('goes on with the others when one service has no usable answer', async () => {
    dokploy.answers.set('application.one', (response) => response.writeHead(500).end('{}'));
    await readAll();
    expect(
      rows()
        .map(({ name }) => name)
        .toSorted(),
    ).toEqual(['store', 'tools']);
    expect(readDokployReading(database)?.waiting).toBe(1);
    expect(list().notes.join()).toContain('does not know yet where 1 service runs');
    const before = questions();
    await readAll();
    expect(questions()).toBe(before);
  });

  it('skips without a key, and writes nothing with it', async () => {
    await readAll();
    expect(dokploy.requests.every(({ method }) => method === 'GET')).toBe(true);
    dokployReadAccess.remove(settings);
    await readAll();
    expect(database.select().from(integrationState).all()).toMatchObject([
      { integration: 'dokploy', problem: expect.stringContaining('not connected') },
    ]);
    expect(rows()).toHaveLength(3);
  });

  it('keeps no variable and no build secret', async () => {
    const planted = 'planted-secret-77';
    const answer = {
      ...dokployAnswers.readKey['application.one'],
      env: planted,
      buildSecrets: planted,
      buildArgs: planted,
    };
    dokploy.answerWith('application.one', answer);
    dokploy.answerWith('compose.one', { env: planted });
    await readAll();
    database.$client.pragma('wal_checkpoint(TRUNCATE)');
    expect(readFileSync(database.$client.name).includes(planted)).toBe(false);
    expect(JSON.stringify(written.mock.calls)).not.toContain(planted);
    expect(JSON.stringify(list())).not.toContain(planted);
  });
});

describe('what runs', () => {
  it('shows a stopped container although Dokploy says done, and gives no warning', async () => {
    await readAll();
    see(copperId, [ofProject(toolsApp, 'web', { isRunning: false }), ofSwarm(webApp)]);
    expect(find('tools')).toMatchObject({ state: 'stopped', deployStatus: 'done', seenAt: null });
    expect(find('web')).toMatchObject({ state: 'running', cpuPercent: 1, memoryBytes: 1000 });
    expect(listWarnings(database).get(copperId)).toBeUndefined();
  });

  it('says how many of the containers of a Compose service run', async () => {
    await readAll();
    see(copperId, [ofProject(toolsApp, 'web'), ofProject(toolsApp, 'cache', { isRunning: false })]);
    expect(find('tools')).toMatchObject({ state: 'partly', containers: { running: 1, total: 2 } });
  });

  it('leaves out the containers of earlier starts that Swarm keeps', async () => {
    await readAll();
    see(copperId, [ofSwarm(webApp), ofSwarm(webApp, { name: `${webApp}.1.old`, isRunning: false })]);
    expect(find('web')).toMatchObject({ state: 'running', containers: { running: 1, total: 1 } });
  });

  it('compares whole names, and lists what Dokploy does not manage', async () => {
    await readAll();
    see(copperId, [
      ofSwarm(webApp),
      container({ name: `${webApp}-2` }),
      ofSwarm(`${webApp}-2`),
      container({ name: webApp }),
      container({ name: 'by-hand', isRunning: false }),
    ]);
    expect(find('web')?.containers).toEqual({ running: 1, total: 1 });
    const byHand = list(copperId).services.filter(({ keeper }) => keeper === 'nobody');
    expect(
      byHand.map(({ name, state }) => `${name} ${state}`).toSorted((first, second) => first.localeCompare(second)),
    ).toEqual(['by-hand stopped', `${webApp} running`, `${webApp}-2 running`, `${webApp}-2 running`]);
  });

  it('adds up what the containers use, and says when one did not tell', async () => {
    await readAll();
    see(copperId, [ofProject(toolsApp, 'web', { cpuPercent: 2 }), ofProject(toolsApp, 'cache', { cpuPercent: null })]);
    expect(find('tools')).toMatchObject({ cpuPercent: 2, memoryBytes: 2000, isUsageIncomplete: true });
  });

  it('counts the containers of Dokploy and Fleet apart', async () => {
    await readAll();
    const own = [ofSwarm('dokploy'), container({ name: 'dokploy-traefik' }), ofProject('fleet', 'web')];
    see(atlasId, own);
    see(copperId, [ofProject('fleet', 'web')]);
    expect(list(atlasId).services.map(({ name }) => name)).toEqual(['store']);
    expect(list(atlasId).own).toMatchObject([
      { names: ['dokploy', 'dokploy-traefik', 'fleet-web-1'], cpuPercent: 3, memoryBytes: 3000 },
    ]);
    // Only the central machine has Fleet on it.
    expect(list(copperId).services.map(({ name }) => name)).toContain('fleet-web-1');
  });

  it('never calls something stopped that it does not know', async () => {
    await readAll();
    expect(list().services.map(({ state }) => state)).toEqual(['unknown', 'unknown', 'unknown']);
    see(copperId, [], false);
    expect(find('web')).toMatchObject({ state: 'unknown', containers: null });
    wait(1000);
    see(copperId, []);
    expect(find('web')?.state).toBe('stopped');
    wait(48 * hour);
    expect(find('web')).toMatchObject({ state: 'unknown', seenAt: expect.any(String) });
  });

  it('uses the last check of the machine without Pulse, and says how old that is', async () => {
    await readAll();
    wait(5 * minute);
    audit(copperId, [
      { name: webApp, isSwarmService: true, state: 'running' },
      { name: `${toolsApp}-web-1`, composeProject: toolsApp, state: 'exited' },
    ]);
    expect(find('web')).toMatchObject({ state: 'running', cpuPercent: null, seenAt: expect.any(String) });
    expect(find('tools')?.state).toBe('stopped');
    expect(list(copperId).canLook).toBe(true);
    // The newer of two sources counts.
    see(copperId, [ofSwarm(webApp, { isRunning: false })]);
    expect(find('web')).toMatchObject({ state: 'stopped', seenAt: null });
    expect(list(copperId).canLook).toBe(false);
  });

  it('knows nothing of a service that is newer than the last check', async () => {
    const deployedAt = (dokployAnswers.readKey['compose.one'].deployments[0] ?? { createdAt: '' }).createdAt;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.parse(deployedAt) + minute) });
    audit(copperId, [], new Date(Date.parse(deployedAt) - minute));
    await readAll();
    expect(find('tools')?.state).toBe('unknown');
  });

  it('leaves out containers that the last check could not see again', async () => {
    await readAll();
    wait(5 * minute);
    audit(copperId, [{ name: webApp, isSwarmService: true, state: 'running' }], new Date(), {
      partial: { containers: ['Docker did not answer'] },
      kept: { containers: [JSON.stringify([webApp])] },
    });
    expect(find('web')?.state).toBe('unknown');
  });

  it('takes the services of a stack for those of its Compose service', async () => {
    await readAll();
    see(copperId, [ofSwarm(`${toolsApp}_web`, { project: toolsApp })]);
    expect(find('tools')?.state).toBe('running');
    expect(list(copperId).services).toHaveLength(2);
  });

  it('sees the part of a stack that does not run', async () => {
    await readAll();
    see(copperId, [ofSwarm(`${toolsApp}_web`), ofSwarm(`${toolsApp}_db`, { isRunning: false })]);
    expect(find('tools')).toMatchObject({ state: 'partly', containers: { running: 1, total: 2 } });
    expect(list(copperId).services).toHaveLength(2);
  });

  it('finds the containers of a stack by their names when nothing says of which stack they are', async () => {
    await readAll();
    database.update(service).set({ appName: 'my_shop' }).where(eq(service.name, 'tools')).run();
    audit(copperId, [
      { name: 'my_shop_web', isSwarmService: true, state: 'running' },
      { name: 'my_shopping_web', isSwarmService: true, state: 'running' },
    ]);
    expect(find('tools')).toMatchObject({ state: 'running', containers: { running: 1, total: 1 } });
    expect(find('my_shopping_web')?.keeper).toBe('nobody');
  });

  it('says that containers can be missing', async () => {
    await readAll();
    see(copperId, [ofProject(toolsApp, 'web')], false);
    expect(find('tools')).toMatchObject({ state: 'running', isUsageIncomplete: true });
    expect(list().notes.join()).toContain('could not see all containers of copper');
  });

  it('shows the apps of TrueNAS by what TrueNAS says', () => {
    const { id } = machines.addMachine({ name: 'granite', lifecycle: 'active', primaryRoleId: machines.trueNas.id });
    const values = { machineId: id, source: 'truenas' as const, type: 'application' as const, lastSeenAt: new Date() };
    database
      .insert(service)
      .values({ ...values, externalId: 'photos', name: 'photos', runningState: 'RUNNING' })
      .run();
    // Nothing says that the reading is still right.
    expect(find('photos')).toMatchObject({ state: 'unknown', keeper: 'truenas', seenAt: expect.any(String) });
    // The dashboard gives the moment of the one that is first on the page.
    audit(id, [{ name: 'adguard', state: 'running' }], new Date(Date.now() - hour));
    const [first, second] = list(id).services;
    expect([first?.name, second?.name]).toEqual(['adguard', 'photos']);
    expect(first?.seenAt).not.toBe(second?.seenAt);
    expect(listMachines(database).find((one) => one.id === id)?.apps?.seenAt).toBe(first?.seenAt);
  });

  it('shows strange names as text and only some of very many containers', async () => {
    await readAll();
    const many = Array.from({ length: 5000 }, (_, index) => container({ name: `box-${index}` }));
    see(copperId, [container({ name: '<img src=x onerror=alert(1)>' }), ofSwarm(webApp), ...many]);
    const startedAt = performance.now();
    const page = list(copperId);
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(page.services).toHaveLength(502);
    expect(page.notes.join()).toContain('4501 more containers on copper');
    expect(listMachines(database).find(({ id }) => id === copperId)?.apps).toMatchObject({
      total: 5003,
      running: 5002,
      unknown: 0,
    });
  });
});

describe('warnings and the dashboard', () => {
  it('warns of an app in error, also while Dokploy is away, and not once Fleet no longer reads it', async () => {
    const failed = JSON.stringify(dokployAnswers.readKey['project.all']).replace(
      '"applicationStatus":"done"',
      '"applicationStatus":"error"',
    );
    dokploy.answerWith('project.all', failed);
    await readAll();
    expect(listWarnings(database).get(copperId)).toEqual(['Dokploy app in error: web']);
    database.update(schedule).set({ enabled: false }).where(eq(schedule.taskKey, 'dokploy_read')).run();
    expect(listWarnings(database).get(copperId)).toBeUndefined();
    database.update(schedule).set({ enabled: true }).where(eq(schedule.taskKey, 'dokploy_read')).run();
    removeKeys(database, settings, actor);
    expect(listWarnings(database).get(copperId)).toBeUndefined();
    expect(list().notes.join()).toContain('does not read Dokploy now');
    expect(listDokployServices(database)).toEqual([]);
  });

  it('counts the apps of each machine', async () => {
    const appsOf = (id: string) => listMachines(database).find((one) => one.id === id)?.apps;
    expect(appsOf(copperId)).toBeNull();
    await readAll();
    expect(appsOf(copperId)).toEqual({ total: 2, running: null, unknown: 2, seenAt: null });
    see(copperId, [ofSwarm(webApp), ofProject(toolsApp, 'web', { isRunning: false })]);
    expect(appsOf(copperId)).toEqual({ total: 2, running: 1, unknown: 0, seenAt: null });
    const emptyId = machines.addMachine({ name: 'iron', lifecycle: 'active' }).id;
    see(emptyId, []);
    expect(appsOf(emptyId)).toMatchObject({ total: 0, running: 0 });
  });
});

describe('the containers of Pulse', () => {
  let pulse: FakePulse;
  beforeEach(async () => {
    pulse = await startFakePulse();
    onTestFinished(() => pulse.stop());
    savePulseAccess(database, settings, pulse.access, actor);
    const seenAt = new Date().toISOString();
    const [agent] = recorded.agents;
    pulse.items = [
      {
        ...atlasItem,
        docker: agent?.docker ? { ...agent.docker, containerCount: recorded.containers.length } : null,
        sourceStatus: { docker: { status: 'online', lastSeen: seenAt } },
      },
    ];
    pulse.containers = recorded.containers.map((one) => ({ ...one, parentId: atlasItem.id }));
  });
  const poll = () => run('pulse_read', () => readPulse(database, settings, signal, []));
  const saved = () =>
    database
      .select()
      .from(snapshot)
      .where(and(eq(snapshot.integration, 'containers'), eq(snapshot.machineId, atlasId)))
      .get();

  it('are read with their state and use', async () => {
    await poll();
    const byName = new Map(list(atlasId).services.map((one) => [one.name, one]));
    expect(byName.get('loops')).toMatchObject({ state: 'stopped', cpuPercent: null });
    expect(byName.get('shop-local-faf59i')).toMatchObject({ state: 'running', containers: { running: 1, total: 1 } });
    expect(byName.get('shop-local-faf59i-2')?.state).toBe('stopped');
    expect(byName.get('pair-local-yipn4j-web-1')).toMatchObject({
      state: 'running',
      project: 'pair-local-yipn4j',
      // An idle one, for which Pulse leaves out the percentage.
      cpuPercent: 0,
      isUsageIncomplete: false,
    });
    expect(list(atlasId).own[0]?.names).toEqual(['dokploy', 'dokploy-traefik', 'fleet-web-1']);
  });

  it('do not hold up the use of the machines', async () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    timeout.mockImplementation((milliseconds) =>
      milliseconds === 20_000 ? AbortSignal.abort() : original(milliseconds),
    );
    onTestFinished(() => timeout.mockRestore());
    await poll();
    expect(saved()).toBeUndefined();
    expect(listMachines(database).find(({ id }) => id === atlasId)?.usage).not.toBeNull();
  });

  it('keep nothing else of their labels', async () => {
    pulse.containers = pulse.containers.map((one) => ({
      ...one,
      docker: {
        ...(one as { docker: object }).docker,
        labels: { password: 'planted-label-77' },
        env: 'planted-label-77',
      },
    }));
    await poll();
    expect(JSON.stringify(saved())).not.toContain('planted-label-77');
  });

  it('get cleaned and short names', async () => {
    const [first] = pulse.containers;
    pulse.containers = [{ ...first, name: `\u001b[31m${'x'.repeat(10_000)}` }];
    await poll();
    const name = list(atlasId).services.find((one) => one.name.includes('xxx'))?.name ?? '';
    expect(name).toHaveLength(200);
    expect(name).not.toContain('\u001b');
  });

  it('are incomplete when Pulse lists fewer than there are', async () => {
    pulse.containers = pulse.containers.slice(0, 1);
    await poll();
    expect(saved()?.payload).toMatchObject({ isComplete: false });
  });

  it('are all read over many pages', async () => {
    const [first] = pulse.containers;
    pulse.containers = Array.from({ length: 5000 }, (_, index) => ({
      ...first,
      id: `c${index}`,
      name: `box-${index}`,
    }));
    await poll();
    const payload = saved()?.payload as { containers: unknown[] } | undefined;
    expect(payload?.containers).toHaveLength(5000);
  });

  it('do not stop the rest of Pulse, and stay as they were', async () => {
    await poll();
    const before = saved();
    pulse.containers = [{ id: 5 }];
    await poll();
    expect(saved()).toEqual(before);
    expect(database.select().from(integrationState).all()).toMatchObject([{ integration: 'pulse', problem: null }]);
  });

  it('go when the machine is no longer linked', async () => {
    await poll();
    const [link] = readDiscovered(database).links;
    unlinkItem(database, link?.id ?? '', actor);
    await poll();
    expect(saved()).toBeUndefined();
  });

  it('say when the machine reported them, and not when Pulse was asked', async () => {
    const seenAt = new Date(Date.now() - 30 * minute).toISOString();
    pulse.items = pulse.items.map((one) => ({ ...one, sourceStatus: { docker: { lastSeen: seenAt } } }));
    await poll();
    expect(list(atlasId).services[0]).toMatchObject({ seenAt: expect.any(String), cpuPercent: null });
  });
});
