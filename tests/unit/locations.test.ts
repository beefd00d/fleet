import { findDbIpPlace } from '../../src/server/locations/fallbackDatabase';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { location } from '../../src/server/database/schema';
import { listLocations, saveLocation as storeLocation } from '../../src/server/locations/locations';
import { searchLocations } from '../../src/server/locations/searchLocations';
import { suggestLocation as findSuggestion } from '../../src/server/locations/suggestLocation';
import { assignMachine } from '../../src/server/machines/changeMachine';
import {
  locationSuggestionSchema,
  savedLocationSchema,
  saveLocationSchema,
  type LocationInput,
  type LocationQuestion,
} from '../../src/shared';
import { buildLocationDatabase, recordedPlaces } from '../locationDatabase';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

let database: Database;
let prepared: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  database = await createDatabase();
  prepared = prepareMachines(database);
});

const addLocation = (values: Partial<typeof location.$inferInsert>) =>
  database
    .insert(location)
    .values({ country: 'US', code: 'dal', city: 'Dallas', ...values })
    .returning()
    .get();

// As the browser gets them.
const saveLocation = (target: Database, input: LocationInput) =>
  savedLocationSchema.parse(storeLocation(target, input));
const suggestLocation = (...parameters: Parameters<typeof findSuggestion>) =>
  locationSuggestionSchema.parse(findSuggestion(...parameters));

const newPlace = { country: 'US', code: 'exa', city: 'Exampleville', region: null };

describe('the list of locations', () => {
  it('has the places that are common or in use', () => {
    addLocation({ common: true });
    addLocation({ code: 'exa', city: 'Exampleville' });
    expect(listLocations(database).map(({ city }) => city)).toEqual(['Dallas', 'New York']);
  });
});

describe('the search for a location', () => {
  it.each([
    ['Düssel', 'Dusseldorf'],
    ['São P', 'Sao Paulo'],
    ['St. Lou', 'Saint Louis'],
    ['st lou', 'Saint Louis'],
    ['Saint I', 'St Ives'],
    ['St. Eti', 'Saint-Etienne'],
    ['saint eti', 'Saint-Etienne'],
    ['Bengal', 'Bangalore'],
    ['Exämp', 'Exämpleville'],
    ['DUS', 'Dusseldorf'],
  ])('finds %s', (text, city) => {
    addLocation({ country: 'DE', code: 'dus', city: 'Dusseldorf' });
    addLocation({ country: 'BR', code: 'sao', city: 'Sao Paulo' });
    addLocation({ code: 'stl', city: 'Saint Louis' });
    addLocation({ country: 'FR', code: 'ebu', city: 'Saint-Etienne' });
    addLocation({ country: 'AU', code: 'ive', city: 'St Ives' });
    addLocation({ unlocode: 'IN BLR', country: 'IN', code: 'blr', city: 'Bangalore' });
    addLocation({ code: 'exa', city: 'Exämpleville' });
    expect(searchLocations(database, text).map((place) => place.city)).toEqual([city]);
  });

  it('takes signs as they are', () => {
    addLocation({ unlocode: 'IN BLR', country: 'IN', code: 'blr', city: 'Bangalore' });
    expect(searchLocations(database, '%')).toEqual([]);
    expect(searchLocations(database, '東')).toEqual([]);
  });
});

describe('saving a location', () => {
  it('adds a place without a UN/LOCODE', () => {
    expect(saveLocation(database, newPlace)).toMatchObject({
      ok: true,
      location: { ...newPlace, unlocode: null, common: false, inUse: false },
    });
  });

  it('renames a place that is used and marks it as common', () => {
    prepared.addMachine();
    const input = { ...newPlace, id: prepared.newYork.id, code: 'nyc', city: 'New York City', common: true };
    expect(saveLocation(database, input)).toMatchObject({
      ok: true,
      location: { city: 'New York City', common: true, inUse: true, unlocode: 'US NYC' },
    });
    // A later change that does not mention it keeps it.
    expect(saveLocation(database, { ...input, common: undefined })).toMatchObject({ location: { common: true } });
  });

  it('refuses another code once a machine uses the place', () => {
    prepared.addMachine();
    const change = { ...newPlace, id: prepared.newYork.id, code: 'xyz', city: 'New York' };
    expect(saveLocation(database, change)).toEqual({ ok: false, problem: expect.stringMatching(/cannot change/) });
  });

  it('refuses another code while a machine that moved away still has it in its identifier', () => {
    const dallas = addLocation({ inUse: true });
    const { id, updatedAt } = prepared.addMachine({ name: 'atlas', identifier: 'app01.nyc', sequence: 1 });
    const move = {
      machineId: id,
      seenUpdatedAt: updatedAt.getTime(),
      primaryRoleId: prepared.applications.id,
      locationId: dallas.id,
    };
    expect(assignMachine(database, { ...move, newIdentifier: null }, 'owner@example.dev')).toEqual({ ok: true });
    const change = { ...newPlace, id: prepared.newYork.id, code: 'xyz', city: 'New York' };
    expect(saveLocation(database, change)).toEqual({ ok: false, problem: expect.stringMatching(/cannot change/) });
  });

  it('refuses a code that another place uses, for a new place and for a changed one', () => {
    const problem = expect.stringMatching(/New York \(US\) already uses the code nyc/);
    expect(saveLocation(database, { ...newPlace, code: 'nyc' })).toEqual({ ok: false, problem });
    const other = addLocation({});
    expect(saveLocation(database, { ...newPlace, id: other.id, code: 'nyc' })).toEqual({ ok: false, problem });
  });

  it('renames a place whose code another place has begun to use', () => {
    const other = addLocation({ country: 'NO', code: 'nyc', city: 'Exampledal' });
    const change = { ...newPlace, id: other.id, country: 'NO', code: 'nyc', city: 'Example Valley' };
    expect(saveLocation(database, change)).toMatchObject({ ok: true, location: { city: 'Example Valley' } });
  });

  it('refuses a place that is on the list already, and one that does not exist', () => {
    addLocation({});
    const same = { ...newPlace, code: 'dal', city: 'DALLAS' };
    expect(saveLocation(database, same)).toEqual({ ok: false, problem: expect.stringMatching(/already on the list/) });
    expect(saveLocation(database, { ...newPlace, id: randomUUID() }).ok).toBe(false);
  });

  it.each([{ country: 'us' }, { country: 'USA' }, { code: 'NYC' }, { code: 'ny' }, { city: ' ' }, { inUse: true }])(
    'does not accept %j',
    (wrong) => {
      expect(saveLocationSchema.safeParse(newPlace).success).toBe(true);
      expect(saveLocationSchema.safeParse({ ...newPlace, ...wrong }).success).toBe(false);
    },
  );
});

describe('the suggested location', () => {
  const addresses = {
    newYork: '192.0.2.1',
    frankfurt: '192.0.2.2',
    toronto: '192.0.2.3',
    washington: '192.0.2.4',
    mountainView: '192.0.2.5',
    withoutCity: '192.0.2.6',
  } as const;
  let databaseFile: string;
  beforeEach(() => {
    databaseFile = join(createTemporaryDirectory(), 'lookup.mmdb');
    const entries = Object.entries(addresses).map(
      ([name, address]) => [address, recordedPlaces[name as keyof typeof addresses]] as [string, never],
    );
    writeFileSync(databaseFile, buildLocationDatabase(entries));
  });
  const findLocally = (address: string) => findDbIpPlace(databaseFile, address);
  const suggest = (place: keyof typeof addresses, more: Partial<LocationQuestion> = {}) =>
    suggestLocation(database, findLocally, { address: addresses[place], ...more });
  const madeUp = (address: string, country: string, region: string, city: string) => {
    const record = {
      country: { iso_code: country },
      subdivisions: [{ names: { en: region } }],
      city: { names: { en: city } },
    };
    writeFileSync(databaseFile, buildLocationDatabase([[address, record]]));
    return suggestLocation(database, findLocally, { address });
  };

  it('is the place in Fleet with the same country, region and city', () => {
    addLocation({ code: 'nyx', city: 'New York', region: 'TX' });
    expect(suggest('newYork')).toEqual({
      detected: 'New York, New York, US',
      source: 'db-ip',
      hostingProvider: null,
      location: expect.objectContaining({ id: prepared.newYork.id }),
      note: null,
      disagreement: null,
    });
  });

  it('ignores the district that the lookup adds', () => {
    const toronto = addLocation({ country: 'CA', code: 'tor', city: 'Toronto', region: 'ON' });
    expect(suggest('toronto')).toMatchObject({ detected: 'Toronto, Ontario, CA', location: { id: toronto.id } });
  });

  it('knows the cities that Fleet lists under another name than the lookup', () => {
    const frankfurt = addLocation({
      unlocode: 'DE FRA',
      country: 'DE',
      code: 'fra',
      city: 'Frankfurt',
      region: 'HE',
    });
    const washington = addLocation({ unlocode: 'US WAS', code: 'was', city: 'Washington', region: 'DC' });
    expect(suggest('frankfurt').location?.id).toBe(frankfurt.id);
    expect(suggest('washington').location?.id).toBe(washington.id);
    // Another city with nearly the same name.
    expect(madeUp('192.0.2.9', 'DE', 'Brandenburg', 'Frankfurt (Oder)').location).toBeNull();
    const other = addLocation({ unlocode: 'DE FFO', country: 'DE', code: 'ffo', city: 'Frankfurt/Oder', region: 'BB' });
    expect(madeUp('192.0.2.9', 'DE', 'Brandenburg', 'Frankfurt (Oder)').location?.id).toBe(other.id);
    expect(madeUp('192.0.2.9', 'DE', 'Hesse', 'Frankfurt am Main').location?.id).toBe(frankfurt.id);
  });

  it.each([
    ['St. Louis', 'Saint Louis', 'US', 'Missouri', 'MO'],
    ['Köln', 'Koln', 'DE', 'North Rhine-Westphalia', 'NW'],
    ['Łódź', 'Lodz', 'PL', 'Łódź Voivodeship', '10'],
  ])('finds %s as %s', (detected, city, country, region, regionCode) => {
    const place = addLocation({ country, code: 'xyz', city, region: regionCode });
    expect(madeUp('192.0.2.9', country, region, detected).location?.id).toBe(place.id);
  });

  it('takes no place in another region or country', () => {
    addLocation({ code: 'spr', city: 'Springfield', region: 'IL' });
    addLocation({ country: 'CA', code: 'spx', city: 'Springfield' });
    const { location: match } = madeUp('192.0.2.9', 'US', 'Missouri', 'Springfield');
    expect(match).toBeNull();
  });

  it('prefers the place in use when several have the same name, and else asks the owner', () => {
    const places = ['xaa', 'xab'].map((code) =>
      addLocation({ country: 'FR', code, city: 'Exampleville', inUse: code === 'xab' }),
    );
    expect(madeUp('192.0.2.9', 'FR', 'Brittany', 'Exampleville').location?.id).toBe(places[1]?.id);
    addLocation({ country: 'FR', code: 'xac', city: 'Exampleville', inUse: true });
    expect(madeUp('192.0.2.9', 'FR', 'Brittany', 'Exampleville')).toEqual({
      detected: 'Exampleville, Brittany, FR',
      source: 'db-ip',
      hostingProvider: null,
      location: null,
      note: expect.stringMatching(/Several places/),
      disagreement: null,
    });
  });

  it('prefers a common place when none of several is in use', () => {
    addLocation({ country: 'FR', code: 'xaa', city: 'Exampleville' });
    const common = addLocation({ country: 'FR', code: 'xab', city: 'Exampleville', common: true });
    expect(madeUp('192.0.2.9', 'FR', 'Brittany', 'Exampleville').location?.id).toBe(common.id);
  });

  it('says so when Fleet has no place that fits', () => {
    expect(suggest('mountainView')).toEqual({
      detected: 'Mountain View, California, US',
      source: 'db-ip',
      hostingProvider: null,
      location: null,
      note: expect.stringMatching(/not on the list/),
      disagreement: null,
    });
  });

  it('says so when only the country is known', () => {
    expect(suggest('withoutCity')).toEqual({
      detected: 'HM',
      source: 'db-ip',
      hostingProvider: null,
      location: null,
      note: expect.stringMatching(/only knows the country/),
      disagreement: null,
    });
  });

  it('leaves the choice to the owner for an unknown address and without a database', () => {
    const nothing = { detected: null, source: null, hostingProvider: null, location: null, disagreement: null };
    const unknown = suggestLocation(database, findLocally, { address: '198.51.100.1' });
    expect(unknown).toEqual({ ...nothing, note: expect.stringMatching(/does not recognize/) });
    const missing = suggestLocation(database, (address) => findDbIpPlace(`${databaseFile}.missing`, address), {
      address: addresses.newYork,
    });
    expect(missing).toEqual({ ...nothing, note: expect.stringMatching(/is not working/) });
  });

  describe('when it disagrees', () => {
    it('with the place that the owner chose, says so and keeps the choice', async () => {
      const dallas = addLocation({ region: 'TX' });
      expect(suggest('newYork', { chosenLocationId: dallas.id })).toMatchObject({
        location: { id: prepared.newYork.id },
        note: null,
        disagreement: 'The lookup says New York, New York, US, and you chose Dallas (US)',
      });
      expect(suggest('newYork', { chosenLocationId: prepared.newYork.id }).disagreement).toBeNull();
    });

    it('with the city in the product name, says so', async () => {
      addLocation({ region: 'TX', common: true });
      expect(suggest('newYork', { productName: 'KVM Dallas-2 4 GB' }).disagreement).toBe(
        'The lookup says New York, New York, US, and the product name says Dallas. Check it with the provider',
      );
      expect(suggest('newYork', { productName: 'KVM new york 4 GB' }).disagreement).toBeNull();
      expect(suggest('newYork', { productName: 'KVM 4 GB' }).disagreement).toBeNull();
      expect(suggest('newYork', { productName: 'Dallas or New York' }).disagreement).toBeNull();
    });

    it('ignores a place whose name has no Latin letters', async () => {
      addLocation({ country: 'JP', code: 'tyo', city: '東京', common: true });
      expect(suggest('newYork').disagreement).toBeNull();
    });

    it('takes a region in small letters as the same', async () => {
      const place = addLocation({ code: 'nyx', city: 'New York', region: 'ny' });
      expect(suggest('newYork', { chosenLocationId: place.id }).disagreement).toBeNull();
    });

    it('with both, trusts the owner over the product name', async () => {
      addLocation({ region: 'TX', common: true });
      const question = { chosenLocationId: prepared.newYork.id, productName: 'KVM Dallas' };
      expect(suggest('newYork', question).disagreement).toBeNull();
    });

    it('compares only the country when it knows no more', async () => {
      const place = addLocation({ country: 'HM', code: 'xyz', city: 'Exampleville' });
      expect(suggest('withoutCity', { chosenLocationId: place.id }).disagreement).toBeNull();
      expect(suggest('withoutCity', { chosenLocationId: prepared.newYork.id }).disagreement).toMatch(/you chose/);
    });
  });
});
