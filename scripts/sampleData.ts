import type { Database } from '../src/server/database/connection';
import { location, machine, provider, role } from '../src/server/database/schema';

/** Made-up machines for development and for the browser tests. Does nothing when there are machines already. */
export function addSampleData(database: Database) {
  database.transaction((transaction) => {
    if (transaction.select({ id: machine.id }).from(machine).limit(1).get()) {
      return;
    }
    const hosting = transaction
      .insert(provider)
      .values({ name: 'Example Hosting', website: 'https://hosting.example.dev' })
      .returning()
      .get();
    const management = transaction
      .insert(role)
      .values({ name: 'Management', code: 'mgt', color: 'purple' })
      .onConflictDoUpdate({ target: role.code, set: { color: 'purple' } })
      .returning()
      .get();
    const applications = transaction
      .insert(role)
      .values({ name: 'Applications', code: 'app', color: 'blue' })
      .onConflictDoUpdate({ target: role.code, set: { color: 'blue' } })
      .returning()
      .get();
    const newYork = transaction
      .insert(location)
      .values({ unlocode: 'US NYC', country: 'US', code: 'nyc', city: 'New York', region: 'NY', inUse: true })
      .onConflictDoUpdate({ target: location.unlocode, set: { inUse: true } })
      .returning()
      .get();

    transaction
      .insert(machine)
      .values([
        {
          name: 'atlas',
          primaryRoleId: management.id,
          locationId: newYork.id,
          sequence: 1,
          identifier: 'mgt01.nyc',
          kind: 'vps',
          isCentral: true,
          lifecycle: 'active',
          providerId: hosting.id,
          purpose: 'Runs Fleet',
          threads: 2,
          ramMb: 3915,
          diskTotalGb: 78,
          specsSource: 'detected',
        },
        {
          name: 'copper',
          primaryRoleId: applications.id,
          locationId: newYork.id,
          sequence: 1,
          identifier: 'app01.nyc',
          kind: 'vps',
          lifecycle: 'awaiting_ip',
          providerId: hosting.id,
          purpose: 'Photo library',
          acceptsNewServices: true,
        },
        { kind: 'dedicated', providerId: hosting.id, productName: 'Example Server 64' },
      ])
      .run();
  });
}
