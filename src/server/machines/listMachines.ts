import { and, asc, eq, isNotNull, not, sql } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { location, machine, machineAddress, machineRole, machineTag, provider, role, tag } from '../database/schema';
import { describeStatus } from './health';

/** The machines as the dashboard shows them. Reads only Fleet's own database, never an integration. */
export function listMachines(database: Database) {
  const machines = database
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
      priceCents: machine.priceCents,
      termMonths: machine.termMonths,
      notes: machine.notes,
      providerLabel: machine.providerLabel,
    })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(provider, eq(machine.providerId, provider.id))
    .leftJoin(location, eq(machine.locationId, location.id))
    // A guest that Fleet only found on its node is on the page of the node, until the owner gives it a name.
    .where(not(and(eq(machine.lifecycle, 'unassigned'), isNotNull(machine.parentId)) ?? sql`false`))
    .orderBy(sql`${machine.name} is null`, asc(machine.name), asc(machine.createdAt))
    .all();

  const additionalRoles = groupByMachine(
    database
      .select({ machineId: machineRole.machineId, value: { name: role.name, color: role.color } })
      .from(machineRole)
      .innerJoin(role, eq(machineRole.roleId, role.id))
      .orderBy(asc(role.name))
      .all(),
  );
  const tags = groupByMachine(
    database
      .select({ machineId: machineTag.machineId, value: tag.name })
      .from(machineTag)
      .innerJoin(tag, eq(machineTag.tagId, tag.id))
      .orderBy(asc(tag.name))
      .all(),
  );
  const addresses = groupByMachine(
    database.select({ machineId: machineAddress.machineId, value: machineAddress.address }).from(machineAddress).all(),
  );

  return machines.map(({ notes, providerLabel, roleName, roleColor, priceCents, termMonths, ...rest }) => ({
    ...rest,
    ...describeStatus(rest.lifecycle),
    roles: [
      ...(roleName && roleColor ? [{ name: roleName, color: roleColor }] : []),
      ...(additionalRoles.get(rest.id) ?? []),
    ],
    tags: tags.get(rest.id) ?? [],
    monthlyCents: priceCents === null || termMonths === null ? null : priceCents / termMonths,
    /** Fields that the search looks at and the list does not show. */
    alsoSearched: [providerLabel, notes, ...(addresses.get(rest.id) ?? [])].filter((text) => text !== null),
  }));
}

export type MachineSummary = ReturnType<typeof listMachines>[number];

function groupByMachine<Value>(rows: { machineId: string; value: Value }[]): Map<string, Value[]> {
  const groups = new Map<string, Value[]>();
  for (const { machineId, value } of rows) {
    groups.set(machineId, [...(groups.get(machineId) ?? []), value]);
  }
  return groups;
}
