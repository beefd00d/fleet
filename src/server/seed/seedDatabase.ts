import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { role, setting } from '../database/schema';
import { firstRoles } from './roles';

const seededKey = 'first_data_added_at';
const commonMark = 'common';

/**
 * Fills a new database with roles and locations, once. Later starts change nothing, also when the owner has renamed or
 * removed some of it. Returns whether it added anything.
 */
export function seedDatabase(database: Database, seedDirectory: string): boolean {
  const isSeeded = () => database.select({ id: setting.id }).from(setting).where(eq(setting.key, seededKey)).get();
  if (isSeeded()) return false;
  const locations = readFileSync(join(seedDirectory, 'locations.tsv'), 'utf8').trimEnd().split('\n');
  database.transaction(
    (transaction) => {
      // What is there already was put there by someone, so it stays as it is.
      transaction
        .insert(role)
        .values([...firstRoles])
        .onConflictDoNothing()
        .run();
      // Prepared by hand, because building over 100,000 statements with Drizzle takes several seconds.
      const addLocation = database.$client.prepare(
        `insert into location (id, created_at, updated_at, unlocode, country, code, city, region, common, in_use)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) on conflict do nothing`,
      );
      const now = Date.now();
      for (const line of locations) {
        const [unlocode = '', city, region, mark] = line.split('\t');
        const [country, place = ''] = unlocode.split(' ');
        const isCommon = Number(mark === commonMark);
        addLocation.run(randomUUID(), now, now, unlocode, country, place.toLowerCase(), city, region || null, isCommon);
      }
      transaction
        .insert(setting)
        .values({ key: seededKey, value: new Date(now).toISOString() })
        .run();
    },
    { behavior: 'immediate' },
  );
  return true;
}
