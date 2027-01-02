import { execFileSync } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { listFindings, readChecksPage, checkNow, readMachineChecks } from '../../src/server/checks/readChecks';
import { startBenchmark } from '../../src/server/benchmarks/queueBenchmark';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  integrationState,
  job,
  machine,
  machineAddress,
  notification,
  scheduleRun,
  snapshot,
  taskRequest,
} from '../../src/server/database/schema';
import { listEvents } from '../../src/server/events/events';
import {
  runJobAgain,
  startHostKeyReading,
  startLockdown,
  startLogJob,
  startLoginTest,
  startMachineChange,
  startPulseInstallation,
  startRegistration,
  startRestart,
  startSetup,
  startUpdates,
  startUpdateSchedule,
  turnOffFirstLogin,
} from '../../src/server/jobs/changeJobs';
import { listCheckedMachines } from '../../src/server/machines/checkedMachines';
import { readMonitoring } from '../../src/server/machines/monitoring';
import { addMissingSchedules, findDueTasks, runScheduledTask } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { saveAccess } from '../../src/server/ssh/access';
import { describeTrueNas } from '../../src/server/trueNas/describeTrueNas';
import {
  removeTrueNasAccess,
  saveTrueNasAccess,
  trustTrueNasCertificate,
} from '../../src/server/trueNas/trueNasAccess';
import { saveAutomaticUpdates } from '../../src/server/updatesOfMachines/automaticUpdates';
import { assignMachine } from '../../src/server/machines/changeMachine';
import { listMachineUpdates } from '../../src/server/updatesOfMachines/listMachineUpdates';
import { readMachineUpdates } from '../../src/server/updatesOfMachines/readMachineUpdates';
import { jobTypes, trueNasSetupJob, type TrueNasAccessInput } from '../../src/shared';
import { readTrueNas } from '../../src/worker/trueNas/readTrueNas';
import {
  degradedAlert,
  degradedPools,
  failedReplication,
  replicationAlert,
  startFakeTrueNas,
  trueNasKeyText,
  trueNasUser,
  type FakeTrueNas,
} from '../fakeTrueNas';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const { signal } = new AbortController();
// Everything on this computer answers for a loopback address, which no real machine in Fleet can have.
const address = '127.0.0.1';

let database: Database;
let settings: WorkerSettings;
let dataDirectory: string;
let trueNas: FakeTrueNas;
let machines: ReturnType<typeof prepareMachines>;
let machineId: string;
let output: string[];

type Scope = (typeof machineAddress.$inferInsert)['scope'];
const addAddress = (id: string, host: string, scope: Scope) =>
  database
    .insert(machineAddress)
    .values({
      machineId: id,
      address: host,
      family: 'ipv4',
      scope,
      source: 'entered',
      isPrimary: true,
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    })
    .returning()
    .get().id;

beforeEach(async () => {
  onTestFinished(() => void vi.unstubAllEnvs());
  output = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => output.push(String(text)) > 0);
  onTestFinished(() => void vi.restoreAllMocks());
  dataDirectory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: dataDirectory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: 'alex',
  });
  database = await createDatabase();
  addMissingSchedules(database);
  machines = prepareMachines(database);
  machineId = machines.addMachine({
    name: 'granite',
    kind: 'dedicated',
    primaryRoleId: machines.trueNas.id,
    lifecycle: 'active',
  }).id;
  addAddress(machineId, address, 'public');
  trueNas = await startFakeTrueNas();
  onTestFinished(() => trueNas.stop());
});

const enter = (change: Partial<TrueNasAccessInput> = {}) =>
  saveTrueNasAccess(
    database,
    settings,
    { machineId, address, port: trueNas.port, username: trueNasUser, apiKey: trueNasKeyText, ...change },
    actor,
  );
const poll = () =>
  runScheduledTask(
    database,
    { taskKey: 'truenas_read', machineId: null, dueAt: new Date() },
    () => readTrueNas(database, settings, signal, []),
    signal,
  );
const page = () => describeTrueNas(database, settings, machineId);
const trust = (fingerprint = page()?.problem?.fingerprint ?? '') =>
  trustTrueNasCertificate(database, settings, { machineId, fingerprint }, actor);
/** As the owner does it: enter the key, see the certificate, trust it. */
const connect = async () => {
  expect(enter()).toEqual({ ok: true });
  await poll();
  expect(trust()).toEqual({ ok: true });
  await poll();
};
const status = () => readMonitoring(database, { machineId }).get(machineId);
const findings = () => listFindings(database).map(({ severity, text }) => `${severity}: ${text}`);
const messages = () => database.select().from(notification).all();
const breakPool = () => {
  trueNas.answers['pool.query'] = degradedPools;
  trueNas.answers['alert.list'] = [degradedAlert];
};
const healPool = (healthy: unknown) => {
  trueNas.answers['pool.query'] = healthy;
  trueNas.answers['alert.list'] = [];
};

it('does not count as a run while Fleet has no API key', async () => {
  expect(await poll()).toEqual({ isNotSetUp: true });
  await connect();
  expect(await poll()).toBeUndefined();
});

describe('the certificate', () => {
  it('comes before the key, which nobody gets who shows another one', async () => {
    enter();
    await poll();
    expect(page()?.problem).toMatchObject({ kind: 'certificate', fingerprint: trueNas.fingerprint });
    expect(trueNas.received).toEqual([]);
    expect(page()?.reading).toBeNull();

    trust();
    await poll();
    expect(page()).toMatchObject({ problem: null, reading: { data: { version: '25.10.10' } } });

    trueNas.received.length = 0;
    trueNas.changeCertificate();
    await poll();
    expect(trueNas.received).toEqual([]);
    expect(page()?.problem?.text).toContain('a different certificate than the one you trusted');
    expect(page()?.reading?.data.version).toBe('25.10.10');
  });

  it('is trusted only when it is the one that the page showed', async () => {
    enter();
    expect(trust(trueNas.fingerprint)).toMatchObject({ ok: false });
    await poll();
    expect(trust('AB:'.repeat(31) + 'AB')).toMatchObject({ ok: false });
    expect(trust()).toEqual({ ok: true });
  });

  it('stays trusted with a new key, and not at another place', async () => {
    await connect();
    enter();
    expect(page()?.access.fingerprint).toBe(trueNas.fingerprint);
    enter({ port: trueNas.port + 1 });
    expect(page()?.access.fingerprint).toBeNull();
  });
});

describe('reading', () => {
  it('gives the pools, disks, memory without the cache and the version', async () => {
    trueNas.answers['app.query'] = [{ name: 'photos', state: 'RUNNING', upgrade_available: true }];
    trueNas.answers['vm.query'] = [{ name: 'copper', status: { state: 'STOPPED' } }];
    trueNas.answers['service.query'] = [
      { service: 'nfs', enable: true, state: 'STOPPED' },
      { service: 'ftp', enable: false, state: 'STOPPED' },
      { service: 'cifs', enable: true, state: 'RUNNING' },
    ];
    await connect();
    const data = page()?.reading?.data;
    expect(data?.pools?.map(({ name, status: state, isBoot }) => [name, state, isBoot])).toEqual([
      ['tank', 'ONLINE', false],
      ['vault', 'ONLINE', false],
      ['boot-pool', 'ONLINE', true],
    ]);
    expect(data?.disks).toHaveLength(5);
    expect(data?.disks?.find(({ serial }) => serial === 'DATA1')).toMatchObject({
      pool: 'tank',
      status: 'ONLINE',
      temperature: 32,
      errorCount: 0,
    });
    expect(data).toMatchObject({
      memoryUsedBytes: 8_333_590_528 - 3_249_696_768 - 3_778_178_624,
      cacheBytes: 3_778_178_624,
      stoppedServices: ['nfs'],
      apps: [{ name: 'photos', hasUpdate: true }],
      virtualMachines: [{ name: 'copper', state: 'STOPPED' }],
      canChange: false,
      notRead: [],
    });
    expect(status()).toMatchObject({ status: 'healthy', reasons: ['Online, says TrueNAS'] });
    expect(status()?.usage).toMatchObject({ cpuPercent: 11, isCurrent: true });
    expect(database.select().from(machine).where(eq(machine.id, machineId)).get()).toMatchObject({
      os: 'TrueNAS 25.10.10',
      threads: 4,
    });
  });

  it('calls only methods that look', async () => {
    await connect();
    const allowed =
      /^(auth\.login_ex|auth\.me|system\.info|core\.subscribe|update\.status|boot\.get_state|disk\.temperatures|alert\.list|[a-z]+\.query)$/;
    expect(trueNas.calls.filter((method) => !allowed.test(method))).toEqual([]);
  });

  it('keeps the rest when the key may not read a part, and says which', async () => {
    delete trueNas.answers['replication.query'];
    trueNas.answers['pool.query'] = [{ name: 'tank' }];
    await connect();
    const data = page()?.reading?.data;
    expect(data).toMatchObject({ pools: null, disks: null, replications: null, version: '25.10.10' });
    expect(data?.notRead).toEqual([
      expect.stringContaining('pool.query: a response that Fleet does not recognize'),
      'replication.query: [EACCES] Not authorized',
    ]);
    // Nobody looked, which is not the same as nothing found.
    const { checks } = readMachineChecks(database, machineId);
    expect(checks.find(({ key }) => key === 'truenas_pools')?.state).toBe('unknown');
  });

  it('shows texts without tags and signs that turn them around', async () => {
    trueNas.answers['alert.list'] = [
      { ...degradedAlert, klass: 'Other', formatted: '<b>Fan</b> 1 &lt;stopped&gt;\u202e<br>now' },
    ];
    await connect();
    expect(page()?.reading?.data.alerts?.[0]?.text).toBe('Fan 1 <stopped> now');
  });

  it('keeps what was read when one answer never comes', { timeout: 30_000 }, async () => {
    breakPool();
    trueNas.silentMethods.push('update.status');
    await connect();
    expect(page()?.problem).toBeNull();
    expect(page()?.reading?.data.notRead).toEqual(['update.status: TrueNAS did not respond in time']);
    expect(findings()).toContain('warning: The pool tank is DEGRADED');
  });

  it('is not fooled by strange values, or by more disks than anybody has', async () => {
    const [pool] = trueNas.answers['pool.query'] as [object];
    const device = { type: 'DISK', status: 'ONLINE', disk: 'x' };
    trueNas.answers['pool.query'] = [{ ...pool, topology: { data: Array.from({ length: 20_000 }, () => device) } }];
    trueNas.answers['system.info'] = {
      ...(trueNas.answers['system.info'] as object),
      boottime: { $date: 8e15 },
    };
    trueNas.answers['disk.query'] = [{ name: 'constructor', serial: 'DATA1' }];
    await connect();
    const data = page()?.reading?.data;
    expect(data).toMatchObject({ version: '25.10.10', startedAt: null });
    expect(data?.disks?.[0]).toMatchObject({ name: 'constructor', temperature: null });
    expect(data?.disks?.length).toBeLessThanOrEqual(1000);
  });

  it('forgets nothing and says why when TrueNAS cannot be used', async () => {
    await connect();
    const readAt = page()?.reading?.readAt;
    const failWith = async (text: string) => {
      await poll();
      expect(page()?.problem?.text).toContain(text);
      expect(page()?.reading).toMatchObject({ readAt, data: { version: '25.10.10' } });
      expect(database.select().from(integrationState).get()?.problem).toBeNull();
    };
    trueNas.loginResult = 'AUTH_ERR';
    await failWith('TrueNAS refuses the API key');
    expect(findings()).toEqual([
      'warning: TrueNAS refuses the API key. It is wrong, was revoked, or belongs to another user',
    ]);
    trueNas.loginResult = 'EXPIRED';
    await failWith('The API key has expired');
    trueNas.loginResult = 'NEW';
    await failWith('in a way that Fleet does not recognize');
    trueNas.loginResult = null;
    trueNas.isOld = true;
    await failWith('Fleet needs TrueNAS 25.04 or newer');
    await trueNas.stop();
    await failWith(`TrueNAS does not respond at ${address}:${trueNas.port}`);
    expect(messages()).toEqual([]);
  });

  it('gets old when nothing answers any more, and does not call the machine down', async () => {
    await connect();
    await trueNas.stop();
    await poll();
    const later = new Date(Date.now() + 3_600_000);
    expect(readMonitoring(database, { machineId, now: later }).get(machineId)).toMatchObject({
      isDown: false,
      reasons: ['Only outdated data from TrueNAS'],
    });
    expect(describeTrueNas(database, settings, machineId, later)?.reading?.isCurrent).toBe(false);
  });

  it('refuses a private address that is not at home, and one that was removed', async () => {
    const id = addAddress(machineId, '10.0.0.9', 'private');
    enter({ address: '10.0.0.9' });
    await poll();
    expect(page()?.problem?.text).toContain('is not at home');
    database.update(machineAddress).set({ status: 'missing' }).where(eq(machineAddress.id, id)).run();
    await poll();
    expect(page()?.problem?.text).toContain('is no longer an address of this machine');
    expect(enter({ address: '10.0.0.9' })).toMatchObject({ ok: false });
  });

  it('leaves alone what the owner changed while it ran', async () => {
    await connect();
    trueNas.isSilent = true;
    const running = poll();
    await vi.waitFor(() => expect(trueNas.calls.filter((method) => method === 'auth.login_ex')).toHaveLength(2));
    removeTrueNasAccess(database, settings, machineId, actor);
    await trueNas.stop();
    await running;
    expect(database.select().from(snapshot).all()).toEqual([]);
    expect(database.select().from(checkResult).all()).toEqual([]);
  });

  it('removes the key of a machine that is no TrueNAS system any more', async () => {
    await connect();
    database.update(machine).set({ primaryRoleId: machines.applications.id }).where(eq(machine.id, machineId)).run();
    await poll();
    expect(readdirSync(join(dataDirectory, 'integrations'))).toEqual([]);
    expect(database.select().from(checkResult).all()).toEqual([]);
  });
});

describe('the checks', () => {
  it('warn of a degraded pool, and end when it is healthy', async () => {
    await connect();
    expect(readMachineChecks(database, machineId)).toMatchObject({ isChecked: true });
    expect(findings()).toEqual([]);
    const healthy = trueNas.answers['pool.query'];
    breakPool();
    await poll();
    await poll();
    expect(findings().toSorted()).toEqual([
      'warning: The disk with the serial number DATA2 is OFFLINE',
      'warning: The pool tank is DEGRADED',
    ]);
    expect(messages()).toEqual([]);
    expect(status()).toMatchObject({ status: 'warning', reasons: ['Finding: Storage'] });

    // An answer that says nothing about the pool ends nothing.
    trueNas.loginResult = 'AUTH_ERR';
    await poll();
    expect(findings()).toContain('warning: The pool tank is DEGRADED');
    trueNas.loginResult = null;
    healPool(healthy);
    await poll();
    expect(findings()).toEqual([]);
    expect(status()).toMatchObject({ status: 'healthy' });
    expect(listEvents(database, machineId).map(({ message }) => message)).toContain(
      'As expected again. Found before: A pool has a problem: The pool tank is DEGRADED',
    );
  });

  it('tell of a pool that gets worse', async () => {
    await connect();
    breakPool();
    await poll();
    trueNas.answers['pool.query'] = degradedPools.map((pool) =>
      pool.name === 'tank' ? { ...pool, status: 'FAULTED' } : pool,
    );
    await poll();
    await poll();
    expect(findings()[0]).toBe('critical: The pool tank is FAULTED');
    expect(status()).toMatchObject({ status: 'at_risk' });
    expect(messages()).toMatchObject([
      { severity: 'critical', machineId, body: 'A pool has a problem: The pool tank is FAULTED' },
    ]);
  });

  it('are not ended by a pool that is missing in the list, or by one that does not say how its disks are', async () => {
    breakPool();
    await connect();
    const before = findings().toSorted();
    expect(before).toHaveLength(2);
    trueNas.answers['pool.query'] = degradedPools.map((pool) =>
      pool.name === 'tank' ? { ...pool, topology: null } : pool,
    );
    await poll();
    expect(findings().toSorted()).toEqual(before);
    trueNas.answers['pool.query'] = degradedPools.filter(({ name }) => name !== 'tank');
    trueNas.answers['alert.list'] = [];
    await poll();
    expect(findings()).toContain('warning: The pool tank is DEGRADED');
  });

  it('show the alert about a pool that is not in the list', async () => {
    await connect();
    breakPool();
    trueNas.answers['pool.query'] = degradedPools.filter(({ name }) => name !== 'tank');
    await poll();
    expect(findings()).toEqual([expect.stringContaining('warning: Pool tank state is DEGRADED')]);
  });

  it('find a failed replication once, critical alerts, and a key that can do too much', async () => {
    const [replication] = trueNas.answers['replication.query'] as [object];
    trueNas.answers['replication.query'] = [{ ...replication, state: failedReplication }];
    trueNas.answers['alert.list'] = [
      replicationAlert,
      { ...degradedAlert, uuid: 'hot', klass: 'DiskTemperatureTooHot', formatted: 'Disk sda is 66 °C' },
      { ...degradedAlert, uuid: 'calm', klass: 'AppUpdate', level: 'INFO', formatted: 'Update available' },
      { ...degradedAlert, uuid: 'seen', klass: 'UPSOnBattery', dismissed: true },
    ];
    trueNas.answers['auth.me'] = { privilege: { roles: { $set: ['READONLY_ADMIN', 'POOL_WRITE'] } } };
    await connect();
    expect(findings().toSorted()).toEqual([
      'warning: Disk sda is 66 °C',
      'warning: The API key may do more than look',
      'warning: The replication nightly failed',
    ]);
    expect(status()?.reasons).toEqual(['Finding: TrueNAS, Storage']);
    expect(messages()).toEqual([]);
  });

  it('end nothing that nobody has looked at again', async () => {
    const [replication] = trueNas.answers['replication.query'] as [object];
    const withState = (state: object) => (trueNas.answers['replication.query'] = [{ ...replication, state }]);
    withState(failedReplication);
    trueNas.answers['auth.me'] = { privilege: { roles: { $set: ['READONLY_ADMIN', 'FULL_ADMIN'] } } };
    breakPool();
    await connect();
    const before = findings();
    expect(before).toHaveLength(4);

    withState({ state: 'RUNNING' });
    delete trueNas.answers['auth.me'];
    delete trueNas.answers['boot.get_state'];
    await poll();
    expect(findings()).toEqual(before);
    const states = readMachineChecks(database, machineId).checks.map(({ key, state }) => [key, state]);
    expect(states).toContainEqual(['truenas_alerts', 'ok']);

    withState({ state: 'FINISHED' });
    await poll();
    expect(findings()).toHaveLength(3);
  });

  it('warn about a full pool and not about the disk of the system', async () => {
    const pools = trueNas.answers['pool.query'] as { name: string; size: number }[];
    trueNas.answers['pool.query'] = pools.map((pool) => ({
      ...pool,
      ...(pool.name === 'tank' && { allocated: pool.size * 0.9 }),
    }));
    const boot = trueNas.answers['boot.get_state'] as { size: number };
    trueNas.answers['boot.get_state'] = { ...boot, allocated: boot.size * 0.95 };
    await connect();
    expect(status()).toMatchObject({ status: 'warning', reasons: ['Pool tank 90% full'] });
  });

  it('are asked for over the API and from outside, and never with a login', async () => {
    await connect();
    expect(listCheckedMachines(database)).toEqual([]);
    expect(checkNow(database, { machineId: machineId, actor, auditDirectory: undefined })).toMatchObject({ ok: true });
    expect(database.select().from(taskRequest).all()).toMatchObject([
      { taskKey: 'full_check', machineId },
      { taskKey: 'truenas_read', machineId: null },
    ]);
    expect(readMachineChecks(database, machineId).isChecking).toBe(true);
    expect(readChecksPage(database)).toMatchObject({ checkedMachines: 1, waiting: [], checks: [] });
    const due = findDueTasks(database).filter(({ machineId: target }) => target === machineId);
    expect(due.map(({ taskKey }) => taskKey)).toEqual(['full_check']);
    expect(database.select().from(scheduleRun).all()).toEqual([]);
  });
});

describe('the updates', () => {
  const row = (now?: Date) => listMachineUpdates(database, settings, now).machines.find(({ id }) => id === machineId);

  it('come from TrueNAS itself', async () => {
    expect(row()).toMatchObject({ urgency: 'not_checked', trueNas: null });
    await connect();
    expect(row()).toMatchObject({ urgency: 'none', trueNas: { version: '25.10.10', newVersion: null } });
    trueNas.answers['update.status'] = { code: 'NORMAL', status: { new_version: { version: '27.0.1' } }, error: null };
    await poll();
    expect(row()).toMatchObject({ urgency: 'waiting', waiting: { security: 0, other: 1 } });
    expect(readMachineUpdates(database, machineId, settings)?.trueNas).toMatchObject({ newVersion: '27.0.1' });
    expect(row(new Date(Date.now() + 3_600_000))).toMatchObject({ urgency: 'unknown' });
    trueNas.answers['update.status'] = { code: 'ERROR', status: null, error: { reason: 'No internet' } };
    await poll();
    expect(row()).toMatchObject({ urgency: 'unknown', trueNas: { problem: 'No internet' } });
  });
});

describe('the key', () => {
  it('is in no log, event, page or row, and is locked in its file', async () => {
    await connect();
    trueNas.loginResult = 'AUTH_ERR';
    await poll();
    const secret = 'k'.repeat(64);
    const everywhere = [
      output.join(''),
      JSON.stringify(page()),
      JSON.stringify(listEvents(database, machineId)),
      ...[snapshot, checkResult, notification, integrationState].map((table) =>
        JSON.stringify(database.select().from(table).all()),
      ),
      readFileSync(join(dataDirectory, 'integrations', `truenas-${machineId}`), 'latin1'),
    ];
    for (const text of everywhere) expect(text).not.toContain(secret);
    expect(trueNas.received.join('')).toContain(secret);
  });

  it('is only for a TrueNAS system in use', () => {
    const other = machines.addMachine({ name: 'atlas', lifecycle: 'active' }).id;
    addAddress(other, '192.0.2.10', 'public');
    expect(enter({ machineId: other, address: '192.0.2.10' })).toMatchObject({ ok: false });
    expect(describeTrueNas(database, settings, other)).toBeNull();
  });

  it('asks to be entered again when it cannot be decrypted', async () => {
    await connect();
    settings = { ...settings, FLEET_SECRET_KEY: 'b2'.repeat(32) };
    await poll();
    expect(page()?.access.state).toBe('unreadable');
    expect(page()?.problem?.text).toContain('Enter the API key again');
  });
});

describe('behind a home gateway', () => {
  const homeAddress = '192.168.1.20';

  /** Stands in for ssh: passes the connection on to the port of the fake TrueNAS, whatever address was asked for. */
  const playGateway = (script: string) => {
    const folder = createTemporaryDirectory();
    writeFileSync(join(folder, 'ssh'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(folder, 'ssh'), 0o700);
    vi.stubEnv('PATH', `${folder}:${process.env.PATH ?? ''}`);
  };
  const passOn = () =>
    playGateway(
      `case "$*" in *'[${homeAddress}]:'*) ;; *) exit 9 ;; esac
exec ${process.execPath} -e 'const s=require("net").connect(${trueNas.port},"127.0.0.1");process.stdin.pipe(s);s.pipe(process.stdout)'`,
    );

  beforeEach(async () => {
    execFileSync('mkdir', ['-p', join(dataDirectory, 'keys')]);
    await makeMissingFleetKeys(database, settings);
    database.update(machine).set({ hosting: 'home' }).where(eq(machine.id, machineId)).run();
    addAddress(machineId, homeAddress, 'lan');
  });
  const addGateway = () => {
    const { id } = machines.addMachine({
      name: 'harbor',
      kind: 'dedicated',
      hosting: 'home',
      lifecycle: 'active',
      isHomeGateway: true,
    });
    addAddress(id, '100.64.0.5', 'tailnet');
    saveAccess(
      database,
      { machineId: id, host: '100.64.0.5', port: 5822, username: 'alex' },
      { method: 'fleet_key', status: 'working', hostKey: `ssh-ed25519 ${'A'.repeat(68)}` },
    );
  };

  it('says that there is none', async () => {
    enter({ address: homeAddress });
    await poll();
    expect(page()?.problem?.text).toContain('No machine at this home is the home gateway');
  });

  it('is read through it', async () => {
    addGateway();
    passOn();
    enter({ address: homeAddress });
    await poll();
    expect(page()?.problem?.kind).toBe('certificate');
    trust();
    await poll();
    expect(page()).toMatchObject({ problem: null, reading: { data: { version: '25.10.10' } } });
  });

  it('tells a gateway that is away from a TrueNAS that is', async () => {
    addGateway();
    enter({ address: homeAddress });
    playGateway("echo 'connect to host: Connection timed out' >&2; exit 255");
    await poll();
    expect(page()?.problem?.text).toContain('The home gateway harbor does not respond over Tailscale');
    playGateway("echo 'channel 0: open failed: administratively prohibited: open failed' >&2; exit 255");
    await poll();
    expect(page()?.problem?.text).toContain('AllowTcpForwarding yes');
    playGateway("echo 'channel 0: open failed: connect failed: Connection refused' >&2; exit 255");
    await poll();
    expect(page()?.problem?.text).toContain(`TrueNAS does not respond at ${homeAddress}`);
  });
});

describe('jobs', () => {
  const adminLogin = { host: '100.64.0.9', port: 5822, username: 'alex' };
  const refusal = {
    ok: false,
    problem: expect.stringMatching(/only with a temporary key|only monitors a TrueNAS system/),
  };

  /** As if Fleet had set it up before it became a TrueNAS system, so that nothing but the role can be the reason. */
  const prepare = () => {
    database.update(machine).set({ manageLevel: 'manage' }).where(eq(machine.id, machineId)).run();
    const addressId = addAddress(machineId, adminLogin.host, 'tailnet');
    const { id: accessId } = saveAccess(
      database,
      { machineId, ...adminLogin },
      { method: 'fleet_key', status: 'working', hostKey: `ssh-ed25519 ${'A'.repeat(68)}` },
    );
    return { addressId, accessId };
  };

  /** These touch only DNS, and not the machine. */
  const withoutMachine = [
    'update_names',
    'read_domains',
    'check_service',
    'change_records',
    'point_name',
    'try_monitor',
    'read_log_errors',
    'issue_certificate',
  ];

  it('that change a machine are all refused, except the setup with a temporary key', () => {
    const { addressId } = prepare();
    const options = { actor, settings };
    const connection = { addressId, port: adminLogin.port, username: adminLogin.username };
    const start = {
      machineId,
      connection,
      fingerprint: 'SHA256:x',
      login: { method: 'fleet_key' as const, keyType: 'ed25519' as const, sudoPassword: null },
      tryAnyway: true,
    };
    const starts = {
      read_host_key: () => startHostKeyReading(database, { machineId, connection }, options),
      test_login: () => startLoginTest(database, start, options),
      set_up_machine: () => startSetup(database, start, options),
      lock_down_machine: () => startLockdown(database, { machineId, mayRestart: true, homeNetwork: null }, options),
      turn_off_first_login: () => turnOffFirstLogin(database, { machineId, username: 'ubuntu' }, options),
      install_pulse_agent: () => startPulseInstallation(database, machineId, options),
      register_in_dokploy: () => startRegistration(database, machineId, options),
      install_updates: () => startUpdates(database, { machineId, scope: 'all' }, options),
      apply_update_schedule: () => startUpdateSchedule(database, machineId, options),
      restart_machine: () => startRestart(database, machineId, options),
      preview_change: () => startMachineChange(database, 'preview_change', { machineId, options, parameters: {} }),
      fix_check: () => startMachineChange(database, 'fix_check', { machineId, options, parameters: {} }),
      run_benchmark: () => startBenchmark(database, machineId, options),
      change_firewall: () => startMachineChange(database, 'change_firewall', { machineId, options, parameters: {} }),
      send_logs: () => startLogJob(database, 'send_logs', machineId, options),
      deploy_log_server: () => startLogJob(database, 'deploy_log_server', machineId, options),
      test_log_servers: () => startLogJob(database, 'test_log_servers', machineId, options),
    };
    for (const [type, attempt] of Object.entries(starts)) expect([type, attempt()]).toEqual([type, refusal]);
    // `startSetup` queues the setup of a Proxmox node too, nothing starts `update_machines`, and the look changes nothing.
    const known = [
      ...Object.keys(starts),
      ...withoutMachine,
      'set_up_proxmox_node',
      'update_machines',
      'look_at_truenas',
      // Only for the login of SFTP storage. A test in `sftp.test.ts` shows that every other machine is refused.
      'read_sftp_host_key',
      'test_sftp_login',
      // Asks only Dokploy.
      'test_dokploy_keys',
      // Nothing starts these two yet.
      'deliver_certificate',
      'protect_private_name',
    ];
    expect(jobTypes.filter((type) => !known.includes(type))).toEqual([trueNasSetupJob]);
    expect(saveAutomaticUpdates(database, { machineId, isOn: true, time: null }, { actor, settings })).toEqual(refusal);
    expect(database.select().from(job).all()).toEqual([]);
  });

  it('that wait or run keep a machine from becoming a TrueNAS system', () => {
    const { id, updatedAt, locationId } = machines.addMachine({ name: 'basalt', lifecycle: 'active' });
    const { id: jobId } = database
      .insert(job)
      .values({ type: 'install_pulse_agent', machineId: id, parameters: {} })
      .returning({ id: job.id })
      .get();
    const become = () =>
      assignMachine(
        database,
        {
          machineId: id,
          seenUpdatedAt: updatedAt.getTime(),
          primaryRoleId: machines.trueNas.id,
          locationId: locationId ?? '',
          newIdentifier: 'nas02.nyc',
        },
        actor,
      );
    expect(become()).toMatchObject({
      ok: false,
      problem: expect.stringContaining('A job for this machine is waiting'),
    });
    database.update(job).set({ status: 'cancelled' }).where(eq(job.id, jobId)).run();
    expect(become()).toMatchObject({ ok: true });
  });

  it('from before it became a TrueNAS system cannot run again', () => {
    const { accessId } = prepare();
    for (const type of jobTypes.filter((one) => !withoutMachine.includes(one))) {
      const { id: jobId } = database
        .insert(job)
        .values({ type, machineId, status: 'failed', parameters: { accessId, hasLoggedIn: true } })
        .returning({ id: job.id })
        .get();
      expect([type, runJobAgain(database, { jobId, login: null, tryAnyway: true }, { actor, settings }).ok]).toEqual([
        type,
        false,
      ]);
    }
    expect(
      database
        .select()
        .from(job)
        .where(and(eq(job.status, 'queued')))
        .all(),
    ).toEqual([]);
  });
});
