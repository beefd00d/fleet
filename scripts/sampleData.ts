import { eq } from 'drizzle-orm';
import type { Database } from '../src/server/database/connection';
import { event, location, machine, machineAddress, provider, role } from '../src/server/database/schema';
import { addSampleCatalog } from './sampleCatalog';

/** Made-up machines for development and for the browser tests. Does nothing when there are machines already. */
export function addSampleData(database: Database) {
  addSampleCatalog(database);
  database.transaction((transaction) => {
    if (transaction.select({ id: machine.id }).from(machine).limit(1).get()) {
      return;
    }
    const hosting = transaction
      .insert(provider)
      .values({ name: 'Example Hosting', website: 'https://hosting.example.dev' })
      .returning()
      .get();
    const findRole = (code: string) => transaction.select().from(role).where(eq(role.code, code)).get()?.id;
    const newYork = transaction
      .update(location)
      .set({ inUse: true })
      .where(eq(location.unlocode, 'US NYC'))
      .returning()
      .get();

    const [central] = transaction
      .insert(machine)
      .values([
        {
          name: 'atlas',
          primaryRoleId: findRole('mgt'),
          locationId: newYork.id,
          sequence: 1,
          identifier: 'mgt01.nyc',
          kind: 'vps',
          isCentral: true,
          lifecycle: 'active',
          providerId: hosting.id,
          purpose: 'Runs Fleet',
          tailnetName: 'atlas',
          threads: 2,
          ramMb: 3915,
          diskTotalGb: 78,
          specsSource: 'detected',
        },
        {
          name: 'copper',
          primaryRoleId: findRole('app'),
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
      .returning()
      .all();
    if (!central) return;
    const detected = { machineId: central.id, isPrimary: true, source: 'detected' as const, firstSeenAt: new Date() };
    transaction
      .insert(machineAddress)
      .values([
        { ...detected, address: '192.0.2.10', family: 'ipv4', scope: 'public' },
        { ...detected, address: '2001:db8::10', family: 'ipv6', scope: 'public' },
        { ...detected, address: '100.64.0.10', family: 'ipv4', scope: 'tailnet' },
      ])
      .run();
    transaction
      .insert(event)
      .values({
        machineId: central.id,
        type: 'machine_added',
        message: 'Registered as atlas (mgt01.nyc), the machine that Fleet runs on',
        actor: 'owner@example.dev',
      })
      .run();
  });
}
