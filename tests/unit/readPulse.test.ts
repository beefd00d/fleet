import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { integrationLink, machine, scheduleRun, trafficPeriod } from '../../src/server/database/schema';
import { readIntegrationHealth } from '../../src/server/integrations/integrationHealth';
import { createPulseIntegration } from '../../src/server/integrations/pulse';
import {
  describePulseAccess,
  readPulseAccess,
  removePulseAccess,
  savePulseAccess,
} from '../../src/server/integrations/pulseAccess';
import { listMachines } from '../../src/server/machines/listMachines';
import { readPulseUsage } from '../../src/server/machines/pulseUsage';
import { readDiscovered } from '../../src/server/matching/discovered';
import { addMissingSchedules, findDueTasks, runScheduledTask } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { readPulse } from '../../src/worker/tasks/readPulse';
import { atlasAlert, atlasItem, harborItem, startFakePulse, type FakePulse, type PulseItem } from '../fakePulse';
import recordedTrueNas from '../recorded/trueNas.json' with { type: 'json' };
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const { signal } = new AbortController();
const minute = 60_000;

let database: Database;
let pulse: FakePulse;
let settings: WorkerSettings;
let atlasId: string;
let machines: ReturnType<typeof prepareMachines>;

beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', actor);
  database = await createDatabase();
  addMissingSchedules(database);
  pulse = await startFakePulse();
  onTestFinished(() => pulse.stop());
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a'.repeat(64),
  });
  machines = prepareMachines(database);
  machines.addMachine({ name: 'harbor', isCentral: true, lifecycle: 'active' });
  atlasId = machines.addMachine({ name: 'atlas', lifecycle: 'active', manageLevel: 'manage' }).id;
  savePulseAccess(database, settings, pulse.access, actor);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const poll = () =>
  runScheduledTask(
    database,
    { taskKey: 'pulse_read', dueAt: new Date() },
    () => readPulse(database, settings, signal, []),
    signal,
  );
const later = (item: PulseItem, seconds: number, change: Partial<PulseItem['agent']> = {}): PulseItem => {
  const lastReportAt = new Date(Date.parse(item.agent.lastReportAt) + seconds * 1000).toISOString();
  const uptimeSeconds = item.agent.uptimeSeconds + seconds;
  return { ...item, agent: { ...item.agent, lastReportAt, uptimeSeconds, ...change } };
};
const withPublicCounter = (item: PulseItem, rxBytes: number, txBytes: number) =>
  item.agent.networkInterfaces.map((one) => (one.name === 'eth0' ? { ...one, rxBytes, txBytes } : one));
const findMachine = (name: string) => listMachines(database).find((one) => one.name === name);
const usageOfAtlas = () => readPulseUsage(database, atlasId, settings);
const problem = () => readIntegrationHealth(database, 'pulse').problem;

describe('reading Pulse', () => {
  it('reads all others when one machine gives an impossible uptime', async () => {
    pulse.items = [later(atlasItem, 0, { uptimeSeconds: 9.2e18 }), harborItem];
    await poll();
    expect(problem()).toBeNull();
    expect(findMachine('harbor')?.name).toBe('harbor');
    expect(usageOfAtlas()?.usage).toMatchObject({ isUp: true });
  });

  it('knows a TrueNAS system only by its name, because Pulse gives no address of it', async () => {
    machines.addMachine({
      name: 'granite',
      kind: 'dedicated',
      primaryRoleId: machines.trueNas.id,
      lifecycle: 'active',
    });
    pulse.items = [recordedTrueNas.pulseItem];
    await poll();
    expect(readDiscovered(database).found.map(({ name, addresses }) => [name, addresses])).toEqual([['truenas', []]]);
    pulse.items = [{ ...recordedTrueNas.pulseItem, name: 'granite', identity: { hostnames: ['granite'] } }];
    await poll();
    expect(findMachine('granite')).toMatchObject({
      isDown: false,
      usage: { memoryUsedBytes: 1_325_069_280, isCurrent: true },
    });
  });

  it('shows only addresses that belong to one machine', async () => {
    const bridge = { name: 'br-1a2b', addresses: ['172.20.0.1/16'], rxBytes: 0, txBytes: 0 };
    const networkInterfaces = [...atlasItem.agent.networkInterfaces, bridge] as PulseItem['agent']['networkInterfaces'];
    const ipAddresses = ['192.0.2.77', 'fe80::1', '172.20.0.1', '127.0.0.1'];
    pulse.items = [
      {
        ...atlasItem,
        id: 'agent-new',
        name: 'basalt',
        identity: { ...atlasItem.identity, ipAddresses },
        agent: { ...atlasItem.agent, networkInterfaces },
      },
    ];
    await poll();
    expect(readDiscovered(database).found.map(({ name, addresses }) => ({ name, addresses }))).toEqual([
      { name: 'basalt', addresses: ['192.0.2.77'] },
    ]);
  });

  it('shows how busy the machines are that Fleet knows, and never adds one', async () => {
    const stranger = {
      ...atlasItem,
      id: 'agent-stranger',
      name: 'build07',
      identity: { hostnames: [], ipAddresses: [] },
    };
    pulse.items = [harborItem, atlasItem, stranger];
    await poll();
    expect(problem()).toBeNull();
    expect(findMachine('harbor')).toMatchObject({ threads: 4, usage: { memoryUsedBytes: 644587520, isCurrent: true } });
    expect(findMachine('atlas')).toMatchObject({ isDown: false, usage: { isCurrent: true } });
    expect(readDiscovered(database).found.map(({ name, service }) => [name, service])).toEqual([['build07', 'Pulse']]);
    expect(database.select().from(machine).all()).toHaveLength(2);
    expect(database.select().from(scheduleRun).all()).toEqual([]);
  });

  it('counts the traffic of a machine from its second report on', async () => {
    pulse.items = [
      { ...atlasItem, agent: { ...atlasItem.agent, networkInterfaces: withPublicCounter(atlasItem, 1000, 500) } },
    ];
    await poll();
    pulse.items = [later(atlasItem, 30, { networkInterfaces: withPublicCounter(atlasItem, 4000, 900) })];
    await poll();
    await poll();
    expect(database.select().from(trafficPeriod).all()).toMatchObject([
      { machineId: atlasId, bytesIn: 3000, bytesOut: 400, complete: false },
    ]);
    expect(usageOfAtlas()).toMatchObject({ countedInterfaces: ['eth0'], traffic: { counting: 'unknown' } });
  });

  it('shows no use of a machine that is offline, although Pulse repeats the last numbers', async () => {
    pulse.items = [{ ...atlasItem, status: 'offline' }];
    pulse.alerts = [atlasAlert];
    await poll();
    expect(usageOfAtlas()?.usage).toMatchObject({
      isUp: false,
      cpuPercent: null,
      memoryUsedBytes: null,
      alerts: [{ severity: 'critical', message: "Pulse agent on 'atlas' stopped reporting" }],
    });
  });

  it('keeps the numbers and calls them old when Pulse is gone', async () => {
    await poll();
    vi.useFakeTimers({ now: Date.now() + 10 * minute, toFake: ['Date'] });
    expect(usageOfAtlas()?.usage).toMatchObject({ isCurrent: false, isUp: true });
    expect(findMachine('atlas')?.usage).toMatchObject({ isCurrent: false });
    expect(readIntegrationHealth(database, 'pulse').isOutdated).toBe(true);
  });

  it('takes the entry that is online when Pulse shows a machine twice', async () => {
    const old = { ...atlasItem, id: 'agent-old', status: 'offline' };
    pulse.items = [old];
    await poll();
    pulse.items = [old, atlasItem];
    await poll();
    const links = database.select().from(integrationLink).all();
    expect(links).toMatchObject([{ externalId: atlasItem.id, machineId: atlasId }]);
    expect(readDiscovered(database).found).toEqual([]);
  });

  it('does not let a machine that claims the address of another one take its place', async () => {
    pulse.items = [atlasItem];
    await poll();
    pulse.items = [{ ...atlasItem, id: 'agent-0', name: 'impostor' }, atlasItem];
    await poll();
    expect(database.select().from(integrationLink).all()).toMatchObject([{ externalId: atlasItem.id }]);
    expect(readDiscovered(database).found.map(({ name }) => name)).toEqual(['impostor']);
  });

  it('says that nothing is known when Pulse forgot the machine', async () => {
    await poll();
    pulse.items = [harborItem];
    await poll();
    expect(usageOfAtlas()?.usage).toMatchObject({ isUp: null, cpuPercent: null });
  });

  it('leaves out guests of a Proxmox node and strange values of one machine', async () => {
    const guest = { ...atlasItem, id: 'vm-1', type: 'vm', name: 'inner' };
    pulse.items = [guest, { ...atlasItem, metrics: { cpu: { percent: 'many' } }, agent: { agentId: 7 } }];
    await poll();
    expect(problem()).toBeNull();
    expect(usageOfAtlas()?.usage).toMatchObject({
      isUp: true,
      cpuPercent: null,
      reportedAt: expect.any(String) as string,
    });
    expect(readDiscovered(database).found).toEqual([]);
  });

  it('reads every page', async () => {
    const others = Array.from({ length: 150 }, (_, index) => ({
      ...atlasItem,
      id: `agent-${index}`,
      name: `other${index}`,
      identity: { hostnames: [], ipAddresses: [] },
    }));
    pulse.items = [...others, atlasItem];
    await poll();
    expect(usageOfAtlas()?.usage?.isUp).toBe(true);
  });
});

describe('a Pulse that does not answer as it should', () => {
  const read = (values: Partial<FakePulse['access']> = {}) =>
    createPulseIntegration({ ...pulse.access, ...values, pauses: [0, 0] }).health(signal);

  it('is asked again when it is busy, and not when it refuses the token', async () => {
    pulse.isWorking = false;
    expect(await read()).toEqual({ isWorking: false, problem: 'Pulse answered with HTTP 500' });
    expect(pulse.requests).toHaveLength(3);
    pulse.isWorking = true;
    pulse.requests = [];
    const refused = await read({ readToken: 'x'.repeat(40) });
    expect(refused).toEqual({ isWorking: false, problem: 'Pulse does not accept the token of Fleet' });
    expect(pulse.requests).toHaveLength(1);
  });

  it('is told apart by a token without the right to read', async () => {
    const result = await read({ readToken: pulse.access.setupToken });
    expect(result).toEqual({ isWorking: false, problem: 'The token of Fleet has too few rights in Pulse' });
  });

  it('keeps what was known before', async () => {
    await poll();
    pulse.access.readToken = 'z'.repeat(64);
    await expect(poll()).rejects.toThrow('Pulse does not accept the token of Fleet');
    expect(usageOfAtlas()?.usage?.isUp).toBe(true);
    expect(problem()).toBe('Pulse does not accept the token of Fleet');
  });
});

describe('the access to Pulse', () => {
  it('is skipped without a word in the state while it is missing', async () => {
    removePulseAccess(database, settings, actor);
    expect(await readPulse(database, settings, signal, [])).toMatchObject({
      skipped: expect.stringContaining('not set up') as string,
    });
  });

  it('that was entered comes before the one of the installer, and never shows a token', () => {
    const hostDirectory = createTemporaryDirectory();
    mkdirSync(join(hostDirectory, 'status'));
    const installed = { ...pulse.access, address: 'https://harbor.example.ts.net:8445' };
    writeFileSync(join(hostDirectory, 'status', 'pulse.json'), JSON.stringify(installed));
    const both = { ...settings, FLEET_HOST_DIRECTORY: hostDirectory };
    expect(readPulseAccess(both)).toMatchObject({ source: 'entered', access: pulse.access });
    expect(JSON.stringify(describePulseAccess(both))).not.toContain(pulse.access.readToken);
    removePulseAccess(database, both, actor);
    expect(readPulseAccess(both)).toMatchObject({ source: 'installer', access: installed });
    writeFileSync(join(hostDirectory, 'status', 'pulse.json'), '{');
    expect(readPulseAccess(both)).toEqual({ state: 'unreadable' });
  });

  it('is tried at once after it was saved', () => {
    expect(findDueTasks(database).map(({ taskKey }) => taskKey)).toContain('pulse_read');
  });
});
