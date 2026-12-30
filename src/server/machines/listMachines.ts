import { asc, eq, sql } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { location, machine, provider, role } from '../database/schema';

/** The machines as the dashboard shows them. Reads only Fleet's own database, never an integration. */
export function listMachines(database: Database) {
  return database
    .select({
      id: machine.id,
      name: machine.name,
      identifier: machine.identifier,
      kind: machine.kind,
      lifecycle: machine.lifecycle,
      hosting: machine.hosting,
      isCentral: machine.isCentral,
      purpose: machine.purpose,
      roleName: role.name,
      roleColor: role.color,
      providerName: provider.name,
      city: location.city,
      threads: machine.threads,
      ramMb: machine.ramMb,
      diskTotalGb: machine.diskTotalGb,
    })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(provider, eq(machine.providerId, provider.id))
    .leftJoin(location, eq(machine.locationId, location.id))
    .orderBy(sql`${machine.name} is null`, asc(machine.name), asc(machine.createdAt))
    .all();
}

export type MachineSummary = ReturnType<typeof listMachines>[number];
