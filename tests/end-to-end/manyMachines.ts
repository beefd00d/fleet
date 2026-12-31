import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { location, machine, machineAddress, machineTag, provider, role, tag } from '../../src/server/database/schema';

export const manyMachines = 50;

/** Machines with every role that can be chosen, in all states and with some fields unknown. */
export function addManyMachines(database: Database, count = manyMachines) {
  const [applications] = database.select().from(role).where(eq(role.code, 'app')).all();
  const [proxy] = database.select().from(role).where(eq(role.code, 'prx')).all();
  const places = ['US NYC', 'DE FRA'].map((unlocode) =>
    database.update(location).set({ inUse: true }).where(eq(location.unlocode, unlocode)).returning().get(),
  );
  const [newYork, frankfurt] = places;
  if (!applications || !proxy || !newYork || !frankfurt) throw new Error('The sample catalog is incomplete');
  const { id: providerId } = database.insert(provider).values({ name: 'Example Hosting' }).returning().get();
  const { id: tagId } = database.insert(tag).values({ name: 'client' }).returning().get();
  const sequences = new Map<string, number>();

  for (let number = 1; number <= count; number++) {
    const chosenRole = number % 3 === 0 ? proxy : applications;
    const chosenLocation = number % 2 === 0 ? frankfurt : newYork;
    const group = `${chosenRole.code} ${chosenLocation.code}`;
    const sequence = (sequences.get(group) ?? 0) + 1;
    sequences.set(group, sequence);
    const name = `machine-${String(number).padStart(2, '0')}`;
    const { id: machineId } = database
      .insert(machine)
      .values({
        name,
        kind: number % 10 === 0 ? 'dedicated' : 'vps',
        lifecycle: number % 7 === 0 ? 'draft' : 'active',
        primaryRoleId: chosenRole.id,
        locationId: chosenLocation.id,
        sequence,
        identifier: `${chosenRole.code}${String(sequence).padStart(2, '0')}.${chosenLocation.code}`,
        providerId: number % 5 === 0 ? null : providerId,
        purpose: `Number ${number}`,
        providerLabel: `old-label-${number}`,
        tailnetName: name,
        priceCents: number % 4 === 0 ? null : 2400,
        termMonths: number % 4 === 0 ? null : 12,
        threads: number % 6 === 0 ? null : 4,
        ramMb: number % 6 === 0 ? null : 7940,
        diskTotalGb: number % 6 === 0 ? null : 80,
        specsSource: number % 6 === 0 ? 'none' : 'detected',
      })
      .returning()
      .get();
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: `203.0.113.${number}`,
        family: 'ipv4',
        scope: 'public',
        isPrimary: true,
        source: 'entered',
        firstSeenAt: new Date(),
      })
      .run();
    if (number === 8) database.insert(machineTag).values({ machineId, tagId }).run();
  }
}
