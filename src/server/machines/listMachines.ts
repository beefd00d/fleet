import { asc, eq, sql } from 'drizzle-orm';
import { findSetupExclusion, isServer, type MachineFirewall } from '../../shared';
import type { Database } from '../database/connection';
import { location, machine, machineAddress, machineRole, machineTag, provider, role, tag } from '../database/schema';
import { readMachineFirewalls } from '../firewall/machineFirewalls';
import { countApps } from '../services/listServices';
import { readMonitoring } from './monitoring';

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
      roleCode: role.code,
      roleName: role.name,
      roleColor: role.color,
      providerName: provider.name,
      city: location.city,
      threads: machine.threads,
      ramMb: machine.ramMb,
      diskTotalGb: machine.diskTotalGb,
      priceCents: machine.priceCents,
      termMonths: machine.termMonths,
      trafficAllowanceTb: machine.trafficAllowanceTb,
      notes: machine.notes,
      providerLabel: machine.providerLabel,
    })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .leftJoin(provider, eq(machine.providerId, provider.id))
    .leftJoin(location, eq(machine.locationId, location.id))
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
  const monitoring = readMonitoring(database);
  const apps = countApps(database);
  const firewalls = readMachineFirewalls(database);
  const firewallOf = ({
    id,
    kind,
    roleCode,
  }: Pick<(typeof machines)[number], 'id' | 'kind' | 'roleCode'>): MachineFirewall =>
    isServer(kind) && !findSetupExclusion(kind, roleCode) ? (firewalls.get(id) ?? null) : 'not_applicable';

  return machines.map(({ notes, providerLabel, roleCode, roleName, roleColor, priceCents, termMonths, ...rest }) => ({
    ...rest,
    ...describeMonitoring(monitoring.get(rest.id)),
    /** Null when Fleet knows nothing about what runs there. */
    apps: apps.get(rest.id) ?? null,
    firewall: firewallOf({ ...rest, roleCode }),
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

/** Only what the list shows. */
function describeMonitoring(monitored: ReturnType<ReturnType<typeof readMonitoring>['get']>) {
  if (!monitored) throw new Error('A machine is missing in the monitoring');
  const { status, isDown, reasons, usage, logErrors, trafficTb, updatesWaiting, lastSeen } = monitored;
  return { status, isDown, reasons, usage, logErrors, trafficTb, updatesWaiting, lastSeen };
}

export type MachineSummary = ReturnType<typeof listMachines>[number];

function groupByMachine<Value>(rows: { machineId: string; value: Value }[]): Map<string, Value[]> {
  const groups = new Map<string, Value[]>();
  for (const { machineId, value } of rows) {
    groups.set(machineId, [...(groups.get(machineId) ?? []), value]);
  }
  return groups;
}
