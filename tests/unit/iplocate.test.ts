import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  addressLookup,
  event,
  machine,
  machineAddress,
  provider,
  setting,
  taskRequest,
} from '../../src/server/database/schema';
import { locationDatabaseFileIn } from '../../src/server/integrations/dbIpCityLite';
import {
  readIplocateAccess,
  readIplocateKey,
  removeIplocateKey,
  saveIplocateKey,
  testIplocateKey,
  type IplocateSettings,
} from '../../src/server/integrations/iplocateAccess';
import {
  findAddressFacts,
  lookUpNewAddressFacts,
  refreshAddressFacts,
} from '../../src/server/locations/addressLookups';
import { lookUpLocation } from '../../src/server/locations/suggestLocation';
import { addMachine } from '../../src/server/machines/addMachine';
import { nothingDetected } from '../../src/server/machines/addresses';
import { describeAddress, isOnInternet } from '../../src/server/machines/addressScope';
import { iplocateKeySchema, locationSuggestionSchema } from '../../src/shared';
import { askedAddresses, exampleIplocateKey, startFakeIplocate, type FakeIplocate } from '../fakeIplocate';
import { buildLocationDatabase, recordedPlaces } from '../locationDatabase';
import recorded from '../recorded/iplocate.json' with { type: 'json' };
import { changeSkipped, readGettingStarted } from '../../src/server/setup/gettingStarted';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const hour = 60 * 60_000;
const { google, cloudflare, cloudflareIpv6 } = askedAddresses;
const documentationAddress = '192.0.2.10';
const signal = new AbortController().signal;
let database: Database;
let settings: IplocateSettings;
let iplocate: FakeIplocate;
let prepared: ReturnType<typeof prepareMachines>;
let log: MockInstance<typeof process.stdout.write>;

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  prepared = prepareMachines(database);
  iplocate = await startFakeIplocate();
  onTestFinished(() => iplocate.stop());
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_IPLOCATE_ADDRESS: iplocate.address,
  };
  const places = [google, cloudflare, documentationAddress].map((address): [string, typeof recordedPlaces.newYork] => [
    address,
    recordedPlaces.newYork,
  ]);
  writeFileSync(locationDatabaseFileIn(directory), buildLocationDatabase(places));
  log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  onTestFinished(() => log.mockRestore());
});

const save = () => saveIplocateKey(database, settings, { key: exampleIplocateKey }, actor);
/** With a saved key, and without the request that tested it. */
const saveQuietly = async () => {
  expect(await save()).toEqual({ ok: true });
  iplocate.asked = [];
};
const lookUp = async (address: string) =>
  locationSuggestionSchema.parse(await lookUpLocation(database, settings, { address }));
const problems = () => readIplocateAccess(database, settings).check?.problems;
const lookups = () => database.select().from(addressLookup).all();
const addAddress = (address: string, values: Parameters<typeof prepared.addMachine>[0] = {}) => {
  const { id: machineId } = prepared.addMachine(values);
  const { family, scope } = describeAddress(address);
  if (!scope) throw new Error('No machine can have this address');
  database
    .insert(machineAddress)
    .values({ machineId, address, family, scope, source: 'entered', firstSeenAt: new Date() })
    .run();
  return machineId;
};

describe('the key of iplocate.io', () => {
  it('is tested, then kept in a locked file and nowhere else', async () => {
    expect(readIplocateAccess(database, settings)).toEqual({ state: 'missing', check: null });
    expect(await save()).toEqual({ ok: true });
    // The test says nothing about the owner.
    expect(iplocate.asked).toEqual([google]);
    expect(readIplocateKey(settings)).toEqual({ state: 'set', access: { key: exampleIplocateKey } });
    expect(database.select().from(taskRequest).all()).toMatchObject([{ taskKey: 'specs_refresh' }]);
    await lookUp(google);
    iplocate.failure = 'error';
    await testIplocateKey(database, settings);

    const directory = join(settings.FLEET_DATA_DIRECTORY, 'integrations');
    expect(readdirSync(directory)).toEqual(['iplocate']);
    expect(statSync(join(directory, 'iplocate')).mode & 0o777).toBe(0o600);
    const stored = JSON.stringify([
      database.select().from(setting).all(),
      database.select().from(event).all(),
      lookups(),
      readIplocateAccess(database, settings),
      readFileSync(join(directory, 'iplocate'), 'latin1'),
      log.mock.calls,
    ]);
    expect(stored).toContain('Saved the iplocate.io API key');
    expect(stored).not.toContain(exampleIplocateKey);
  });

  it('is not saved when the service refuses it or Fleet cannot lock it', async () => {
    expect(await saveIplocateKey(database, settings, { key: 'some-other-key' }, actor)).toEqual({
      ok: false,
      problem: expect.stringContaining('does not accept this API key') as string,
    });
    iplocate.asked = [];
    const unlocked = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await saveIplocateKey(database, unlocked, { key: exampleIplocateKey }, actor)).toMatchObject({ ok: false });
    expect(iplocate.asked).toEqual([]);
    expect(readIplocateKey(settings)).toEqual({ state: 'missing' });
  });

  it('is an optional item of "Getting started" until it works, and comes back after a skip when it fails', async () => {
    const readItem = () =>
      readGettingStarted(database, {
        ...settings,
        FLEET_TAILSCALE_ADDRESS: 'http://127.0.0.1:1',
        FLEET_PORKBUN_ADDRESS: 'http://127.0.0.1:1',
      }).filter(({ key }) => key === 'location_lookup');
    expect(readItem()).toMatchObject([{ state: 'missing', isOptional: true, isSkipped: false }]);
    changeSkipped(database, 'location_lookup', true);
    await save();
    expect(readItem()).toEqual([]);
    iplocate.failure = 'key';
    await testIplocateKey(database, settings);
    expect(readItem()).toMatchObject([
      { state: 'failing', problem: expect.stringContaining('does not accept') as string, isSkipped: false },
    ]);
  });

  it('can be tested again, and the result is shown', async () => {
    expect(await testIplocateKey(database, settings)).toMatchObject({ ok: false });
    await save();
    iplocate.failure = 'error';
    expect(await testIplocateKey(database, settings)).toEqual({
      ok: false,
      problem: 'iplocate.io responded with HTTP 500',
    });
    expect(problems()).toEqual(['iplocate.io responded with HTTP 500']);
    iplocate.failure = null;
    expect(await testIplocateKey(database, settings)).toEqual({ ok: true });
    expect(problems()).toEqual([]);
  });

  it('is removed with everything that was learned with it', async () => {
    const machineId = addAddress(google, { detectedLocation: 'Somewhere', detectedLocationSource: 'iplocate' });
    await saveQuietly();
    await lookUp(google);
    expect(lookups()).toHaveLength(1);
    expect(removeIplocateKey(database, settings, actor)).toEqual({ ok: true });
    expect(readIplocateAccess(database, settings)).toEqual({ state: 'missing', check: null });
    expect(lookups()).toEqual([]);
    expect(database.select().from(machine).where(eq(machine.id, machineId)).get()).toMatchObject({
      detectedLocation: 'New York, New York, US',
      detectedLocationSource: 'db-ip',
    });
    expect(await lookUp(google)).toMatchObject({ source: 'db-ip', hostingProvider: null });
    expect(iplocate.asked).toEqual([google]);
  });

  it('can be removed while an answer is on its way, which is then not kept', async () => {
    await saveQuietly();
    iplocate.beforeAnswer = () => void removeIplocateKey(database, settings, actor);
    expect(await lookUp(google)).toMatchObject({ source: 'db-ip' });
    expect(lookups()).toEqual([]);
  });

  it('has no character that could end a header', () => {
    expect(iplocateKeySchema.safeParse({ key: 'example-key\nHost: x' }).success).toBe(false);
    expect(iplocateKeySchema.parse({ key: ` ${exampleIplocateKey} ` })).toEqual({ key: exampleIplocateKey });
  });
});

describe('a lookup', () => {
  it('uses the service with a key, and keeps the answer', async () => {
    await saveQuietly();
    expect(await lookUp(google)).toMatchObject({
      detected: 'Mountain View, California, US',
      source: 'iplocate',
      hostingProvider: 'Google Cloud',
    });
    await lookUp(google);
    expect(iplocate.asked).toEqual([google]);
    expect(lookups()).toMatchObject([
      { address: google, networkNumber: 'AS15169', networkName: 'Google LLC', isHosting: true, hostingRegion: null },
    ]);
    // Half a day later it is asked for again, and replaces the row.
    iplocate.places[google] = recorded.withRegion;
    const later = await findAddressFacts(database, settings, google, { now: Date.now() + 13 * hour });
    expect(later).toMatchObject({
      hostingProvider: 'Example Cloud',
      hostingRegion: 'us-east-1',
      hostingService: 'EC2',
    });
    expect(lookups()).toHaveLength(1);
  });

  it('finds the place that the service writes in another way, also for IPv6', async () => {
    await saveQuietly();
    // The answer repeats the address in its long form.
    expect(await lookUp('2606:4700:4700:0:0:0:0:1111')).toMatchObject({
      detected: 'New York City, New York, US',
      location: { id: prepared.newYork.id },
      note: null,
    });
    expect(iplocate.asked).toEqual([cloudflareIpv6]);
  });

  it('sends nothing without a key', async () => {
    addAddress(google);
    expect(await lookUp(google)).toMatchObject({ detected: 'New York, New York, US', source: 'db-ip' });
    await refreshAddressFacts(database, settings, signal);
    await lookUpNewAddressFacts(database, settings, new Set(), signal);
    expect(iplocate.asked).toEqual([]);
  });

  it.each([
    ['key', /does not accept this API key/],
    ['limit', /API key has reached its request limit/],
    ['error', /responded with HTTP 500/],
    ['silent', /did not respond in time/],
    ['cut', /was cut off/],
    ['nonsense', /does not understand/],
    ['redirect', /responded with HTTP 302/],
  ] as const)('falls back to DB-IP after the failure "%s", shows it, and then pauses', async (failure, problem) => {
    await saveQuietly();
    iplocate.failure = failure;
    const fallback = { detected: 'New York, New York, US', source: 'db-ip', hostingProvider: null };
    expect(await lookUp(google)).toMatchObject(fallback);
    expect(problems()).toEqual([expect.stringMatching(problem)]);
    // The next step of the form does not wait for it again.
    expect(await lookUp(cloudflare)).toMatchObject(fallback);
    expect(iplocate.asked).toEqual([google]);

    iplocate.failure = null;
    expect(await findAddressFacts(database, settings, google, { now: Date.now() + hour })).toMatchObject({
      country: 'US',
    });
    expect(problems()).toEqual([]);
  });

  it('falls back to DB-IP when the service cannot be reached', async () => {
    await saveQuietly();
    const elsewhere = { ...settings, FLEET_IPLOCATE_ADDRESS: 'http://127.0.0.1:1/api' };
    expect(await lookUpLocation(database, elsewhere, { address: google })).toMatchObject({ source: 'db-ip' });
    expect(problems()).toEqual([expect.stringContaining('cannot be reached')]);
  });

  it('takes the city from DB-IP and the provider from the service when that knows no city', async () => {
    await saveQuietly();
    iplocate.places[google] = { ...recorded.google, city: null };
    expect(await lookUp(google)).toMatchObject({
      detected: 'New York, New York, US',
      source: 'db-ip',
      hostingProvider: 'Google Cloud',
    });
  });

  it('takes an address that the service does not know for an answer, not for a failure', async () => {
    await saveQuietly();
    iplocate.places = {};
    expect(await lookUp(google)).toMatchObject({ source: 'db-ip', hostingProvider: null });
    await lookUp(google);
    expect(iplocate.asked).toEqual([google]);
    expect(problems()).toEqual([]);
  });

  it('cuts texts and removes what is invisible in them', async () => {
    await saveQuietly();
    iplocate.places[google] = { ...recorded.google, hosting: { provider: `\u202eExample\n${'x'.repeat(500)}` } };
    const { hostingProvider } = await lookUp(google);
    expect(hostingProvider).toMatch(/^Examplex+$/);
    expect(hostingProvider).toHaveLength(100);
  });
});

describe('what is sent', () => {
  it.each([
    '10.0.0.5',
    '172.16.0.1',
    '192.168.1.20',
    '100.64.0.10',
    '127.0.0.1',
    '169.254.10.1',
    '192.0.2.10',
    '192.88.99.10',
    '198.18.0.1',
    '198.51.100.20',
    '203.0.113.7',
    '224.0.0.1',
    'fd00::1',
    'fd7a:115c:a1e0::1',
    'fe80::1',
    '::1',
    '2001:db8::10',
    '2002:c000:204::1',
    '3fff::1',
    '64:ff9b::808:808',
    '::ffff:8.8.8.8',
  ])('is never %s', async (address) => {
    await saveQuietly();
    expect(isOnInternet(address)).toBe(false);
    await lookUp(address);
    const { scope } = describeAddress(address);
    if (scope) addAddress(address);
    await refreshAddressFacts(database, settings, signal);
    await lookUpNewAddressFacts(database, settings, new Set(), signal);
    expect(iplocate.asked).toEqual([]);
  });

  it('is each public address of the machines once, and none of a machine at home', async () => {
    await saveQuietly();
    addAddress(google);
    addAddress(cloudflare, { hosting: 'home', kind: 'dedicated' });
    addAddress(cloudflareIpv6);
    const tried = new Set<string>();
    await lookUpNewAddressFacts(database, settings, tried, signal);
    await lookUpNewAddressFacts(database, settings, tried, signal);
    await refreshAddressFacts(database, settings, signal);
    expect(iplocate.asked.sort()).toEqual([cloudflareIpv6, google]);
    await refreshAddressFacts(database, settings, signal, Date.now() + 24 * hour);
    expect(iplocate.asked).toHaveLength(4);
  });

  it('is not repeated every second when the service does not answer, and waits for a key', async () => {
    addAddress(google);
    const tried = new Set<string>();
    await lookUpNewAddressFacts(database, settings, tried, signal);
    await saveQuietly();
    iplocate.failure = 'error';
    await lookUpNewAddressFacts(database, settings, tried, signal);
    await lookUpNewAddressFacts(database, settings, tried, signal);
    expect(iplocate.asked).toEqual([google]);
    expect(problems()).toHaveLength(1);
  });

  it('ends with the first group that fails', async () => {
    await saveQuietly();
    iplocate.failure = 'limit';
    for (let host = 1; host <= 25; host += 1) addAddress(`8.8.4.${host}`);
    await refreshAddressFacts(database, settings, signal);
    expect(iplocate.asked).toHaveLength(10);
  });

  it('goes on after one address that fails, and only the saved answer is used when a page is opened', async () => {
    await saveQuietly();
    iplocate.places['8.8.4.1'] = 'not an answer';
    for (let host = 1; host <= 12; host += 1) addAddress(`8.8.4.${host}`);
    await refreshAddressFacts(database, settings, signal);
    expect(iplocate.asked).toHaveLength(12);
    expect(problems()).toEqual([]);

    iplocate.asked = [];
    const question = { address: google, savedOnly: true };
    expect(await lookUpLocation(database, settings, question)).toMatchObject({ source: 'db-ip' });
    expect(iplocate.asked).toEqual([]);
    await lookUp(google);
    expect(await lookUpLocation(database, settings, question)).toMatchObject({ source: 'iplocate' });
    expect(iplocate.asked).toEqual([google]);
  });

  it('is forgotten a day after the last machine with the address is gone', async () => {
    await saveQuietly();
    await lookUp(google);
    await refreshAddressFacts(database, settings, signal, Date.now() + hour);
    expect(lookups()).toHaveLength(1);
    await refreshAddressFacts(database, settings, signal, Date.now() + 25 * hour);
    expect(lookups()).toEqual([]);
  });
});

describe('the provider of a machine', () => {
  const add = (providerName?: string | null) => {
    const result = addMachine(
      database,
      {
        hosting: 'provider',
        kind: 'vps',
        locationId: prepared.newYork.id,
        name: 'atlas',
        address: google,
        alwaysOn: true,
        primaryRoleId: prepared.applications.id,
        identifier: 'app01.nyc',
        ...(providerName !== undefined && { providerName }),
      },
      { actor, ...nothingDetected },
    );
    if (!result.ok) throw new Error(result.problem);
    return result.machineId;
  };
  const providers = () => database.select({ name: provider.name }).from(provider).all();

  it('is only what the owner confirmed, and uses the spelling that is there', () => {
    database.insert(provider).values({ name: 'google cloud' }).run();
    add('Google Cloud');
    expect(providers()).toEqual([{ name: 'google cloud' }]);
  });

  it.each([undefined, null, 'Example Host'])('stays %s, whatever a later lookup says', async (entered) => {
    const machineId = add(entered);
    await saveQuietly();
    await lookUpNewAddressFacts(database, settings, new Set(), signal);
    await refreshAddressFacts(database, settings, signal, Date.now() + 24 * hour);
    expect(iplocate.asked).toHaveLength(2);
    expect(lookups()).toMatchObject([{ hostingProvider: 'Google Cloud' }]);
    const kept = database
      .select({ name: provider.name })
      .from(machine)
      .leftJoin(provider, eq(machine.providerId, provider.id))
      .where(eq(machine.id, machineId))
      .get();
    expect(kept?.name ?? null).toBe(entered ?? null);
    expect(providers()).toHaveLength(entered ? 1 : 0);
  });
});
