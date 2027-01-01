import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, machine, machineAddress } from '../../src/server/database/schema';
import { createJoinKey, findOnTailnet, suggestTailnetAddress } from '../../src/server/machines/tailnet';
import { parseWebSettings, parseWorkerSettings, type WebSettings } from '../../src/server/settings';
import { addAddress as enterAddress } from '../../src/server/machines/addresses';
import { readMachineAccess, saveAccess } from '../../src/server/ssh/access';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { exampleAuthKey, exampleClient, startFakeTailscale, type FakeTailscale } from '../fakeTailscale';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';

let database: Database;
let settings: WebSettings;
let tailscale: FakeTailscale;
let addMachine: ReturnType<typeof prepareMachines>['addMachine'];
let machineId: string;
let centralId: string;
/** What the resolver of the tailnet knows. */
let names: Record<string, string[]>;

beforeEach(async () => {
  database = await createDatabase();
  tailscale = await startFakeTailscale();
  onTestFinished(() => tailscale.stop());
  const environment = {
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_OWNER_LOGINS: actor,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: 'alex',
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex"]',
    FLEET_TAILSCALE_ADDRESS: tailscale.address,
    FLEET_TAILSCALE_CLIENT_ID: exampleClient.clientId,
    FLEET_TAILSCALE_CLIENT_SECRET: exampleClient.clientSecret,
  };
  settings = parseWebSettings(environment);
  ({ addMachine } = prepareMachines(database));
  centralId = addMachine({
    name: 'harbor',
    isCentral: true,
    lifecycle: 'active',
    tailnetName: 'harbor.example.ts.net',
  }).id;
  machineId = addMachine({ name: 'atlas', lifecycle: 'draft' }).id;
  await makeMissingFleetKeys(database, parseWorkerSettings(environment));
  names = {};
});

const addAddress = (owner: string, address: string, scope: 'public' | 'tailnet' = 'tailnet') =>
  database
    .insert(machineAddress)
    .values({
      machineId: owner,
      address,
      scope,
      family: 'ipv4',
      source: 'detected',
      isPrimary: true,
      firstSeenAt: new Date(),
    })
    .run();
const find = () => findOnTailnet(database, { machineId, actor, lookUp: (name) => Promise.resolve(names[name] ?? []) });
const activeAddresses = () =>
  database
    .select()
    .from(machineAddress)
    .where(eq(machineAddress.machineId, machineId))
    .all()
    .filter(({ status }) => status === 'active')
    .map(({ address }) => address);

describe('finding a machine on the tailnet by its name', () => {
  it('saves its Tailscale addresses and its full name once', async () => {
    names['atlas.example.ts.net'] = ['100.64.0.9', 'fd7a:115c:a1e0::9', '192.0.2.10'];
    expect(await find()).toMatchObject({ ok: true, tailnetName: 'atlas.example.ts.net', address: '100.64.0.9' });
    expect(await find()).toMatchObject({ ok: true, address: '100.64.0.9' });
    expect(activeAddresses()).toEqual(['100.64.0.9', 'fd7a:115c:a1e0::9']);
    const [row] = database.select().from(machine).where(eq(machine.id, machineId)).all();
    expect(row?.tailnetName).toBe('atlas.example.ts.net');
    expect(database.select().from(event).all()).toMatchObject([{ type: 'address_added', actor }]);
  });

  it('prefers the new machine over the one from before a new installation', async () => {
    addAddress(machineId, '100.64.0.9');
    names = { 'atlas.example.ts.net': ['100.64.0.9'], 'atlas-1.example.ts.net': ['100.64.0.10'] };
    expect(await find()).toMatchObject({ ok: true, tailnetName: 'atlas-1.example.ts.net', address: '100.64.0.10' });
    expect(activeAddresses()).toEqual(['100.64.0.10']);
  });

  it('never guesses, and never takes the address of another machine', async () => {
    names = { 'atlas.example.ts.net': ['100.64.0.9'], 'atlas-1.example.ts.net': ['100.64.0.10'] };
    expect(await find()).toMatchObject({ ok: false, problem: expect.stringContaining('More than one') as string });
    addAddress(addMachine({ name: 'ember' }).id, '100.64.0.9');
    expect(await find()).toMatchObject({ ok: true, address: '100.64.0.10' });
    names = { 'atlas.example.ts.net': ['100.64.0.9'] };
    expect(await find()).toMatchObject({ ok: false });
  });

  it('says so when there is none, when nobody answers, and when the name of the tailnet is not known', async () => {
    expect(await find()).toMatchObject({
      ok: false,
      problem: expect.stringContaining('sees no machine called') as string,
    });
    const lookUp = () => Promise.reject(new Error('ETIMEOUT'));
    expect(await findOnTailnet(database, { machineId, actor, lookUp })).toMatchObject({ ok: false });
    database.update(machine).set({ tailnetName: 'harbor' }).where(eq(machine.id, centralId)).run();
    expect(await find()).toMatchObject({
      ok: false,
      problem: expect.stringContaining('name of your tailnet') as string,
    });
    expect(activeAddresses()).toEqual([]);
  });
});

describe('the address on the tailnet for a machine whose public address does not answer', () => {
  const suggest = () =>
    suggestTailnetAddress(database, { machineId, lookUp: (name) => Promise.resolve(names[name] ?? []) });

  it('is the IPv4 one, and nothing is saved', async () => {
    names['atlas.example.ts.net'] = ['fd7a:115c:a1e0::9', '100.64.0.9'];
    expect(await suggest()).toBe('100.64.0.9');
    expect(activeAddresses()).toEqual([]);
    expect(database.select().from(event).all()).toEqual([]);
  });

  it('is missing when no machine, another machine or more than one has the name, and when nobody answers', async () => {
    expect(await suggest()).toBeNull();
    names = { 'atlas.example.ts.net': ['100.64.0.9'], 'atlas-1.example.ts.net': ['100.64.0.10'] };
    expect(await suggest()).toBeNull();
    names = { 'atlas.example.ts.net': ['100.64.0.11'] };
    addAddress(addMachine({ name: 'ember' }).id, '100.64.0.11');
    expect(await suggest()).toBeNull();
    const lookUp = () => Promise.reject(new Error('ETIMEOUT'));
    expect(await suggestTailnetAddress(database, { machineId, lookUp })).toBeNull();
  });
});

describe('the key for a machine that joins by hand', () => {
  it('works once, has the tag of a server, and is kept nowhere', async () => {
    const written = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => written.mockRestore());
    const answer = await createJoinKey(database, machineId, settings);
    expect(answer).toEqual({ ok: true, authKey: exampleAuthKey, validMinutes: 60 });
    expect(tailscale.created).toMatchObject([
      { expirySeconds: 3600, capabilities: { devices: { create: { reusable: false, tags: ['tag:server'] } } } },
    ]);
    expect(database.$client.serialize().includes(exampleAuthKey)).toBe(false);
    expect(JSON.stringify(written.mock.calls)).not.toContain(exampleAuthKey);
  });

  it('is refused without a client, for the central machine, and when Tailscale refuses', async () => {
    const withoutClient = { ...settings, FLEET_TAILSCALE_CLIENT_ID: undefined };
    expect(await createJoinKey(database, machineId, withoutClient)).toMatchObject({ ok: false });
    expect(await createJoinKey(database, centralId, settings)).toMatchObject({ ok: false });
    tailscale.hasServerTag = false;
    expect(await createJoinKey(database, machineId, settings)).toMatchObject({
      ok: false,
      problem: expect.stringContaining('tag:server') as string,
    });
    expect(tailscale.created).toEqual([]);
  });
});

it("tells the page Fleet's own public address", () => {
  addAddress(centralId, '192.0.2.1', 'public');
  addAddress(machineId, '192.0.2.10', 'public');
  expect(readMachineAccess(database, machineId, settings)?.fleetAddresses).toEqual({ ipv4: '192.0.2.1', ipv6: null });
});

it('starts with an address that was added after the last try, unless that one worked', () => {
  addAddress(machineId, '192.0.2.10', 'public');
  const newAddress = () => readMachineAccess(database, machineId, settings)?.newAddressId;
  const wrong = { machineId, host: '192.0.2.10', port: 22, username: 'root' };
  const enter = (address: string) => {
    vi.advanceTimersByTime(1000);
    return enterAddress(
      database,
      { machineId, address, label: null },
      { actor, detectedLocation: null, detectedLocationSource: null },
    );
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  expect(enter('192.0.2.11')).toMatchObject({ ok: true });
  expect(newAddress()).toBeNull();
  saveAccess(database, wrong, { method: 'fleet_key', status: 'untested', hostKey: null });
  expect(newAddress()).toBeNull();
  expect(enter('10.0.0.7')).toMatchObject({ ok: true });
  expect(newAddress()).toBeNull();
  const added = enter('192.0.2.12');
  expect(newAddress()).toBe(added.ok && added.addressId);
  saveAccess(database, wrong, { method: 'fleet_key', status: 'working', hostKey: null });
  expect(newAddress()).toBeNull();
});
