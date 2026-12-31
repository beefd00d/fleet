import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  discoveredItem,
  integrationLink,
  integrationState,
  machine,
  machineAddress,
  schedule,
  scheduleRun,
  snapshot,
  taskRequest,
} from '../../src/server/database/schema';
import { readIntegrationHealth } from '../../src/server/integrations/integrationHealth';
import { createTailscaleIntegration } from '../../src/server/integrations/tailscaleDevices';
import { listMachines } from '../../src/server/machines/listMachines';
import { readMachine } from '../../src/server/machines/readMachine';
import { linkItem, readDiscovered, setIgnored, unlinkItem } from '../../src/server/matching/discovered';
import { addMissingSchedules, findDueTasks, runScheduledTask } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { readTailscale } from '../../src/worker/tasks/readTailscale';
import { exampleClient, startFakeTailscale, type FakeTailscale } from '../fakeTailscale';
import recorded from '../recorded/tailscale.json' with { type: 'json' };
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const minute = 60_000;
const { signal } = new AbortController();
const [harborDevice, atlasDevice, phoneDevice] = recorded.madeUpDevices.devices;
const lastSeen = '2026-12-31T10:00:00Z';
const away = { connectedToControl: false, lastSeen };

let database: Database;
let tailscale: FakeTailscale;
let settings: WorkerSettings;
let machines: ReturnType<typeof prepareMachines>;
let atlasId: string;

beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', actor);
  database = await createDatabase();
  addMissingSchedules(database);
  tailscale = await startFakeTailscale();
  onTestFinished(() => tailscale.stop());
  tailscale.devices = recorded.madeUpDevices.devices;
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_TAILSCALE_ADDRESS: tailscale.address,
    FLEET_TAILSCALE_CLIENT_ID: exampleClient.clientId,
    FLEET_TAILSCALE_CLIENT_SECRET: exampleClient.clientSecret,
  });
  machines = prepareMachines(database);
  machines.addMachine({ name: 'harbor', isCentral: true, lifecycle: 'active' });
  atlasId = machines.addMachine({ name: 'atlas', lifecycle: 'active', manageLevel: 'manage' }).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const poll = () =>
  runScheduledTask(
    database,
    { taskKey: 'tailscale_read', dueAt: new Date() },
    () => readTailscale(database, settings, signal, []),
    signal,
  );
const setAtlas = (values: object) => (tailscale.devices = [harborDevice, { ...atlasDevice, ...values }, phoneDevice]);
const statusOf = (name: string) => {
  const { status, reasons } = listMachines(database).find((one) => one.name === name) ?? {};
  return { status, reasons };
};
const foundNames = () => readDiscovered(database).found.map(({ name }) => name);
const requests = () => database.select().from(taskRequest).all();

describe('reading the devices of the tailnet', () => {
  it('links those that Fleet knows, and leaves the others for the owner without adding a machine', async () => {
    await poll();
    expect(statusOf('atlas')).toEqual({ status: 'healthy', reasons: ['Online, says Tailscale'] });
    const { found } = readDiscovered(database);
    expect(found).toMatchObject([
      { name: 'phone-of-sam', service: 'Tailscale', addresses: ['100.64.0.12', 'fd7a:115c:a1e0::12'], hint: null },
    ]);
    expect(found[0]?.details).toContainEqual({ label: 'System', text: 'iOS' });
    expect(found[0]?.details.map(({ label }) => label)).toContain('Last seen');
    expect(database.select().from(machine).all()).toHaveLength(2);
    expect(database.select().from(machineAddress).all()).toEqual([]);
    expect(database.select().from(scheduleRun).all()).toEqual([]);
    expect(tailscale.listRequests).toBe(1);
  });

  it('removes a device from the list when it is gone from the tailnet, but keeps that it was ignored', async () => {
    const other = { ...phoneDevice, nodeId: 'nExample4CNTRL', name: 'tablet.example-tailnet.ts.net' };
    tailscale.devices = [harborDevice, phoneDevice, other];
    await poll();
    const phone = readDiscovered(database).found.find(({ name }) => name === 'phone-of-sam');
    setIgnored(database, phone?.id ?? '', true, actor);
    tailscale.devices = [harborDevice];
    await poll();
    expect(foundNames()).toEqual([]);
    tailscale.devices = [harborDevice, phoneDevice, other];
    await poll();
    expect(foundNames()).toEqual(['tablet']);
    expect(readDiscovered(database).ignored.map(({ name }) => name)).toEqual(['phone-of-sam']);
  });

  it('asks for a full check when a machine is back online, and not while it stays online', async () => {
    await poll();
    await poll();
    expect(requests()).toEqual([]);
    setAtlas(away);
    await poll();
    expect(requests()).toEqual([]);
    expect(statusOf('atlas').status).toBe('down');
    setAtlas({});
    await poll();
    expect(requests()).toMatchObject([{ taskKey: 'full_check', machineId: atlasId, actor: 'fleet' }]);
  });

  it('does not ask for a check of a machine that Fleet only writes down', async () => {
    database.update(machine).set({ manageLevel: 'record' }).where(eq(machine.id, atlasId)).run();
    setAtlas(away);
    await poll();
    setAtlas({});
    await poll();
    expect(requests()).toEqual([]);
  });

  it('says so when a machine was removed from the tailnet, and forgets the end of its key', async () => {
    setAtlas({ keyExpiryDisabled: false, expires: new Date(Date.now() + 1440 * minute * 3.5).toISOString() });
    await poll();
    expect(statusOf('atlas')).toEqual({ status: 'warning', reasons: ['Its Tailscale key expires in 3 days'] });
    tailscale.devices = [harborDevice];
    await poll();
    expect(statusOf('atlas')).toEqual({
      status: 'down',
      reasons: ['Offline, says Tailscale', 'No longer on your tailnet'],
    });
  });

  it.each([
    ['is away', () => (tailscale.isWorking = false), 'HTTP 500'],
    ['gives an empty list', () => (tailscale.devices = []), 'empty list'],
    ['gives something else', () => (tailscale.devices = [{ name: 'atlas' }]), 'does not know'],
    ['refuses the right to read devices', () => (tailscale.hasDevicesScope = false), '"Devices, Core: Read"'],
  ])('changes nothing when Tailscale %s', { timeout: 15_000 }, async (_, breakIt, problem) => {
    await poll();
    const everything = () =>
      [snapshot, integrationLink, discoveredItem].map((table) => database.select().from(table).all());
    const before = everything();
    breakIt();
    await expect(poll()).rejects.toThrow(problem);
    expect(everything()).toEqual(before);
  });

  it('asks again after a short failure', async () => {
    tailscale.isWorking = false;
    const integration = createTailscaleIntegration({
      address: tailscale.address,
      client: exampleClient,
      pauses: [20, 200],
    });
    setTimeout(() => (tailscale.isWorking = true), 60);
    expect(await integration.listExternal(signal)).toHaveLength(3);
  });

  it('does nothing without a client', async () => {
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: undefined };
    expect(await poll()).toMatchObject({ skipped: expect.stringContaining('not set up') as string });
    expect(readIntegrationHealth(database, 'tailscale')).toMatchObject({ isOutdated: false, lastSuccessAt: null });
  });
});

describe('a machine with another device', () => {
  const again = { nodeId: 'nExample8CNTRL', addresses: ['100.64.0.31'] };

  it('is checked when it comes back online under the new one', async () => {
    setAtlas(away);
    await poll();
    setAtlas(again);
    await poll();
    expect(statusOf('atlas').status).toBe('healthy');
    expect(requests()).toMatchObject([{ taskKey: 'full_check', machineId: atlasId }]);
  });

  it('is checked after the owner has linked it, once', async () => {
    tailscale.devices = [harborDevice, { ...atlasDevice, ...again, name: 'atlas-1.example-tailnet.ts.net' }];
    await poll();
    linkItem(database, { itemId: readDiscovered(database).found[0]?.id ?? '', machineId: atlasId }, actor);
    const checks = () => requests().filter(({ taskKey }) => taskKey === 'full_check');
    expect(checks()).toHaveLength(0);
    await poll();
    expect(checks()).toHaveLength(1);
    database.delete(taskRequest).run();
    await poll();
    expect(checks()).toHaveLength(0);
  });

  it('is checked when Tailscale did not say in between whether it was online', async () => {
    setAtlas(away);
    await poll();
    setAtlas({ connectedToControl: undefined });
    await poll();
    expect(requests()).toEqual([]);
    setAtlas({});
    await poll();
    expect(requests()).toHaveLength(1);
  });

  it('was last seen when it was last online, also after it left the tailnet', async () => {
    await poll();
    const seen = () => listMachines(database).find(({ name }) => name === 'atlas')?.lastSeen?.sortKey;
    const before = seen();
    expect(before).toBeGreaterThan(0);
    tailscale.devices = [harborDevice];
    await poll();
    await poll();
    expect(seen()).toBe(before);
  });
});

describe('links that Fleet made', () => {
  const linkOf = (machineName: string) => readDiscovered(database).links.find((one) => one.machineName === machineName);

  it('can be removed for good when only the name was the same', async () => {
    await poll();
    expect(linkOf('atlas')).toMatchObject({ name: 'atlas', isByOwner: false });
    expect(unlinkItem(database, linkOf('atlas')?.id ?? '', actor)).toEqual({ ok: true });
    await poll();
    expect(statusOf('atlas').reasons).toEqual(['Not monitored yet']);
    const [ignored] = readDiscovered(database).ignored;
    expect(ignored?.name).toBe('atlas');
    setIgnored(database, ignored?.id ?? '', false, actor);
    expect(readDiscovered(database).found.find(({ name }) => name === 'atlas')?.hint).toContain(
      'with the next reading',
    );
    expect(findDueTasks(database).map(({ taskKey }) => taskKey)).toContain('tailscale_read');
    await poll();
    expect(statusOf('atlas').status).toBe('healthy');
  });

  it('can be removed when the device is gone', async () => {
    await poll();
    tailscale.devices = [harborDevice];
    await poll();
    expect(linkOf('atlas')?.name).toBe('atlas');
    unlinkItem(database, linkOf('atlas')?.id ?? '', actor);
    await poll();
    expect(statusOf('atlas').reasons).toEqual(['Not monitored yet']);
  });

  it('become those of the owner when the poll was faster', async () => {
    await poll();
    const row = database.select().from(discoveredItem).where(eq(discoveredItem.externalId, 'nExample2CNTRL')).get();
    expect(linkItem(database, { itemId: row?.id ?? '', machineId: atlasId }, actor)).toEqual({ ok: true });
    expect(linkOf('atlas')?.isByOwner).toBe(true);
    expect(statusOf('atlas').status).toBe('healthy');
  });

  it('give the device back to the list at once when the owner links another one', async () => {
    await poll();
    const phone = readDiscovered(database).found[0];
    linkItem(database, { itemId: phone?.id ?? '', machineId: atlasId }, actor);
    expect(foundNames()).toEqual(['atlas']);
  });
});

it(
  'takes a device without moments or addresses, and names the field that it cannot read',
  { timeout: 15_000 },
  async () => {
    tailscale.devices = [harborDevice, atlasDevice, { ...phoneDevice, lastSeen: '', expires: '', addresses: null }];
    await poll();
    expect(readDiscovered(database).found).toMatchObject([{ name: 'phone-of-sam', addresses: [] }]);
    tailscale.devices = [harborDevice, { ...atlasDevice, connectedToControl: 'yes' }];
    await expect(poll()).rejects.toThrow('at devices.1.connectedToControl');
  },
);

describe('while Tailscale is stopped', () => {
  it('keeps what it said, with its age, and calls no machine down', async () => {
    setAtlas(away);
    await poll();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 14 * minute });
    expect(statusOf('atlas').status).toBe('down');
    vi.setSystemTime(Date.now() + 2 * minute);
    expect(readIntegrationHealth(database, 'tailscale')).toMatchObject({ isOutdated: true, isEnabled: true });
    expect(statusOf('atlas')).toEqual({ status: 'unknown', reasons: ['Only old data from Tailscale'] });
    expect(readMachine(database, atlasId)?.sources).toMatchObject([{ label: 'Tailscale', isUp: false, age: 'old' }]);
  });

  it('counts by the schedule that the owner chose, also when it is slow or off', async () => {
    database.update(schedule).set({ intervalSeconds: 86_400 }).where(eq(schedule.taskKey, 'tailscale_read')).run();
    await poll();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 30 * 60 * minute });
    expect(statusOf('atlas').status).toBe('healthy');
    expect(readIntegrationHealth(database, 'tailscale').isOutdated).toBe(false);
    database.update(integrationState).set({ enabled: false }).run();
    expect(statusOf('atlas')).toEqual({ status: 'unknown', reasons: ['Reading Tailscale is switched off'] });
    expect(readIntegrationHealth(database, 'tailscale')).toMatchObject({ isOutdated: false, isEnabled: false });
  });
});

describe('what the owner decides about a device', () => {
  const newDevice = {
    ...atlasDevice,
    nodeId: 'nExample5CNTRL',
    name: 'atlas-1.example-tailnet.ts.net',
    addresses: ['100.64.0.21'],
  };
  const find = (name: string) => {
    const item = readDiscovered(database).found.find((one) => one.name === name);
    if (!item) throw new Error(`${name} was not found`);
    return item;
  };

  it('links the new device of a machine that was installed again, and shows the old one', async () => {
    tailscale.devices = [harborDevice, { ...atlasDevice, ...away }, newDevice];
    await poll();
    expect(statusOf('atlas').status).toBe('down');
    const item = find('atlas-1');
    expect(item).toMatchObject({
      suggestedMachineId: atlasId,
      hint: expect.stringContaining('new installation') as string,
    });
    expect(linkItem(database, { itemId: item.id, machineId: atlasId }, actor)).toEqual({ ok: true });
    // The answer about the old device says nothing about the new one.
    expect(statusOf('atlas').reasons).toEqual(['Not monitored yet']);
    expect(findDueTasks(database).map(({ taskKey }) => taskKey)).toContain('tailscale_read');
    await poll();
    expect(statusOf('atlas').status).toBe('healthy');
    expect(foundNames()).toEqual(['atlas']);
    const [link] = readDiscovered(database).links;
    expect(link).toMatchObject({ name: 'atlas-1', machineName: 'atlas' });

    expect(unlinkItem(database, link?.id ?? '', actor)).toEqual({ ok: true });
    await poll();
    expect(foundNames()).toEqual(['atlas-1']);
    expect(statusOf('atlas').status).toBe('down');
  });

  it('is refused for what is no longer there', async () => {
    await poll();
    const { id } = find('phone-of-sam');
    expect(linkItem(database, { itemId: id, machineId: id }, actor)).toMatchObject({ ok: false });
    expect(linkItem(database, { itemId: atlasId, machineId: atlasId }, actor)).toMatchObject({ ok: false });
    expect(unlinkItem(database, id, actor)).toMatchObject({ ok: false });
    expect(setIgnored(database, atlasId, true, actor)).toMatchObject({ ok: false });
    linkItem(database, { itemId: id, machineId: atlasId }, actor);
    expect(setIgnored(database, id, true, actor)).toMatchObject({ ok: false });
    expect(
      database
        .select()
        .from(integrationLink)
        .where(and(eq(integrationLink.machineId, atlasId), eq(integrationLink.integration, 'tailscale')))
        .all(),
    ).toHaveLength(1);
  });
});

it('cuts what a device says about itself, and reads the moments of Tailscale that mean none', async () => {
  const integrationFor = () =>
    createTailscaleIntegration({ address: tailscale.address, client: exampleClient, pauses: [] });
  setAtlas({ name: `Atlas\u202e\u0000${'x'.repeat(500)}.example-tailnet.ts.net`, os: '<script>'.repeat(100) });
  const [, item] = await integrationFor().listExternal(signal);
  expect(item?.name).toMatch(/^atlasx+$/);
  expect(item?.name.length).toBeLessThanOrEqual(200);
  expect(item?.details.System).toHaveLength(200);
  setAtlas({ keyExpiryDisabled: false, connectedToControl: undefined, created: '' });
  expect(await integrationFor().fetchSnapshot('nExample2CNTRL', signal)).toMatchObject({
    isOnline: null,
    keyExpiresAt: null,
  });
  expect(await integrationFor().fetchSnapshot('nUnknown', signal)).toBeNull();
});
