import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { listFindings, readMachineChecks } from '../../src/server/checks/readChecks';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  guest,
  integrationLink,
  machine,
  machineAddress,
  notification,
  service,
  snapshot,
} from '../../src/server/database/schema';
import { savePulseAccess } from '../../src/server/integrations/pulseAccess';
import { readTrueNasOfPulse } from '../../src/server/integrations/pulseTrueNas';
import { listEvents } from '../../src/server/events/events';
import { readMonitoring } from '../../src/server/machines/monitoring';
import { linkItem, readDiscovered } from '../../src/server/matching/discovered';
import { writeDailySummary } from '../../src/server/notifications/dailySummary';
import { addMissingSchedules, findDueTasks, runScheduledTask } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { describeTrueNas } from '../../src/server/trueNas/describeTrueNas';
import {
  removeTrueNasAccess,
  saveTrueNasAccess,
  trustTrueNasCertificate,
} from '../../src/server/trueNas/trueNasAccess';
import { listMachineUpdates } from '../../src/server/updatesOfMachines/listMachineUpdates';
import { readMachine } from '../../src/worker/readMachine/readMachine';
import { probePort, probeSshBanner } from '../../src/worker/ssh';
import { readPulse } from '../../src/worker/tasks/readPulse';
import { readTrueNas } from '../../src/worker/trueNas/readTrueNas';
import { startFakePulse, trueNasInPulse, type FakePulse, type TrueNasState } from '../fakePulse';
import { startFakeTrueNas, trueNasKeyText, trueNasUser } from '../fakeTrueNas';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock('../../src/worker/ssh', async (original) => ({
  ...(await original<typeof import('../../src/worker/ssh')>()),
  probePort: vi.fn(),
  probeSshBanner: vi.fn(),
}));

const actor = 'owner@example.dev';
const { signal } = new AbortController();
const hour = 3_600_000;

let database: Database;
let settings: WorkerSettings;
let pulse: FakePulse;
let machines: ReturnType<typeof prepareMachines>;
let machineId: string;

beforeEach(async () => {
  onTestFinished(() => void vi.unstubAllEnvs());
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  onTestFinished(() => void vi.restoreAllMocks());
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a1'.repeat(32),
  });
  database = await createDatabase();
  addMissingSchedules(database);
  machines = prepareMachines(database);
  machineId = machines.addMachine({
    name: 'granite',
    kind: 'dedicated',
    primaryRoleId: machines.trueNas.id,
    lifecycle: 'active',
    hosting: 'home',
  }).id;
  pulse = await startFakePulse();
  onTestFinished(() => pulse.stop());
  pulse.items = [];
  savePulseAccess(database, settings, pulse.access, actor);
});

const poll = () =>
  runScheduledTask(
    database,
    { taskKey: 'pulse_read', dueAt: new Date() },
    () => readPulse(database, settings, signal, []),
    signal,
  );
const become = async (state: TrueNasState) => {
  pulse.trueNas = trueNasInPulse(state);
  await poll();
};
const page = (now?: Date) => describeTrueNas(database, settings, machineId, now);
const status = (now = new Date()) => readMonitoring(database, { machineId, now }).get(machineId);
const findings = () => listFindings(database).map(({ severity, text }) => `${severity}: ${text}`);
const messages = () => database.select().from(notification).all();
const agentIn = (answer: FakePulse['trueNas']) =>
  answer.resources.find(({ type }) => type === 'agent') as unknown as {
    incidents: { code: string; summary: string; nativeSeverity: string }[];
  };

describe('a TrueNAS system that Pulse reads', () => {
  it('shows everything without a key in Fleet', async () => {
    await become('healthy');
    expect(page()).toMatchObject({ access: { state: 'missing' }, reading: { source: 'pulse', isCurrent: true } });
    const data = page()?.reading?.data;
    expect(data?.pools?.map(({ name, status: state, isBoot, isHealthy }) => [name, state, isBoot, isHealthy])).toEqual([
      ['boot-pool', 'ONLINE', true, true],
      ['tank', 'ONLINE', false, true],
      ['vault', 'ONLINE', false, true],
    ]);
    expect(data?.disks?.map(({ serial, pool, status: state }) => [serial, pool, state])).toEqual([
      ['DATA1', 'tank', 'ONLINE'],
      ['BOOT0', 'boot-pool', 'ONLINE'],
      ['DATA2', 'tank', 'ONLINE'],
      ['DATA4', 'vault', 'ONLINE'],
      ['DATA3', 'vault', 'ONLINE'],
    ]);
    expect(data).toMatchObject({
      version: '25.10.10',
      cpuPercent: 0,
      memoryTotalBytes: 8_333_586_432,
      memoryUsedBytes: 1_888_518_848,
      cacheBytes: 4_131_626_304,
      stoppedServices: ['snmp'],
      apps: [{ name: 'hello', state: 'RUNNING', hasUpdate: false, ports: [8088] }],
      virtualMachines: [{ name: 'copper', state: 'STOPPED' }],
      replications: [{ name: 'nightly', state: 'ERROR' }],
      update: null,
      notRead: [],
    });
    // Unknown, and not freezing.
    expect(data?.disks?.[0]?.temperature).toBeNull();
    expect(status()?.usage).toMatchObject({ memoryUsedBytes: 1_888_518_848, isCurrent: true });
    expect(database.select().from(machine).get()).toMatchObject({ os: 'TrueNAS 25.10.10', threads: 4, ramMb: 7948 });
  });

  it('gives its apps to the services, and its virtual machines to nobody', async () => {
    await become('healthy');
    expect(database.select().from(service).all()).toMatchObject([
      { machineId, source: 'truenas', name: 'hello', runningState: 'RUNNING' },
    ]);
    expect(database.select().from(machine).all()).toHaveLength(1);
    expect(database.select().from(guest).all()).toEqual([]);
    expect(readDiscovered(database).found).toEqual([]);

    pulse.trueNas.resources = pulse.trueNas.resources.filter(({ type }) => type !== 'app-container');
    await poll();
    expect(database.select().from(service).all()).toEqual([]);

    await become('healthy');
    database.update(machine).set({ primaryRoleId: machines.applications.id }).run();
    await poll();
    expect(database.select().from(service).all()).toEqual([]);
    // Nothing would ever judge its findings again.
    expect(database.select().from(checkResult).all()).toEqual([]);
  });

  it('takes no finding along from a former main role', async () => {
    await become('healthy');
    database
      .update(checkResult)
      .set({ checkKey: 'firewall_on' })
      .where(eq(checkResult.checkKey, 'truenas_disks'))
      .run();
    await poll();
    const keys = readMachineChecks(database, machineId).checks.map(({ key }) => key);
    expect(keys).not.toContain('firewall_on');
    expect(keys).toContain('truenas_disks');
  });

  it('is linked by hand when its hostname is another name', async () => {
    pulse.trueNas = trueNasInPulse('healthy', 'truenas');
    await poll();
    expect(page()?.reading).toBeNull();
    const [found] = readDiscovered(database).found;
    expect(found).toMatchObject({ name: 'truenas', addresses: [] });
    expect(linkItem(database, { itemId: found?.id ?? '', machineId }, actor)).toMatchObject({ ok: true });
    await poll();
    expect(page()?.reading?.data.version).toBe('25.10.10');
  });

  it('is a warning with a lost disk, a failed replication and what TrueNAS says', async () => {
    await become('degraded');
    await poll();
    expect(findings().toSorted()).toEqual([
      'warning: The disk with the serial number DATA1 is OFFLINE',
      'warning: The pool tank is DEGRADED',
      'warning: The replication nightly failed',
    ]);
    expect(status()).toMatchObject({ status: 'warning' });
    expect(page()?.reading?.data.alerts?.[0]?.text).not.toContain('<');
    expect(messages()).toEqual([]);
    database.transaction((transaction) => writeDailySummary(transaction));
    expect(messages()[0]?.body).toContain('granite, Storage');

    await become('healthy');
    expect(findings()).toEqual(['warning: The replication nightly failed']);
  });

  it('is at risk with a faulted pool, which comes first and is told once', async () => {
    await become('faulted');
    await poll();
    expect(findings()[0]).toBe('critical: The pool vault is SUSPENDED');
    expect(status()).toMatchObject({ status: 'at_risk' });
    expect(messages()).toMatchObject([{ severity: 'critical', machineId }]);
    const { pools, disks } = page()?.reading?.data ?? {};
    expect(pools?.map(({ name }) => name)).toEqual(['vault', 'tank', 'boot-pool']);
    // One that is gone from the system is only in its pool.
    expect(disks?.filter(({ serial }) => serial === null)).toMatchObject([
      { pool: 'vault', status: 'REMOVED', sizeBytes: null },
      { pool: 'vault', errorCount: 9 },
    ]);
  });

  it('ends a failed replication that was deleted there, which Pulse goes on listing', async () => {
    await become('healthy');
    expect(findings()).toEqual(['warning: The replication nightly failed']);
    const agent = agentIn(pulse.trueNas);
    agent.incidents = agent.incidents.filter(({ code }) => code !== 'truenas_replication');
    await poll();
    expect(findings()).toEqual([]);
    expect(page()?.reading?.data.replications).toEqual([]);
  });

  it('warns about a disk that TrueNAS itself says fails, and about other critical alerts', async () => {
    pulse.trueNas = trueNasInPulse('healthy');
    const [first] = agentIn(pulse.trueNas).incidents;
    agentIn(pulse.trueNas).incidents = [
      ['truenas_smart', 'Disk sda has uncorrected errors', 'WARNING'],
      ['truenas_ups', 'The UPS runs on its battery', 'CRITICAL'],
      ['truenas_apps', 'An app has an update', 'INFO'],
    ].map(
      ([code, summary, nativeSeverity], index) =>
        ({ ...first, nativeId: `a${index}`, source: code, code, summary, nativeSeverity }) as never,
    );
    await poll();
    expect(findings().toSorted()).toEqual([
      'warning: Disk sda has uncorrected errors',
      'warning: The UPS runs on its battery',
    ]);
  });

  it('warns about a full pool, and not about the disk of the system', async () => {
    pulse.trueNas = trueNasInPulse('healthy');
    for (const one of pulse.trueNas.resources.filter(({ type }) => type === 'storage')) {
      Object.assign(one, { metrics: { disk: { used: one.name === 'vault' ? 10 : 95, total: 100 } } });
    }
    await poll();
    expect(status()?.reasons).toContain('Pool tank 95% full');
    expect(status()?.reasons.join()).not.toMatch(/boot-pool|vault/);
  });

  it('keeps what was read, ends no finding and says that it is old when Pulse has no new answer', async () => {
    await become('faulted');
    const before = findings();
    pulse.trueNas = trueNasInPulse('healthy', 'granite', new Date(Date.now() - hour));
    await poll();
    expect(findings()).toEqual(before);
    expect(page()?.reading).toMatchObject({ isCurrent: false });
    expect(readMachineChecks(database, machineId).checks.every(({ state }) => state === 'unknown')).toBe(true);
  });

  it('is not online when only Pulse goes on, which repeats what it knew', async () => {
    pulse.trueNas = trueNasInPulse('healthy', 'granite', new Date(Date.now() - hour));
    agentIn(pulse.trueNas).incidents = [];
    await poll();
    expect(findings()).toEqual([]);
    expect(status()).toMatchObject({ status: 'unknown', reasons: ['Only outdated data from Pulse'] });
    expect(status()?.lastSeen?.sortKey).toBeLessThan(Date.now() - hour / 2);
  });

  it('is unknown, and loses no finding, while Pulse does not answer', async () => {
    await become('faulted');
    const before = findings();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + hour });
    onTestFinished(() => void vi.useRealTimers());
    savePulseAccess(database, settings, { ...pulse.access, readToken: 'wrong' }, actor);
    await expect(poll()).rejects.toThrow();
    expect(readMachineChecks(database, machineId).checks.every(({ state }) => state === 'unknown')).toBe(true);
    expect(findings()).toEqual(before);
  });

  it('loses what was found when its item is unlinked, and what a former role left', async () => {
    await become('faulted');
    expect(status()?.status).toBe('at_risk');
    database
      .update(checkResult)
      .set({ checkKey: 'firewall_on' })
      .where(eq(checkResult.checkKey, 'truenas_disks'))
      .run();
    pulse.trueNas = trueNasInPulse('faulted', 'another-name');
    database.delete(integrationLink).run();
    database.delete(snapshot).run();
    await poll();
    expect(page()?.reading).toBeNull();
    expect(database.select().from(checkResult).all()).toEqual([]);
    expect(database.select().from(service).all()).toEqual([]);
  });

  it('is told of a failed replication whose run Pulse does not list', async () => {
    pulse.trueNas = { ...trueNasInPulse('healthy'), runs: [] };
    await poll();
    expect(findings()).toEqual([expect.stringMatching(/^warning: Replication "nightly" failed/)]);
  });

  it('is read also when another system or one pool is in an unknown form', async () => {
    pulse.trueNas = trueNasInPulse('healthy');
    const { resources } = trueNasInPulse('healthy', 'strange');
    const strange = resources.find(({ type }) => type === 'agent');
    if (strange) pulse.trueNas.resources.push(Object.assign(strange, { id: 'agent-strange', truenas: {} }));
    await poll();
    expect(page()?.reading?.data.pools).toHaveLength(3);

    await become('faulted');
    const pool = pulse.trueNas.resources.find(({ type, name }) => type === 'storage' && name === 'vault');
    Object.assign(pool ?? {}, { storage: {} });
    await poll();
    expect(page()?.reading?.data).toMatchObject({ pools: null, apps: [{ name: 'hello' }] });
    expect(page()?.reading?.data.notRead.join()).toContain('Pools: Pulse sent a response in a format');
    // It must not look repaired.
    expect(findings()[0]).toBe('critical: The pool vault is SUSPENDED');
  });

  it('keeps the others, and what was found, when Pulse does not give one part', async () => {
    await become('healthy');
    pulse.trueNas.runs = null;
    await poll();
    expect(page()?.reading?.data).toMatchObject({
      replications: null,
      notRead: ['Replications: Pulse responded with HTTP 500'],
    });
    expect(findings()).toContain('warning: The replication nightly failed');
    expect(page()?.reading?.data.pools).toHaveLength(3);
  });

  it('asks Pulse nothing more while there is no TrueNAS system in Fleet', async () => {
    database.delete(machine).run();
    await become('healthy');
    expect(pulse.requests.filter((request) => request.includes('truenas'))).toEqual([]);
  });

  it('has its version on the page Updates, and nobody says whether a newer one waits', async () => {
    await become('healthy');
    const row = listMachineUpdates(database, settings).machines.find(({ id }) => id === machineId);
    expect(row).toMatchObject({ urgency: 'not_checked', trueNas: { version: '25.10.10', newVersion: null } });
  });

  it('is read with the token that may only read', async () => {
    pulse.trueNas = trueNasInPulse('healthy');
    const found = await readTrueNasOfPulse({ ...pulse.access, readToken: pulse.access.readToken }, signal);
    expect([...found.keys()]).toHaveLength(1);
    expect(pulse.requests.every((request) => request.startsWith('GET '))).toBe(true);
  });
});

describe('a key in Fleet beside Pulse', () => {
  const address = '127.0.0.1';

  it('wins while it works, and leaves the findings to Pulse when it is removed', async () => {
    const trueNas = await startFakeTrueNas();
    onTestFinished(() => trueNas.stop());
    const addressRow = { machineId, address, family: 'ipv4', scope: 'tailnet', source: 'entered' } as const;
    database
      .insert(machineAddress)
      .values({ ...addressRow, firstSeenAt: new Date(), lastSeenAt: new Date() })
      .run();
    const look = () =>
      runScheduledTask(
        database,
        { taskKey: 'truenas_read', dueAt: new Date() },
        () => readTrueNas(database, settings, signal, []),
        signal,
      );
    await become('faulted');
    const entered = { machineId, address, port: trueNas.port, username: trueNasUser, apiKey: trueNasKeyText };
    expect(saveTrueNasAccess(database, settings, entered, actor)).toEqual({ ok: true });
    await look();
    // The certificate is not trusted yet, so Pulse still counts.
    expect(page()).toMatchObject({ problem: { kind: 'certificate' }, reading: { source: 'pulse' } });
    expect(findings()[0]).toBe('critical: The pool vault is SUSPENDED');
    const { fingerprint } = trueNas;
    expect(trustTrueNasCertificate(database, settings, { machineId, fingerprint }, actor)).toEqual({ ok: true });
    await look();
    expect(page()?.reading).toMatchObject({ source: 'truenas', data: { cpuModel: expect.any(String) } });
    expect(findings()).toEqual([]);
    await poll();
    expect(findings()).toEqual([]);

    trueNas.loginResult = 'AUTH_ERR';
    await look();
    expect(page()?.reading?.source).toBe('pulse');
    expect(findings()).toContain('critical: The pool vault is SUSPENDED');
    const told = messages().length;
    removeTrueNasAccess(database, settings, machineId, actor);
    await poll();
    expect(findings()).toContain('critical: The pool vault is SUSPENDED');
    expect(findings().join()).not.toContain('API key');
    expect(messages()).toHaveLength(told);
    expect(database.select().from(snapshot).all()).toHaveLength(1);
  });
});

describe('the look from outside', () => {
  const publicAddress = '192.0.2.40';
  const addPublicAddress = () =>
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: publicAddress,
        family: 'ipv4',
        scope: 'public',
        source: 'entered',
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      })
      .run();
  const look = () => readMachine({ database, settings: { ...settings, NODE_ENV: 'production' }, signal, machineId });
  /** Some time in the next day, because the full check has a window. */
  const listDue = () => {
    const moments = Array.from({ length: 48 }, (_, index) => new Date(Date.now() + (index * hour) / 2));
    const due = moments.flatMap((moment) => findDueTasks(database, moment));
    return [...new Set(due.filter((one) => one.machineId === machineId).map(({ taskKey }) => taskKey))];
  };
  const open = new Set<number>();

  beforeEach(() => {
    open.clear();
    vi.mocked(probePort).mockReset();
    vi.mocked(probePort).mockImplementation((_, port) => Promise.resolve(open.has(port) ? 'open' : 'silent'));
    vi.mocked(probeSshBanner).mockResolvedValue(false);
    database.update(machine).set({ hosting: 'provider' }).run();
  });

  it('is only for one with a public address, and is the only check with the interval of the full one', () => {
    expect(listDue()).toEqual([]);
    addPublicAddress();
    expect(listDue()).toEqual(['full_check']);
    database.update(machine).set({ hosting: 'home' }).run();
    expect(listDue()).toEqual([]);
  });

  it('finds SSH and the port of an app, without a login', async () => {
    addPublicAddress();
    await become('healthy');
    await look();
    const ofOutside = () =>
      readMachineChecks(database, machineId).checks.filter(({ area }) => area === 'ssh' || area === 'exposure');
    expect(ofOutside().map(({ key, state }) => [key, state])).toEqual([
      ['exposure_from_outside', 'ok'],
      ['ssh_public_ports', 'ok'],
    ]);
    open.add(22).add(8088);
    await look();
    expect(ofOutside().find(({ key }) => key === 'ssh_public_ports')).toMatchObject({
      state: 'changed',
      severity: 'critical',
      differences: expect.toSatisfy(
        (found: { canFix: boolean }[]) => found.length > 0 && found.every(({ canFix }) => !canFix),
      ),
    });
    expect(JSON.stringify(ofOutside())).toContain('Port 8088 answers from outside over IPv4');

    // The answers of Pulse leave these results alone.
    await poll();
    expect(ofOutside()).toHaveLength(2);
    database.delete(machineAddress).where(eq(machineAddress.address, publicAddress)).run();
    await look();
    expect(ofOutside()).toEqual([]);
    expect(listEvents(database, machineId).map(({ message }) => message)).toContain(
      'No longer checked, Public SSH is closed: Port 22 over IPv4: Open to the internet',
    );
    expect(listDue()).toEqual([]);
    expect(database.select().from(checkResult).all().length).toBeGreaterThan(0);
  });
});
