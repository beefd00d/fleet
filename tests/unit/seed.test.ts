import { readFileSync } from 'node:fs';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { cleanLocations, cleanWordList } from '../../scripts/cleanSeedData';
import type { Database } from '../../src/server/database/connection';
import { location, role } from '../../src/server/database/schema';
import { readNameWords } from '../../src/server/naming/nameWords';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { createDatabase } from '../testDatabase';

const seedDirectory = 'data';
// Seeds every location twice. Several seconds when other work loads the machine.
const slowSeedTimeoutMilliseconds = 30_000;

const readAll = (database: Database) => ({
  roles: database.select().from(role).orderBy(asc(role.id)).all(),
  locations: database.select().from(location).orderBy(asc(location.id)).all(),
});
const find = (database: Database, unlocode: string) =>
  database.select().from(location).where(eq(location.unlocode, unlocode)).get();

describe('the first data', () => {
  it('is in an empty database after the first start', async () => {
    const database = await createDatabase();
    expect(seedDatabase(database, seedDirectory)).toBe(true);
    const { roles, locations } = readAll(database);
    expect(roles.map(({ code }) => code).sort()).toEqual(['app', 'log', 'mgt', 'nas', 'prx', 'pve', 'sto']);
    expect(roles.every(({ hintSummary, hintStartingPoint }) => hintSummary && hintStartingPoint)).toBe(true);
    expect(locations.length).toBeGreaterThan(110_000);
    expect(locations.filter(({ common }) => common)).toHaveLength(100);
    expect(locations.some(({ inUse }) => inUse)).toBe(false);
    expect(find(database, 'DE FRA')).toMatchObject({ code: 'fra', city: 'Frankfurt', region: 'HE', country: 'DE' });
    expect(find(database, 'US NYC')).toMatchObject({ code: 'nyc', city: 'New York', region: 'NY', common: true });
  });

  it(
    'does not change at the second start, also where the owner changed or removed something',
    { timeout: slowSeedTimeoutMilliseconds },
    async () => {
      const database = await createDatabase();
      seedDatabase(database, seedDirectory);
      const first = readAll(database);
      expect(seedDatabase(database, seedDirectory)).toBe(false);
      expect(readAll(database)).toEqual(first);

      database.update(location).set({ city: 'Big Apple', common: false }).where(eq(location.unlocode, 'US NYC')).run();
      database.update(role).set({ name: 'Apps', hintSummary: 'My own words' }).where(eq(role.code, 'app')).run();
      database.delete(role).where(eq(role.code, 'pve')).run();
      const changed = readAll(database);
      expect(seedDatabase(database, seedDirectory)).toBe(false);
      expect(readAll(database)).toEqual(changed);
      expect(find(database, 'US NYC')).toMatchObject({ city: 'Big Apple', common: false });
    },
  );

  it('leaves alone what was in the database before the first start with it', async () => {
    const database = await createDatabase();
    database.insert(role).values({ name: 'Apps', code: 'app', color: 'red' }).run();
    database.insert(location).values({ unlocode: 'US NYC', country: 'US', code: 'nyc', city: 'Big Apple' }).run();
    seedDatabase(database, seedDirectory);
    expect(database.select().from(role).where(eq(role.code, 'app')).get()).toMatchObject({
      name: 'Apps',
      color: 'red',
    });
    expect(find(database, 'US NYC')?.city).toBe('Big Apple');
  });

  it('adds nothing when it fails, so that the next start tries again', async () => {
    const database = await createDatabase();
    database.$client.exec(
      `create trigger stop_seed before insert on setting begin select raise(abort, 'stopped'); end`,
    );
    expect(() => seedDatabase(database, seedDirectory)).toThrow(/stopped/);
    expect(readAll(database)).toEqual({ roles: [], locations: [] });
    database.$client.exec('drop trigger stop_seed');
    expect(seedDatabase(database, seedDirectory)).toBe(true);
  });
});

describe('the files with the first data', () => {
  const words = readFileSync(`${seedDirectory}/words.txt`, 'utf8');

  it('have exactly the known word list, also after a header and in capitals', () => {
    expect(cleanWordList(words)).toBe(words);
    expect(cleanWordList(`Wordlist ver 0.732 - EXPECT INCOMPATIBLE CHANGES;\n${words.toUpperCase()} ego ski`)).toBe(
      words,
    );
    expect(() => cleanWordList(words.replace('atlas\n', ''))).toThrow(/not the known word list: 1625/);
    expect(() => cleanWordList(words.replace('atlas\n', 'atlass\n'))).toThrow(/not the known word list: 1626/);
  });

  it('have only reserved words that could be a name', () => {
    const { reserved } = readNameWords(seedDirectory);
    expect(reserved).toContain('version');
    expect([...reserved].filter((word) => !/^[a-z]+$/.test(word))).toEqual([]);
  });

  const header = 'Change,Country,Location,Name,NameWoDiacritics,Subdivision';

  it('have cleaned locations, with the names and marks of the spec', () => {
    const committed = readFileSync(`${seedDirectory}/locations.tsv`, 'utf8');
    const rows = committed
      .trimEnd()
      .split('\n')
      .map((line) => {
        const [unlocode = '', city = '', region = ''] = line.split('\t');
        const sourceName = unlocode === 'DE FRA' ? 'Frankfurt am Main' : city;
        return `,${unlocode.replace(' ', ',')},,"${sourceName.replaceAll('"', '""')}",${region}`;
      });
    const extra = [',US,NYC,,Second New York,TX', 'X,US,---,,Removed,', ',US,,,No code,'];
    expect(cleanLocations([header, ...rows, ...extra].join('\n')) === committed).toBe(true);
    const withoutDallas = rows.filter((row) => !row.startsWith(',US,DAL,'));
    expect(() => cleanLocations([header, ...withoutDallas].join('\n'))).toThrow(/US DAL is missing/);
  });

  it('are refused when the list of locations is too short', () => {
    expect(() => cleanLocations(`${header}\n,US,NYC,New York,New York,NY\nX,US,OLD,Old,Old,NY`)).toThrow(/Only 1 /);
  });
});
