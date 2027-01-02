import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { addressLookup, event, machine, machineAddress, setting, taskRequest } from '../../src/server/database/schema';
import { locationDatabaseFileIn } from '../../src/server/integrations/dbIpCityLite';
import {
  downloadGeoLite,
  geoLiteEditions,
  geoLiteFileIn,
  readGeoLiteState,
} from '../../src/server/integrations/geoLite';
import { removeIplocateKey, saveIplocateKey } from '../../src/server/integrations/iplocateAccess';
import {
  chooseFallbackDatabase,
  readMaxmindAccess,
  readMaxmindKeys,
  removeMaxmindKeys,
  saveMaxmindKeys,
  testMaxmindKeys,
} from '../../src/server/integrations/maxmindAccess';
import { findNewLocalNetworks, lookUpNewAddressFacts } from '../../src/server/locations/addressLookups';
import { readFallbackDatabase } from '../../src/server/locations/fallbackDatabase';
import { lookUpLocation } from '../../src/server/locations/suggestLocation';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { maxmindKeysSchema, type FallbackDatabase } from '../../src/shared';
import { checkLocationDatabases } from '../../src/worker/locationDatabase';
import { refreshGeoLite } from '../../src/worker/tasks/refreshGeoLite';
import { refreshLocationDatabase } from '../../src/worker/tasks/refreshLocationDatabase';
import { askedAddresses, exampleIplocateKey, startFakeIplocate } from '../fakeIplocate';
import { buildGeoLite, exampleMaxmindKeys, startFakeMaxmind, type FakeMaxmind } from '../fakeMaxmind';
import { buildLocationDatabase, recordedPlaces } from '../locationDatabase';
import { changeSkipped, readGettingStarted } from '../../src/server/setup/gettingStarted';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const day = 24 * 60 * 60_000;
const { google, cloudflare } = askedAddresses;
const { signal } = new AbortController();
const dbIpContent = buildLocationDatabase([
  [google, recordedPlaces.newYork],
  [cloudflare, recordedPlaces.newYork],
]);
let directory: string;
let database: Database;
let settings: WorkerSettings;
let maxmind: FakeMaxmind;
let log: MockInstance<typeof process.stdout.write>;

beforeEach(async () => {
  directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  maxmind = await startFakeMaxmind();
  onTestFinished(() => maxmind.stop());
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_MAXMIND_ADDRESS: maxmind.address,
  });
  writeFileSync(locationDatabaseFileIn(directory), dbIpContent);
  log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  onTestFinished(() => log.mockRestore());
});

const save = () => saveMaxmindKeys(database, settings, exampleMaxmindKeys, actor);
const choose = (value: FallbackDatabase) =>
  chooseFallbackDatabase(database, settings, { seen: readFallbackDatabase(database), value }, actor);
const refresh = async () => refreshGeoLite(database, settings, signal, []);
const useGeoLite = async () => {
  expect(await save()).toEqual({ ok: true });
  expect(choose('geolite2')).toEqual({ ok: true });
  await refresh();
  maxmind.asked = [];
};
const lookUp = (address = google) => lookUpLocation(database, settings, { address });
const files = () => readdirSync(directory).filter((name) => name.startsWith('geolite2'));
const downloadProblem = () => readMaxmindAccess(database, settings).fallback.downloadProblem;
const keyProblems = () => readMaxmindAccess(database, settings).check?.problems;
const requested = () =>
  database
    .select()
    .from(taskRequest)
    .all()
    .map(({ taskKey }) => taskKey);
const makeOld = (days: number) => {
  for (const edition of geoLiteEditions) {
    const builtAt = new Date(Date.now() - days * day);
    writeFileSync(geoLiteFileIn(directory, edition), buildGeoLite(edition, builtAt));
  }
};

describe('the choice of the fallback database', () => {
  it('finishes the location lookup in "Getting started", and only while GeoLite2 is chosen and its keys work', async () => {
    const readItem = () => readGettingStarted(database, settings).filter(({ key }) => key === 'location_lookup');
    await save();
    expect(readItem()).toMatchObject([{ state: 'missing' }]);
    changeSkipped(database, 'location_lookup', true);
    expect(choose('geolite2')).toEqual({ ok: true });
    expect(readItem()).toEqual([]);
    maxmind.failure = 'keys';
    await testMaxmindKeys(database, settings, actor);
    expect(readItem()).toMatchObject([{ state: 'failing', isSkipped: false }]);
    changeSkipped(database, 'location_lookup', true);
    maxmind.failure = null;
    await save();
    maxmind.failure = 'keys';
    await testMaxmindKeys(database, settings, actor);
    expect(readItem()).toMatchObject([{ state: 'failing', isSkipped: false }]);
    expect(choose('db-ip')).toEqual({ ok: true });
    expect(readItem()).toMatchObject([{ state: 'missing', isOptional: true }]);
  });

  it('is DB-IP at first, and then nothing is asked of MaxMind', async () => {
    expect(readMaxmindAccess(database, settings)).toMatchObject({
      state: 'missing',
      fallback: { chosen: 'db-ip', isDbIpReady: true, geoLite: { status: 'missing' } },
    });
    expect(await lookUp()).toMatchObject({ detected: 'New York, New York, US', source: 'db-ip' });
    expect(await refresh()).toMatchObject({ skipped: expect.stringContaining('DB-IP') as string });
    expect(maxmind.asked).toEqual([]);
  });

  it('refuses GeoLite2 without keys that work, and says what is missing', async () => {
    expect(choose('geolite2')).toEqual({
      ok: false,
      problem: expect.stringMatching(/needs a MaxMind account ID/) as string,
    });
    await save();
    maxmind.failure = 'keys';
    await testMaxmindKeys(database, settings, actor);
    expect(choose('geolite2')).toEqual({
      ok: false,
      problem: expect.stringMatching(/last test .* failed: MaxMind does not accept/) as string,
    });
    expect(readFallbackDatabase(database)).toBe('db-ip');
    const otherSecret = { ...settings, FLEET_SECRET_KEY: 'b'.repeat(64) };
    expect(chooseFallbackDatabase(database, otherSecret, { seen: 'db-ip', value: 'geolite2' }, actor)).toMatchObject({
      problem: expect.stringMatching(/cannot be decrypted/) as string,
    });
  });

  it('uses GeoLite2 when it was chosen and downloaded, and until then DB-IP', async () => {
    await save();
    expect(requested()).toEqual([]);
    choose('geolite2');
    expect(requested()).toEqual(['geolite_refresh']);
    expect(await lookUp()).toMatchObject({ source: 'db-ip' });
    await refresh();
    expect(files().sort()).toEqual(['geolite2-asn.mmdb', 'geolite2-city.mmdb']);
    expect(await lookUp()).toMatchObject({
      detected: 'Frankfurt am Main, Hesse, DE',
      source: 'geolite2',
      hostingProvider: null,
    });
    // An address that it does not know has no answer. DB-IP is only for when it does not work.
    expect(await lookUp('192.0.2.10')).toMatchObject({ detected: null, source: null });
  });

  it('downloads only the chosen database', async () => {
    const source = createServer((_, response) => response.end(gzipSync(dbIpContent)));
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void source.close());
    settings.FLEET_LOCATION_DATABASE_ADDRESS = `http://127.0.0.1:${(source.address() as AddressInfo).port}/`;
    await useGeoLite();
    writeFileSync(locationDatabaseFileIn(directory), '');
    expect(await refreshLocationDatabase(database, settings, signal, [])).toMatchObject({
      skipped: expect.stringContaining('GeoLite2') as string,
    });
    await checkLocationDatabases(database, settings, signal);
    expect(readFileSync(locationDatabaseFileIn(directory))).toHaveLength(0);

    // When GeoLite2 cannot be used any more, DB-IP is fetched to take its place.
    makeOld(31);
    maxmind.failure = 'error';
    await expect(refresh()).rejects.toThrow('HTTP 500');
    expect(await lookUp()).toMatchObject({ source: 'db-ip' });
  });

  it('deletes the files and what was read from them when the owner goes back to DB-IP', async () => {
    const { id: machineId } = addMachine(google);
    await useGeoLite();
    expect(choose('db-ip')).toEqual({ ok: true });
    expect(files()).toEqual([]);
    expect(requested()).toContain('location_database_refresh');
    expect(await lookUp()).toMatchObject({ source: 'db-ip' });
    expect(database.select().from(addressLookup).all()).toEqual([]);
    expect(readPlace(machineId)).toEqual({ place: 'New York, New York, US', source: 'db-ip' });
    expect(readMaxmindKeys(settings).state).toBe('set');
  });

  it('is not changed from a page that is out of date', () => {
    const change = { seen: 'geolite2', value: 'db-ip' } as const;
    expect(chooseFallbackDatabase(database, settings, change, actor)).toMatchObject({ ok: false });
  });
});

describe('the keys of MaxMind', () => {
  it('are tested without a download, and kept in a locked file and nowhere else', async () => {
    expect(await save()).toEqual({ ok: true });
    expect(maxmind.asked).toEqual(['metadata GeoLite2-City']);
    choose('geolite2');
    await refresh();
    maxmind.failure = 'error';
    await testMaxmindKeys(database, settings, actor);
    expect(readdirSync(join(directory, 'integrations'))).toEqual(['maxmind']);
    const access = readMaxmindAccess(database, settings);
    expect(access).toMatchObject({ state: 'set', accountId: exampleMaxmindKeys.accountId });
    const stored = JSON.stringify([
      database.select().from(setting).all(),
      database.select().from(event).all(),
      access,
      readFileSync(join(directory, 'integrations', 'maxmind'), 'latin1'),
      log.mock.calls,
    ]);
    expect(stored).toContain('Saved the MaxMind license key');
    expect(stored).not.toContain(exampleMaxmindKeys.licenseKey);
  });

  it('are not saved when MaxMind refuses them or Fleet cannot lock them', async () => {
    const wrong = { ...exampleMaxmindKeys, licenseKey: 'another_license_key_0123456789' };
    expect(await saveMaxmindKeys(database, settings, wrong, actor)).toEqual({
      ok: false,
      problem: 'MaxMind does not accept this account ID and license key',
    });
    maxmind.asked = [];
    const unlocked = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await saveMaxmindKeys(database, unlocked, exampleMaxmindKeys, actor)).toMatchObject({ ok: false });
    expect(maxmind.asked).toEqual([]);
    expect(readMaxmindKeys(settings).state).toBe('missing');
  });

  it('take the choice and the files with them when they are removed', async () => {
    await useGeoLite();
    expect(removeMaxmindKeys(database, settings, actor)).toEqual({ ok: true });
    expect(readMaxmindAccess(database, settings)).toMatchObject({
      state: 'missing',
      accountId: null,
      fallback: { chosen: 'db-ip' },
    });
    expect(files()).toEqual([]);
    expect(requested()).toContain('location_database_refresh');
  });

  it('can be removed during a download, which is then not kept', async () => {
    await save();
    choose('geolite2');
    maxmind.beforeDownload = () => void removeMaxmindKeys(database, settings, actor);
    expect(await refresh()).toMatchObject({ skipped: expect.any(String) as string });
    expect(files()).toEqual([]);
    expect(keyProblems()).toBeUndefined();
  });

  it('stay good when the owner goes back to DB-IP during a download', async () => {
    await save();
    choose('geolite2');
    maxmind.beforeDownload = () => void choose('db-ip');
    expect(await refresh()).toMatchObject({ skipped: expect.any(String) as string });
    expect(files()).toEqual([]);
    expect(keyProblems()).toEqual([]);
    expect(choose('geolite2')).toEqual({ ok: true });
  });

  it('are missed after a restore, and GeoLite2 is not chosen without a test', async () => {
    await useGeoLite();
    rmSync(join(directory, 'integrations'), { recursive: true });
    await expect(refresh()).rejects.toThrow('The MaxMind keys are missing');
    await save();
    choose('db-ip');
    database.delete(setting).where(eq(setting.key, 'maxmind_check')).run();
    expect(choose('geolite2')).toMatchObject({ problem: expect.stringMatching(/not been tested yet/) as string });
  });

  it('have no character that could change the request', () => {
    for (const keys of [
      { ...exampleMaxmindKeys, accountId: '1:2' },
      { ...exampleMaxmindKeys, licenseKey: 'example_license_key\nHost: x' },
    ]) {
      expect(maxmindKeysSchema.safeParse(keys).success).toBe(false);
    }
  });
});

describe('the download of GeoLite2', () => {
  it('sends no login to the storage to which MaxMind redirects', async () => {
    await useGeoLite();
    expect(maxmind.storageLogins).toEqual([undefined, undefined]);
  });

  it('happens only when there is a newer version', async () => {
    await useGeoLite();
    await refresh();
    expect(maxmind.asked).toEqual(['metadata GeoLite2-City', 'metadata GeoLite2-ASN']);
    makeOld(3);
    await refresh();
    expect(maxmind.asked.filter((question) => question.startsWith('download'))).toHaveLength(2);
    expect(readGeoLiteState(directory, 'GeoLite2-City')).toEqual({ status: 'usable', builtAt: maxmind.builtAt });
  });

  it.each([
    ['keys', /does not accept/],
    ['forbidden', /no permission to download/],
    ['limit', /30 downloads a day/],
    ['error', /HTTP 500/],
    ['nonsense', /does not understand/],
    ['checksum', /checksum of GeoLite2-City is wrong/],
    ['cut', /was cut off/],
    ['archive', /was cut off/],
  ] as const)('keeps the old file after the failure "%s", and says why', async (failure, problem) => {
    await useGeoLite();
    makeOld(20);
    const before = readFileSync(geoLiteFileIn(directory, 'GeoLite2-City'));
    maxmind.failure = failure;
    await expect(refresh()).rejects.toThrow(problem);
    expect(downloadProblem()).toMatch(problem);
    // Only these say something about the keys, and keep GeoLite2 from being chosen.
    expect(keyProblems()).toHaveLength(failure === 'keys' || failure === 'forbidden' ? 1 : 0);
    expect(readFileSync(geoLiteFileIn(directory, 'GeoLite2-City'))).toEqual(before);
    expect(files()).toHaveLength(2);
    expect(await lookUp()).toMatchObject({ source: 'geolite2' });

    maxmind.failure = null;
    await refresh();
    expect(downloadProblem()).toBeNull();
  });

  it('gives up when MaxMind does not answer', async () => {
    maxmind.beforeDownload = () => {
      throw new Error('Not reached');
    };
    const stopping = new AbortController();
    maxmind.failure = 'silent';
    const download = downloadGeoLite({
      service: maxmind.address,
      keys: exampleMaxmindKeys,
      edition: 'GeoLite2-City',
      dataDirectory: directory,
      signal: stopping.signal,
    });
    stopping.abort();
    await expect(download).rejects.toThrow();
    expect(files()).toEqual([]);
  });

  it('never uses a version that its license does not allow any more, and deletes it', async () => {
    await useGeoLite();
    makeOld(29);
    expect(await lookUp()).toMatchObject({ source: 'geolite2' });
    makeOld(31);
    expect(await lookUp()).toMatchObject({ detected: 'New York, New York, US', source: 'db-ip' });
    expect(readMaxmindAccess(database, settings).fallback.geoLite).toMatchObject({
      status: 'unusable',
      problem: expect.stringMatching(/does not allow a database older than 30 days/) as string,
    });
    maxmind.failure = 'error';
    await expect(refresh()).rejects.toThrow('HTTP 500');
    expect(files()).toEqual([]);
  });

  it('replaces a damaged file, and DB-IP answers until then', async () => {
    await useGeoLite();
    writeFileSync(geoLiteFileIn(directory, 'GeoLite2-City'), 'damaged');
    expect(await lookUp()).toMatchObject({ source: 'db-ip' });
    await refresh();
    expect(await lookUp()).toMatchObject({ source: 'geolite2' });
  });
});

function addMachine(address: string, hosting: 'provider' | 'home' = 'provider') {
  const added = prepareMachines(database).addMachine({
    hosting,
    kind: 'dedicated',
    detectedLocation: 'Somewhere',
    detectedLocationSource: 'geolite2',
  });
  database
    .insert(machineAddress)
    .values({
      machineId: added.id,
      address,
      family: 'ipv4',
      scope: 'public',
      source: 'entered',
      firstSeenAt: new Date(),
    })
    .run();
  return added;
}
const readPlace = (machineId: string) =>
  database
    .select({ place: machine.detectedLocation, source: machine.detectedLocationSource })
    .from(machine)
    .where(eq(machine.id, machineId))
    .get();

describe('what Fleet keeps of GeoLite2', () => {
  const networks = () =>
    database
      .select({
        address: addressLookup.address,
        source: addressLookup.source,
        number: addressLookup.networkNumber,
        name: addressLookup.networkName,
      })
      .from(addressLookup)
      .all();
  const known = { address: google, source: 'geolite2', number: 'AS64500', name: 'Example Network' };

  it('is read again with each version', async () => {
    const { id } = addMachine(google);
    await useGeoLite();
    expect(readPlace(id)).toEqual({ place: 'Frankfurt am Main, Hesse, DE', source: 'geolite2' });
    expect(networks()).toEqual([known]);
    expect(files()).toHaveLength(2);
    makeOld(31);
    maxmind.failure = 'error';
    await expect(refresh()).rejects.toThrow();
    expect(readPlace(id)).toEqual({ place: 'New York, New York, US', source: 'db-ip' });
    expect(networks()).toEqual([]);
  });

  it('is deleted when it is too old, also while the daily task is off', async () => {
    const { id } = addMachine(google);
    await useGeoLite();
    makeOld(31);
    await checkLocationDatabases(database, settings, signal);
    expect(files()).toEqual([]);
    expect(networks()).toEqual([]);
    expect(readPlace(id)).toEqual({ place: 'New York, New York, US', source: 'db-ip' });
  });

  it('is looked up again as soon as DB-IP is there, when it was missing', async () => {
    const { id } = addMachine(google);
    await useGeoLite();
    rmSync(locationDatabaseFileIn(directory));
    choose('db-ip');
    expect(readPlace(id)?.place).toBeNull();
    writeFileSync(locationDatabaseFileIn(directory), dbIpContent);
    await checkLocationDatabases(database, settings, signal);
    expect(readPlace(id)).toEqual({ place: 'New York, New York, US', source: 'db-ip' });
  });

  it('has the network of a new address, and of none at home', async () => {
    await useGeoLite();
    addMachine(google);
    const tried = new Set<string>();
    findNewLocalNetworks(database, settings, tried);
    findNewLocalNetworks(database, settings, tried);
    expect(networks()).toEqual([known]);
    expect([...tried]).toEqual([google]);
  });

  it('has nothing of a machine at home', async () => {
    await useGeoLite();
    addMachine(google, 'home');
    findNewLocalNetworks(database, settings, new Set());
    await refresh();
    expect(networks()).toEqual([]);
  });

  it('gives way to iplocate.io, and comes back when its key is removed', async () => {
    const iplocate = await startFakeIplocate();
    onTestFinished(() => iplocate.stop());
    settings.FLEET_IPLOCATE_ADDRESS = iplocate.address;
    await useGeoLite();
    addMachine(google);
    findNewLocalNetworks(database, settings, new Set());
    await saveIplocateKey(database, settings, { key: exampleIplocateKey }, actor);
    await lookUpNewAddressFacts(database, settings, new Set(), signal);
    expect(networks()).toMatchObject([{ address: google, source: 'iplocate', number: 'AS15169' }]);
    expect(await lookUp()).toMatchObject({ source: 'iplocate' });
    await refresh();
    expect(networks()).toMatchObject([{ source: 'iplocate' }]);
    removeIplocateKey(database, settings, actor);
    await refresh();
    expect(networks()).toEqual([known]);
    expect(existsSync(geoLiteFileIn(directory, 'GeoLite2-ASN'))).toBe(true);
  });
});
