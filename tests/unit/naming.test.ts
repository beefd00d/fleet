import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { location, machine, reservedLabel, role } from '../../src/server/database/schema';
import { previewIdentifier } from '../../src/server/naming/identifiers';
import { checkName, suggestNames } from '../../src/server/naming/names';
import { readNameWords } from '../../src/server/naming/nameWords';
import {
  identifierPreviewSchema,
  machineIdentifierSchema,
  machineNameSchema,
  nameCheckSchema,
  suggestNamesSchema,
} from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const nameWords = readNameWords('data');
const allWords = nameWords.words.length;

let database: Database;
let prepared: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  database = await createDatabase();
  prepared = prepareMachines(database);
});

const addRole = (code: string, name: string) =>
  database.insert(role).values({ code, name, color: 'blue' }).returning().get();
const addLocation = (values: Partial<typeof location.$inferInsert> = {}) =>
  database
    .insert(location)
    .values({ country: 'GB', code: 'lon', city: 'London', ...values })
    .returning()
    .get();
const reserve = (name: string, identifier: string | null = null) =>
  database.insert(reservedLabel).values({ name, identifier }).run();

describe('the check of a name', () => {
  const check = (name: string) => nameCheckSchema.parse(checkName(database, name));

  it.each(['atlas', 'web-2', 'ab', 'a'.repeat(63)])('takes %s', (name) => {
    expect(check(name)).toEqual({ status: 'available', problem: null });
  });

  it.each(['', 'a', '2fast', '-atlas', 'Atlas', 'at las', 'atlas.example', 'atläs', 'a'.repeat(64), 'atlas\n'])(
    'refuses %j',
    (name) => {
      expect(check(name)).toMatchObject({ status: 'invalid', problem: expect.any(String) });
    },
  );

  it('refuses the name of a machine, also of a retired one', () => {
    prepared.addMachine({ name: 'atlas' });
    prepared.addMachine({ name: 'copper', lifecycle: 'retired' });
    expect(check('atlas')).toMatchObject({ status: 'taken', problem: expect.stringMatching(/already/) });
    expect(check('copper')).toMatchObject({ status: 'taken', problem: expect.stringMatching(/retired/) });
  });

  it('refuses a reserved name', () => {
    reserve('atlas');
    expect(check('atlas')).toMatchObject({ status: 'reserved', problem: expect.any(String) });
  });

  it('takes a name again after its order was cancelled', () => {
    const order = prepared.addMachine({ name: 'atlas', lifecycle: 'awaiting_ip' });
    database.delete(machine).where(eq(machine.id, order.id)).run();
    expect(check('atlas').status).toBe('available');
  });

  it('lets the owner type a word that Fleet does not suggest', () => {
    expect(nameWords.reserved).toContain('monitor');
    expect(check('monitor').status).toBe('available');
  });
});

describe('suggested names', () => {
  const suggest = (count: number, locationId = prepared.newYork.id) =>
    suggestNames(database, nameWords, { locationId, count });

  it('come from the word list, without repeats and in another order each time', () => {
    const names = suggest(20);
    expect(new Set(names).size).toBe(20);
    expect(nameWords.words).toEqual(expect.arrayContaining(names));
    expect(suggest(20)).not.toEqual(names);
  });

  it('are never the name of a role, of a common place, or of one that is used or chosen', () => {
    addRole('sto', 'Storage and Backup Engine');
    addLocation({ common: true });
    addLocation({ country: 'FR', code: 'par', city: 'Paris', inUse: true });
    const madrid = addLocation({ country: 'ES', code: 'mad', city: 'Madrid' });
    addLocation({ country: 'IT', code: 'xgn', city: 'Geneva' });
    const names = suggest(allWords, madrid.id);
    for (const word of ['engine', 'london', 'paris', 'madrid']) {
      expect(names).not.toContain(word);
    }
    expect(names).toContain('geneva');
  });

  it('are fewer when there are not enough free words', () => {
    const few = { words: ['atlas', 'copper', 'monitor'], reserved: new Set(['monitor']) };
    prepared.addMachine({ name: 'atlas' });
    expect(suggestNames(database, few, { locationId: prepared.newYork.id, count: 5 })).toEqual(['copper']);
  });

  it('are asked for in a limited number', () => {
    const request = { roles: [randomUUID()], locationId: randomUUID() };
    expect(suggestNamesSchema.safeParse({ ...request, count: 5 }).success).toBe(true);
    expect(suggestNamesSchema.safeParse({ ...request, count: 0 }).success).toBe(false);
    expect(suggestNamesSchema.safeParse({ ...request, count: 10_000 }).success).toBe(false);
    // A network device has no role.
    expect(suggestNamesSchema.safeParse({ ...request, roles: [], count: 5 }).success).toBe(true);
  });
});

describe('the previewed identifier', () => {
  const preview = (name = 'falcon', roleId = prepared.applications.id, locationId = prepared.newYork.id) =>
    identifierPreviewSchema.parse(previewIdentifier(database, { roles: [roleId], locationId, name }));
  const use = (sequence: number, values: Partial<typeof machine.$inferInsert> = {}) =>
    prepared.addMachine({ sequence, identifier: `app${String(sequence).padStart(2, '0')}.nyc`, ...values });

  it('starts at 1 and counts for each role and location by itself', () => {
    const proxy = addRole('prx', 'Proxy');
    const london = addLocation();
    expect(preview()).toEqual({ identifier: 'app01.nyc', problem: null });
    use(1);
    expect(preview().identifier).toBe('app02.nyc');
    expect(preview('falcon', proxy.id).identifier).toBe('prx01.nyc');
    expect(preview('falcon', undefined, london.id).identifier).toBe('app01.lon');
  });

  it('uses the main role, which is the first', () => {
    const proxy = addRole('prx', 'Proxy');
    const roles = [proxy.id, prepared.applications.id];
    expect(previewIdentifier(database, { roles, locationId: prepared.newYork.id, name: 'falcon' }).identifier).toBe(
      'prx01.nyc',
    );
  });

  it('skips the identifier of a retired machine, of a deleted one, and one from the history', () => {
    use(1, { name: 'atlas', lifecycle: 'retired' });
    const deleted = use(2);
    database.delete(machine).where(eq(machine.id, deleted.id)).run();
    const changed = use(3);
    database.update(machine).set({ sequence: 4, identifier: 'app04.nyc' }).where(eq(machine.id, changed.id)).run();
    expect(preview().identifier).toBe('app05.nyc');
  });

  it('skips a reserved identifier and fills the gap before it', () => {
    reserve('atlas', 'app01.nyc');
    reserve('copper', 'app03.nyc');
    reserve('marble');
    expect(preview().identifier).toBe('app02.nyc');
    use(2);
    expect(preview().identifier).toBe('app04.nyc');
  });

  it('gives out the identifier of a cancelled order again', () => {
    const order = use(1, { name: 'atlas', lifecycle: 'awaiting_ip' });
    database.delete(machine).where(eq(machine.id, order.id)).run();
    expect(preview().identifier).toBe('app01.nyc');
  });

  it('is the one that a machine has, until its role or location changes', () => {
    const proxy = addRole('prx', 'Proxy');
    use(1, { name: 'atlas' });
    expect(preview('atlas').identifier).toBe('app01.nyc');
    expect(preview('atlas', proxy.id).identifier).toBe('prx01.nyc');
  });

  it('skips the number of a machine that kept its identifier after a change of role', () => {
    const proxy = addRole('prx', 'Proxy');
    const kept = use(1, { name: 'atlas' });
    database.update(machine).set({ primaryRoleId: proxy.id }).where(eq(machine.id, kept.id)).run();
    const { identifier } = preview('falcon', proxy.id);
    expect(identifier).toBe('prx02.nyc');
    // Its old identifier is still in use too.
    expect(preview('falcon').identifier).toBe('app02.nyc');
    prepared.addMachine({ primaryRoleId: proxy.id, sequence: 2, identifier });
    expect(preview('atlas', proxy.id).identifier).toBe('prx01.nyc');
  });

  it('is refused with a reason when all numbers are used', () => {
    for (let sequence = 1; sequence <= 99; sequence += 1) use(sequence);
    expect(preview()).toEqual({ identifier: null, problem: expect.stringMatching(/All 99 numbers/) });
  });

  it('is refused for a name that a new machine cannot have', () => {
    use(1, { name: 'atlas', lifecycle: 'retired' });
    reserve('copper', 'app02.nyc');
    for (const name of ['atlas', 'copper', 'Not a name']) {
      expect(preview(name)).toEqual({ identifier: null, problem: expect.any(String) });
    }
  });

  it('is refused when another place uses the code', () => {
    const other = addLocation({ country: 'NO', code: 'nyc', city: 'Exampledal' });
    expect(preview('falcon', undefined, other.id)).toEqual({
      identifier: null,
      problem: expect.stringMatching(/New York \(US\) already uses the code nyc/),
    });
  });

  it('is refused for a role or location that does not exist', () => {
    expect(preview('falcon', randomUUID()).problem).toMatch(/no longer exists/);
    expect(preview('falcon', undefined, randomUUID()).problem).toMatch(/no longer exists/);
  });

  it('gives the role of the central machine only to that machine', () => {
    const management = addRole('mgt', 'Management');
    reserve('atlas', 'mgt02.nyc');
    // The owner had already named it, so its reservation is for this machine.
    expect(preview('atlas', management.id).identifier).toBe('mgt02.nyc');
    expect(preview('falcon', management.id).identifier).toBe('mgt01.nyc');
    prepared.addMachine({
      name: 'marble',
      primaryRoleId: management.id,
      sequence: 1,
      identifier: 'mgt01.nyc',
      isCentral: true,
    });
    expect(preview('marble', management.id).identifier).toBe('mgt01.nyc');
    expect(preview('falcon', management.id).problem).toMatch(/only for marble/);
    expect(preview('atlas', management.id).identifier).toBeNull();
  });
});

describe('with many random fleets', () => {
  const rounds = 60;
  const checksInRound = 25;
  const limitMilliseconds = 90_000;
  const random = (limit: number) => Math.floor(Math.random() * limit);
  const pick = <Item>(items: readonly Item[]) => items[random(items.length)] as Item;
  const lifecycles = ['active', 'retired', 'awaiting_ip', 'draft'] as const;

  it('never suggests a name or identifier that is reserved or was used', { timeout: limitMilliseconds }, () => {
    const roles = [prepared.applications, addRole('prx', 'Proxy'), addRole('sto', 'Storage and backups')];
    const places = [prepared.newYork, addLocation(), addLocation({ country: 'DE', code: 'fra', city: 'Frankfurt' })];
    const forbiddenNames = new Set(nameWords.reserved);
    const forbiddenIdentifiers = new Set<string>();
    // Few enough words that a missing check is certain to show.
    const words = nameWords.words.slice(0, 400);

    for (let round = 0; round < rounds; round += 1) {
      const chosenRole = pick(roles);
      const place = pick(places);
      const sequence = 1 + random(12);
      const identifier = `${chosenRole.code}${String(sequence).padStart(2, '0')}.${place.code}`;
      const name = pick(words);
      if (!forbiddenNames.has(name) && !forbiddenIdentifiers.has(identifier)) {
        forbiddenNames.add(name);
        forbiddenIdentifiers.add(identifier);
        if (random(2) === 0) {
          reserve(name, identifier);
        } else {
          const added = prepared.addMachine({
            name,
            primaryRoleId: chosenRole.id,
            locationId: place.id,
            sequence,
            identifier,
            lifecycle: pick(lifecycles),
          });
          if (added.lifecycle !== 'awaiting_ip' && random(3) === 0) {
            database.delete(machine).where(eq(machine.id, added.id)).run();
            forbiddenNames.delete(name);
          }
        }
      }
      for (let check = 0; check < checksInRound; check += 1) {
        const wanted = { roles: [pick(roles).id], locationId: pick(places).id };
        const names = suggestNames(database, { ...nameWords, words }, { ...wanted, count: 20 });
        expect(names).toHaveLength(20);
        for (const suggested of names) {
          expect(forbiddenNames).not.toContain(suggested);
          expect(machineNameSchema.safeParse(suggested).success).toBe(true);
          expect(checkName(database, suggested).status).toBe('available');
        }
        const preview = previewIdentifier(database, { ...wanted, name: names[0] ?? '' });
        expect(forbiddenIdentifiers).not.toContain(preview.identifier);
        expect(machineIdentifierSchema.safeParse(preview.identifier).success).toBe(true);
      }
    }
    expect(forbiddenIdentifiers.size).toBeGreaterThan(20);
  });
});
